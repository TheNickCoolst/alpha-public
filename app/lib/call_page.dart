// Voice call with Alpha: server STT (ElevenLabs) and live-streamed Fish Audio TTS, with optional camera.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:camera/camera.dart';
import 'package:flutter/material.dart';
import 'package:flutter_tts/flutter_tts.dart';
import 'package:just_audio/just_audio.dart' as ja;
import 'package:path_provider/path_provider.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:record/record.dart';
import 'package:speech_to_text/speech_recognition_error.dart';
import 'package:speech_to_text/speech_recognition_result.dart';
import 'package:speech_to_text/speech_to_text.dart';

import 'core.dart';
import 'theme.dart';

enum _Phase { starting, listening, thinking, speaking, muted, noMic }

class _Chunk {
  _Chunk.text(this.text) : streamId = null;
  _Chunk.stream(this.streamId) : text = '';
  final String text;
  final String? streamId;
}

class CallPage extends StatefulWidget {
  const CallPage({super.key, required this.chatId});
  final String chatId;

  @override
  State<CallPage> createState() => _CallPageState();
}

class _CallPageState extends State<CallPage> {
  final _stt = SpeechToText();
  final _recorder = AudioRecorder();
  final _player = ja.AudioPlayer(
    audioLoadConfiguration: const ja.AudioLoadConfiguration(
      androidLoadControl: ja.AndroidLoadControl(
        minBufferDuration: Duration(milliseconds: 400),
        maxBufferDuration: Duration(seconds: 15),
        bufferForPlaybackDuration: Duration(milliseconds: 120),
        bufferForPlaybackAfterRebufferDuration: Duration(milliseconds: 250),
      ),
    ),
  );
  final _deviceVoice = FlutterTts();
  StreamSubscription<Json>? _events;
  StreamSubscription<ja.PlayerState>? _playerDone;
  StreamSubscription<Amplitude>? _ampSub;
  Completer<void>? _playing;
  Timer? _relisten;

  bool _useServerStt = false;
  bool _liveStreamTurn = false;
  String? _recPath;
  bool _speechDetected = false;
  int _speechFrames = 0;
  double _noiseFloor = -48.0;
  DateTime? _listenStartedAt;
  DateTime? _lastVoiceAt;
  bool _finishingRec = false;

  _Phase _phase = _Phase.starting;
  String _heard = '';
  String _said = '';
  String _activity = '';
  double _level = 0;
  bool _muted = false;
  bool _closed = false;

  // Alpha's answer on its way to the speaker.
  String _unspoken = '';
  final List<_Chunk> _chunks = [];
  bool _pumping = false;
  bool _turnDone = true;
  int _generation = 0; // bumped to cancel everything queued for speech

  CameraController? _camera;
  List<CameraDescription> _cameras = [];
  int _cameraIndex = 0;

  @override
  void initState() {
    super.initState();
    _events = Live.I.events.listen(_onEvent);
    _playerDone = _player.playerStateStream.listen((s) {
      final p = _playing;
      if (s.processingState == ja.ProcessingState.completed && p != null && !p.isCompleted) p.complete();
    });
    _start();
  }

  @override
  void dispose() {
    _closed = true;
    _generation++;
    _relisten?.cancel();
    _ampSub?.cancel();
    _events?.cancel();
    _playerDone?.cancel();
    if (_playing != null && !_playing!.isCompleted) _playing!.complete();
    _playing = null;
    _stt.cancel();
    _recorder.dispose();
    _deleteTemp(_recPath);
    _recPath = null;
    _player.dispose();
    _deviceVoice.stop();
    _camera?.dispose();
    if (!_turnDone) Live.I.send({'t': 'stop', 'chatId': widget.chatId});
    super.dispose();
  }

  void _set(VoidCallback change) {
    if (mounted && !_closed) setState(change);
  }

  void _deleteTemp(String? path) {
    if (path == null) return;
    final f = File(path);
    f.exists().then((exists) {
      if (exists) f.delete().catchError((_) => f);
    });
  }

  Future<void> _start() async {
    final mic = await Permission.microphone.request();
    if (!mic.isGranted) return _set(() => _phase = _Phase.noMic);
    if (Live.I.status.isEmpty && Api.base.isNotEmpty) {
      try {
        Live.I.status = await Api.get('/api/status') as Json;
      } catch (_) {}
    }
    if (Live.I.stt) {
      _useServerStt = true;
    } else {
      final ready = await _stt.initialize(onStatus: _onSttStatus, onError: _onSttError);
      if (!ready) return _set(() => _phase = _Phase.noMic);
    }
    await _deviceVoice.setLanguage('de-DE');
    await _deviceVoice.awaitSpeakCompletion(true);
    _listen();
  }

  // ---- listening ----

  Future<void> _listen() async {
    if (_useServerStt) return _listenRecorder();
    _relisten?.cancel();
    if (_closed || _stt.isListening) return;
    if (_muted) return _set(() => _phase = _Phase.muted);
    _set(() {
      _phase = _Phase.listening;
      _activity = '';
    });
    await _stt.listen(
      onResult: _onSpeech,
      onSoundLevelChange: (db) => _set(() => _level = ((db + 2) / 12).clamp(0.0, 1.0)),
      listenOptions: SpeechListenOptions(
        partialResults: true, cancelOnError: true, listenMode: ListenMode.dictation,
        localeId: 'de_DE', pauseFor: const Duration(seconds: 3), listenFor: const Duration(seconds: 90),
      ),
    );
  }

  Future<void> _listenRecorder() async {
    if (_closed || _finishingRec || await _recorder.isRecording()) return;
    if (_muted) return _set(() => _phase = _Phase.muted);
    final dir = await getTemporaryDirectory();
    if (_closed || _muted) return;
    final path = '${dir.path}/alpha_${DateTime.now().millisecondsSinceEpoch}.m4a';
    _recPath = path;
    _speechDetected = false;
    _speechFrames = 0;
    _noiseFloor = -48.0;
    _listenStartedAt = DateTime.now();
    _lastVoiceAt = null;
    _set(() {
      _phase = _Phase.listening;
      _activity = '';
      _level = 0;
    });
    try {
      await _recorder.start(
        const RecordConfig(
          encoder: AudioEncoder.aacLc,
          sampleRate: 16000,
          bitRate: 32000,
          numChannels: 1,
          echoCancel: true,
          noiseSuppress: true,
          autoGain: true,
        ),
        path: path,
      );
    } catch (_) {
      _deleteTemp(path);
      _recPath = null;
      return _set(() => _phase = _Phase.noMic);
    }
    _ampSub?.cancel();
    _ampSub = _recorder.onAmplitudeChanged(const Duration(milliseconds: 100)).listen(_onAmplitude);
  }

  void _onAmplitude(Amplitude amp) {
    if (_closed || _phase != _Phase.listening || _finishingRec) return;
    final db = amp.current.isFinite ? amp.current : -60.0;
    _set(() => _level = ((db + 45) / 35).clamp(0.0, 1.0));
    final now = DateTime.now();
    if (!_speechDetected) {
      _noiseFloor = (_noiseFloor * 0.9 + db.clamp(-60.0, -28.0) * 0.1).clamp(-60.0, -28.0);
    }
    final threshold = (_noiseFloor + 11.0).clamp(-38.0, -18.0);
    if (db > threshold) {
      _speechFrames++;
      _lastVoiceAt = now;
      if (!_speechDetected && _speechFrames >= 2) {
        _set(() {
          _speechDetected = true;
          _heard = 'Sprache erkannt …';
        });
      }
    } else if (!_speechDetected) {
      _speechFrames = 0;
    }
    final started = _listenStartedAt ?? now;
    if (_speechDetected && _lastVoiceAt != null && now.difference(_lastVoiceAt!) >= const Duration(milliseconds: 1400)) {
      _finishRecording(send: true);
    } else if (_speechDetected && now.difference(started) >= const Duration(seconds: 45)) {
      _finishRecording(send: true);
    } else if (!_speechDetected && now.difference(started) >= const Duration(seconds: 25)) {
      _finishRecording(send: false);
    }
  }

  Future<void> _finishRecording({required bool send, bool force = false}) async {
    if (_finishingRec) return;
    _finishingRec = true;
    _ampSub?.cancel();
    _ampSub = null;
    String? path;
    try {
      if (await _recorder.isRecording()) path = await _recorder.stop();
    } catch (_) {}
    path ??= _recPath;
    _recPath = null;
    Uint8List? bytes;
    if (path != null) {
      final f = File(path);
      if (await f.exists()) {
        if (send && (force || _speechDetected)) bytes = await f.readAsBytes();
        await f.delete().catchError((_) => f);
      }
    }
    _finishingRec = false;
    if (_closed) return;
    if (!send || bytes == null || bytes.length < 1500) {
      if (!_muted && _phase == _Phase.listening) _listen();
      return;
    }
    _set(() {
      _phase = _Phase.thinking;
      _heard = 'Verstehe …';
      _said = '';
      _level = 0;
    });
    try {
      final text = await Api.stt(bytes);
      if (_closed || _phase != _Phase.thinking) return;
      if (text.isEmpty) {
        _set(() => _heard = '');
        _listen();
        return;
      }
      _set(() => _heard = text);
      await _sendUtterance(text);
    } catch (_) {
      if (_closed) return;
      if (mounted) toast(context, 'Spracherkennung fehlgeschlagen.');
      _set(() => _heard = '');
      _listen();
    }
  }

  void _onSpeech(SpeechRecognitionResult r) {
    if (_phase != _Phase.listening) return;
    _set(() => _heard = r.recognizedWords);
    if (r.finalResult && r.recognizedWords.trim().isNotEmpty) _sendUtterance(r.recognizedWords.trim());
  }

  // Android's recognizer stops after every pause; while it is our turn to listen, start it again.
  void _onSttStatus(String status) {
    if ((status == 'done' || status == 'notListening') && _phase == _Phase.listening) _scheduleRelisten();
  }

  void _onSttError(SpeechRecognitionError e) {
    if (_phase == _Phase.listening) _scheduleRelisten();
  }

  void _scheduleRelisten() {
    _relisten?.cancel();
    _relisten = Timer(const Duration(milliseconds: 350), () {
      if (_phase == _Phase.listening) _listen();
    });
  }

  Future<void> _sendUtterance(String text) async {
    _relisten?.cancel();
    _set(() {
      _phase = _Phase.thinking;
      _said = '';
      _level = 0;
    });
    _unspoken = '';
    _liveStreamTurn = false;
    _turnDone = false;
    await _stt.stop();
    final images = <String>[];
    final cam = _camera;
    if (cam != null && cam.value.isInitialized) {
      try {
        images.add(base64Encode(await (await cam.takePicture()).readAsBytes()));
      } catch (_) {}
    }
    final sent = Live.I.send({'t': 'send', 'chatId': widget.chatId, 'text': text, 'mode': 'call', 'images': images, 'interrupt': true});
    if (!sent) {
      _turnDone = true;
      if (mounted) toast(context, 'Keine Verbindung zu Alpha.');
      _listen();
    }
  }

  // ---- Alpha speaking ----

  void _onEvent(Json m) {
    if (m['chatId'] != widget.chatId || _turnDone) return;
    switch (m['t']) {
      case 'tts_stream':
        final id = m['streamId'] as String?;
        if (id != null && id.isNotEmpty) {
          _liveStreamTurn = true;
          _chunks.add(_Chunk.stream(id));
          _pump();
        }
      case 'delta':
        final d = m['text'] as String;
        _set(() => _said += d);
        _unspoken += d;
        if (!_liveStreamTurn && Live.I.status['tts'] != true) _cutSentences(flush: false);
      case 'undo':
        final n = m['n'] as int;
        _set(() => _said = _said.substring(0, (_said.length - n).clamp(0, _said.length)));
        _unspoken = _unspoken.substring(0, (_unspoken.length - n).clamp(0, _unspoken.length));
      case 'tool':
        _set(() => _activity = m['state'] == 'wait' ? 'Wartet auf deine Freigabe' : (m['label'] as String? ?? ''));
      case 'done':
        _turnDone = true;
        if (m['error'] != null && mounted) toast(context, m['error'] as String);
        if (!_liveStreamTurn) _cutSentences(flush: true);
        if (!_pumping && _chunks.isEmpty) _listen();
    }
  }

  static final _sentenceEnd = RegExp(r'[.!?…:]["“»)]?(\s|$)');
  static final _noise = RegExp(r'[*_#`>|~]|\[(.*?)\]\((.*?)\)|https?://\S+');

  /// Hands finished sentences to the voice. The first piece goes out early so she starts quickly.
  void _cutSentences({required bool flush}) {
    while (true) {
      final minLength = _chunks.isEmpty && !_pumping ? 12 : 80;
      final end = _sentenceEnd.allMatches(_unspoken).map((m) => m.end).where((e) => e >= minLength).firstOrNull;
      if (end == null) break;
      _enqueue(_unspoken.substring(0, end));
      _unspoken = _unspoken.substring(end);
    }
    if (flush && _unspoken.trim().isNotEmpty) {
      _enqueue(_unspoken);
      _unspoken = '';
    }
  }

  void _enqueue(String raw) {
    final text = raw.replaceAllMapped(_noise, (m) => m.group(1) ?? '').replaceAll(RegExp(r'\s+'), ' ').trim();
    if (text.isEmpty) return;
    _chunks.add(_Chunk.text(text));
    _pump();
  }

  Future<void> _pump() async {
    if (_pumping) return;
    _pumping = true;
    final generation = _generation;
    while (_chunks.isNotEmpty && generation == _generation) {
      _set(() => _phase = _Phase.speaking);
      final chunk = _chunks.removeAt(0);
      if (generation != _generation) break;
      try {
        if (chunk.streamId != null) {
          final done = _playing = Completer<void>();
          await _player.stop();
          await _player.setUrl(Api.ttsStreamUrl(chunk.streamId!));
          if (generation != _generation) break;
          unawaited(_player.play());
          await done.future.timeout(const Duration(seconds: 90), onTimeout: () {});
          if (_playing == done) _playing = null;
          await _player.stop();
        } else if (Live.I.status['tts'] == true) {
          final done = _playing = Completer<void>();
          await _player.stop();
          await _player.setUrl(Api.ttsUrl(chunk.text));
          if (generation != _generation) break;
          unawaited(_player.play());
          await done.future.timeout(const Duration(seconds: 90), onTimeout: () {});
          if (_playing == done) _playing = null;
          await _player.stop();
        } else {
          await _deviceVoice.speak(chunk.text); // server has no voice: fall back to the phone's own
        }
      } catch (_) {
        final fallback = chunk.text.isNotEmpty ? chunk.text : _said.trim();
        if (generation == _generation && fallback.isNotEmpty) {
          try {
            await _deviceVoice.speak(fallback);
          } catch (_) {}
        }
      }
    }
    _pumping = false;
    if (generation == _generation && _turnDone && _chunks.isEmpty) _listen();
  }

  /// Cuts Alpha off mid-answer and gives the floor back to the user.
  void _interrupt() {
    if (_phase != _Phase.speaking && _phase != _Phase.thinking) return;
    _generation++;
    _chunks.clear();
    _unspoken = '';
    _player.stop();
    _deviceVoice.stop();
    if (_playing != null && !_playing!.isCompleted) _playing!.complete();
    _playing = null;
    if (!_turnDone) Live.I.send({'t': 'stop', 'chatId': widget.chatId});
    _turnDone = true;
    _pumping = false;
    _listen();
  }

  void _onOrbTap() {
    if (_phase == _Phase.listening && _useServerStt) {
      _finishRecording(send: true, force: true);
    } else {
      _interrupt();
    }
  }

  void _toggleMute() {
    _set(() => _muted = !_muted);
    if (_muted) {
      _relisten?.cancel();
      _ampSub?.cancel();
      _ampSub = null;
      _stt.stop();
      if (_useServerStt) {
        _recorder.cancel().catchError((_) {});
        _deleteTemp(_recPath);
        _recPath = null;
      }
      if (_phase == _Phase.listening || _phase == _Phase.thinking) _set(() => _phase = _Phase.muted);
    } else if (_phase == _Phase.muted) {
      _listen();
    }
  }

  // ---- camera ----

  Future<void> _toggleCamera() async {
    if (_camera != null) {
      final old = _camera;
      _set(() => _camera = null);
      await old?.dispose();
      return;
    }
    if (!(await Permission.camera.request()).isGranted) return;
    _cameras = await availableCameras();
    if (_cameras.isEmpty) return;
    _cameraIndex = _cameras.indexWhere((c) => c.lensDirection == CameraLensDirection.back).clamp(0, _cameras.length - 1);
    await _openCamera();
  }

  Future<void> _openCamera() async {
    final controller = CameraController(_cameras[_cameraIndex], ResolutionPreset.medium, enableAudio: false);
    try {
      await controller.initialize();
      final old = _camera;
      _set(() => _camera = controller);
      await old?.dispose();
    } catch (_) {
      await controller.dispose();
    }
  }

  void _flipCamera() {
    if (_cameras.length < 2) return;
    _cameraIndex = (_cameraIndex + 1) % _cameras.length;
    _openCamera();
  }

  // ---- view ----

  String get _phaseText => switch (_phase) {
        _Phase.starting => 'Verbinde …',
        _Phase.listening => _useServerStt
            ? (_speechDetected ? 'Sprache erkannt · Tippen zum Senden' : 'Ich höre zu')
            : 'Ich höre zu',
        _Phase.thinking => _activity.isEmpty ? 'Moment …' : _activity,
        _Phase.speaking => 'Tippen zum Unterbrechen',
        _Phase.muted => 'Stumm geschaltet',
        _Phase.noMic => 'Kein Zugriff auf Mikrofon oder Spracherkennung',
      };

  @override
  Widget build(BuildContext context) {
    final cam = _camera;
    final speaking = _phase == _Phase.speaking;
    return Scaffold(
      body: SafeArea(
        child: Column(children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 14, 20, 0),
            child: Row(children: [
              const Text('Alpha', style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700)),
              const Spacer(),
              if (cam != null) IconButton(tooltip: 'Kamera wechseln', onPressed: _flipCamera, icon: const Icon(Icons.cameraswitch_outlined)),
            ]),
          ),
          Expanded(
            child: Stack(alignment: Alignment.center, children: [
              GestureDetector(
                onTap: _onOrbTap,
                behavior: HitTestBehavior.opaque,
                child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                  AlphaOrb(
                    size: 170,
                    active: _phase != _Phase.muted && _phase != _Phase.noMic,
                    level: speaking ? 0.6 : (_phase == _Phase.listening ? _level : 0),
                  ),
                  const SizedBox(height: 28),
                  Text(_phaseText, style: const TextStyle(color: textDim, fontSize: 15)),
                ]),
              ),
              if (cam != null)
                Positioned(
                  right: 16, top: 12, width: 110, height: 150,
                  child: ClipRRect(borderRadius: BorderRadius.circular(16), child: CameraPreview(cam)),
                ),
            ]),
          ),
          Container(
            height: 120,
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 24),
            alignment: Alignment.center,
            child: SingleChildScrollView(
              reverse: true,
              child: Text(
                _phase == _Phase.listening || (_phase == _Phase.thinking && _said.isEmpty) ? _heard : _said,
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 17, height: 1.4, color: _phase == _Phase.listening ? textDim : const Color(0xFFE8EAF0)),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(24, 12, 24, 28),
            child: Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: [
              _RoundButton(icon: _muted ? Icons.mic_off : Icons.mic_none, label: _muted ? 'Stumm' : 'Mikro', active: _muted, onTap: _toggleMute),
              _RoundButton(icon: Icons.call_end, label: 'Auflegen', color: danger, onTap: () => Navigator.pop(context)),
              _RoundButton(icon: cam != null ? Icons.videocam : Icons.videocam_off_outlined, label: 'Kamera', active: cam != null, onTap: _toggleCamera),
            ]),
          ),
        ]),
      ),
    );
  }
}

class _RoundButton extends StatelessWidget {
  const _RoundButton({required this.icon, required this.label, required this.onTap, this.color, this.active = false});
  final IconData icon;
  final String label;
  final VoidCallback onTap;
  final Color? color;
  final bool active;

  @override
  Widget build(BuildContext context) {
    // Circle and caption form one tap target and one accessible button.
    return Semantics(
      button: true,
      label: label,
      excludeSemantics: true,
      onTap: onTap,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Container(
            width: 64, height: 64,
            decoration: BoxDecoration(shape: BoxShape.circle, color: color ?? (active ? violet : surfaceHigh)),
            child: Icon(icon, size: 28, color: Colors.white),
          ),
          const SizedBox(height: 8),
          Text(label, style: const TextStyle(color: textDim, fontSize: 12.5)),
        ]),
      ),
    );
  }
}
