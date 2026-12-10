import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:image_picker/image_picker.dart';
import 'package:just_audio/just_audio.dart' as ja;
import 'package:path_provider/path_provider.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:record/record.dart';
import 'package:url_launcher/url_launcher.dart';

import 'call_page.dart';
import 'core.dart';
import 'theme.dart';

class ChatPage extends StatefulWidget {
  const ChatPage({super.key, required this.chatId, required this.title});
  final String chatId;
  final String title;

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> {
  final _input = TextEditingController();
  final _recorder = AudioRecorder();
  final _ttsPlayer = ja.AudioPlayer();
  final _attached = <Uint8List>[];
  List<Json> _messages = [];
  StreamSubscription<Json>? _sub;
  StreamSubscription<ja.PlayerState>? _ttsSub;

  bool _recording = false;
  bool _transcribing = false;
  String? _recPath;
  Object? _speakingId;

  // Alpha's answer while it is still being written.
  bool _running = false;
  String _streamText = '';
  final List<Json> _streamTools = [];
  final List<String> _streamImages = [];

  @override
  void initState() {
    super.initState();
    _sub = Live.I.events.listen(_onEvent);
    _ttsSub = _ttsPlayer.playerStateStream.listen((s) {
      if (s.processingState == ja.ProcessingState.completed && _speakingId != null && mounted) {
        setState(() => _speakingId = null);
      }
    });
    Live.I.addListener(_onLive);
    _load();
  }

  @override
  void dispose() {
    _sub?.cancel();
    _ttsSub?.cancel();
    Live.I.removeListener(_onLive);
    _recorder.dispose();
    _ttsPlayer.dispose();
    if (_recPath != null) {
      final f = File(_recPath!);
      f.exists().then((e) { if (e) f.delete().catchError((_) => f); });
    }
    _input.dispose();
    super.dispose();
  }

  void _onLive() {
    if (Live.I.connected) _load();
    if (mounted) setState(() {});
  }

  Future<void> _load() async {
    try {
      final j = await Api.get('/api/chats/${widget.chatId}/messages') as Json;
      if (!mounted) return;
      setState(() {
        _messages = (j['messages'] as List).cast<Json>();
        if (j['running'] != true) _resetStream();
        _running = j['running'] == true;
      });
    } catch (_) {}
  }

  void _resetStream() {
    _streamText = '';
    _streamTools.clear();
    _streamImages.clear();
  }

  void _onEvent(Json m) {
    if (m['chatId'] != widget.chatId) return;
    switch (m['t']) {
      case 'start':
        setState(() {
          _running = true;
          _resetStream();
        });
        _load();
      case 'delta':
        setState(() => _streamText += m['text'] as String);
      case 'image':
        final f = m['file'] as String?;
        if (f != null && !_streamImages.contains(f)) setState(() => _streamImages.add(f));
      case 'undo':
        final n = m['n'] as int;
        setState(() => _streamText = _streamText.substring(0, (_streamText.length - n).clamp(0, _streamText.length)));
      case 'tool':
        setState(() {
          final i = _streamTools.indexWhere((t) => t['id'] == m['id']);
          if (i >= 0) {
            _streamTools[i] = m;
          } else {
            _streamTools.add(m);
          }
        });
      case 'done':
        if (m['error'] != null && mounted) toast(context, m['error'] as String);
        _load();
    }
  }

  Future<void> _speak(Object id, String raw) async {
    if (_speakingId == id) {
      await _ttsPlayer.stop();
      if (mounted) setState(() => _speakingId = null);
      return;
    }
    final clean = raw
        .replaceAllMapped(RegExp(r'\[(.*?)\]\((.*?)\)'), (m) => m.group(1) ?? '')
        .replaceAll(RegExp(r'[*_#`>|~]|https?://\S+'), ' ')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
    if (clean.isEmpty) return;
    setState(() => _speakingId = id);
    try {
      await _ttsPlayer.stop();
      await _ttsPlayer.setUrl(Api.ttsUrl(clean.length > 1400 ? clean.substring(0, 1400) : clean));
      if (_speakingId == id) unawaited(_ttsPlayer.play());
    } catch (_) {
      if (mounted) {
        setState(() => _speakingId = null);
        toast(context, 'Vorlesen fehlgeschlagen.');
      }
    }
  }

  Future<void> _pick(ImageSource source) async {
    final file = await ImagePicker().pickImage(source: source, maxWidth: 1568, maxHeight: 1568, imageQuality: 80);
    if (file == null) return;
    final bytes = await file.readAsBytes();
    if (mounted) setState(() => _attached.add(bytes));
  }

  Future<void> _toggleDictation() async {
    if (_transcribing) return;
    if (!_recording) {
      final mic = await Permission.microphone.request();
      if (!mic.isGranted) {
        if (mounted) toast(context, 'Mikrofon-Berechtigung fehlt.');
        return;
      }
      final dir = await getTemporaryDirectory();
      final path = '${dir.path}/chat_${DateTime.now().millisecondsSinceEpoch}.m4a';
      _recPath = path;
      try {
        await _recorder.start(
          const RecordConfig(encoder: AudioEncoder.aacLc, sampleRate: 16000, bitRate: 32000, numChannels: 1),
          path: path,
        );
        if (mounted) setState(() => _recording = true);
      } catch (_) {
        if (mounted) toast(context, 'Aufnahme konnte nicht starten.');
      }
      return;
    }
    String? path;
    try {
      path = await _recorder.stop();
    } catch (_) {}
    path ??= _recPath;
    _recPath = null;
    if (mounted) setState(() { _recording = false; _transcribing = true; });
    try {
      if (path == null) return;
      final f = File(path);
      if (!await f.exists()) return;
      final bytes = await f.readAsBytes();
      await f.delete().catchError((_) => f);
      if (bytes.length < 1000) return;
      final text = await Api.stt(bytes);
      if (!mounted || text.isEmpty) return;
      final cur = _input.text.trimRight();
      _input.text = cur.isEmpty ? text : '$cur $text';
      _input.selection = TextSelection.fromPosition(TextPosition(offset: _input.text.length));
    } catch (_) {
      if (mounted) toast(context, 'Spracherkennung fehlgeschlagen.');
    } finally {
      if (mounted) setState(() => _transcribing = false);
    }
  }

  void _send([String? quick]) {
    final text = (quick ?? _input.text).trim();
    if (text.isEmpty && _attached.isEmpty) return;
    final sent = Live.I.send({
      't': 'send', 'chatId': widget.chatId, 'text': text, 'mode': 'chat',
      'images': quick == null ? _attached.map(base64Encode).toList() : const [],
    });
    if (!sent) {
      toast(context, 'Keine Verbindung zu Alpha.');
      return;
    }
    setState(() {
      _messages = [..._messages, {'role': 'user', 'text': text, 'images': const [], 'localImages': quick == null ? List.of(_attached) : const <Uint8List>[]}];
      if (quick == null) {
        _attached.clear();
        _input.clear();
      }
      _running = true;
      _resetStream();
    });
  }

  @override
  Widget build(BuildContext context) {
    final items = _messages.reversed.toList();
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.title, maxLines: 1, overflow: TextOverflow.ellipsis),
        actions: [
          IconButton(
            tooltip: 'Anrufen',
            icon: const Icon(Icons.call_outlined),
            onPressed: () async {
              await Navigator.push(context, MaterialPageRoute(builder: (_) => CallPage(chatId: widget.chatId)));
              _load();
            },
          ),
        ],
      ),
      body: Column(children: [
        if (!Live.I.connected)
          Container(
            width: double.infinity, color: surfaceHigh, padding: const EdgeInsets.symmetric(vertical: 6),
            child: const Text('Verbinde mit Alpha …', textAlign: TextAlign.center, style: TextStyle(color: textDim, fontSize: 13)),
          ),
        Expanded(
          child: _messages.isEmpty && !_running
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Column(mainAxisSize: MainAxisSize.min, children: [
                      const AlphaOrb(size: 56, active: true),
                      const SizedBox(height: 16),
                      const Text('Schreib Alpha etwas oder starte direkt:', style: TextStyle(color: textDim)),
                      const SizedBox(height: 16),
                      Wrap(
                        spacing: 8, runSpacing: 8, alignment: WrapAlignment.center,
                        children: [
                          for (final p in const [
                            ('Mac-Screenshot zeigen', 'Mach einen Screenshot von meinem Mac und zeig ihn mir.'),
                            ('Mac-Status', 'Prüfe kurz CPU, Speicher und was gerade auf meinem Mac läuft.'),
                            ('Zwischenablage', 'Was liegt aktuell in meiner Mac-Zwischenablage?'),
                            ('Heute & Aufgaben', 'Was steht heute an Terminen, Mails und Aufgaben an?'),
                          ])
                            ActionChip(
                              backgroundColor: surface,
                              side: BorderSide(color: violet.withValues(alpha: 0.35)),
                              label: Text(p.$1),
                              onPressed: () => _send(p.$2),
                            ),
                        ],
                      ),
                    ]),
                  ),
                )
              : ListView.builder(
                  reverse: true,
                  padding: const EdgeInsets.fromLTRB(12, 12, 12, 8),
                  itemCount: items.length + (_running ? 1 : 0),
                  itemBuilder: (_, i) {
                    if (_running && i == 0) return _StreamBubble(text: _streamText, tools: _streamTools, images: _streamImages);
                    final msg = items[i - (_running ? 1 : 0)];
                    return _MessageView(
                      message: msg,
                      speaking: _speakingId != null && _speakingId == msg['id'],
                      onSpeak: (text) => _speak(msg['id'] ?? i, text),
                    );
                  },
                ),
        ),
        if (_attached.isNotEmpty)
          SizedBox(
            height: 76,
            child: ListView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 12),
              children: [
                for (final img in _attached)
                  Padding(
                    padding: const EdgeInsets.only(right: 8, bottom: 6),
                    child: Stack(children: [
                      ClipRRect(borderRadius: BorderRadius.circular(10), child: Image.memory(img, width: 70, height: 70, fit: BoxFit.cover)),
                      Positioned(
                        right: 0, top: 0,
                        child: GestureDetector(
                          onTap: () => setState(() => _attached.remove(img)),
                          child: const CircleAvatar(radius: 10, backgroundColor: Colors.black87, child: Icon(Icons.close, size: 13, color: Colors.white)),
                        ),
                      ),
                    ]),
                  ),
              ],
            ),
          ),
        SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(6, 4, 8, 8),
            child: Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
              PopupMenuButton<ImageSource>(
                tooltip: 'Bild anhängen',
                icon: const Icon(Icons.add_photo_alternate_outlined, color: textDim),
                onSelected: _pick,
                itemBuilder: (_) => const [
                  PopupMenuItem(value: ImageSource.camera, child: Text('Foto aufnehmen')),
                  PopupMenuItem(value: ImageSource.gallery, child: Text('Aus Galerie')),
                ],
              ),
              Expanded(
                child: TextField(
                  controller: _input,
                  minLines: 1, maxLines: 6,
                  textCapitalization: TextCapitalization.sentences,
                  decoration: InputDecoration(hintText: _recording ? 'Sprich jetzt …' : (_transcribing ? 'Verstehe …' : 'Nachricht an Alpha')),
                ),
              ),
              if (Live.I.stt && !_running)
                _transcribing
                    ? const Padding(
                        padding: EdgeInsets.all(12),
                        child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2)),
                      )
                    : IconButton(
                        tooltip: _recording ? 'Aufnahme beenden' : 'Sprechen',
                        onPressed: _toggleDictation,
                        icon: Icon(_recording ? Icons.stop_circle_rounded : Icons.mic_none_rounded, color: _recording ? danger : textDim),
                      ),
              const SizedBox(width: 4),
              _running
                  ? IconButton.filledTonal(
                      tooltip: 'Stoppen',
                      onPressed: () => Live.I.send({'t': 'stop', 'chatId': widget.chatId}),
                      icon: const Icon(Icons.stop_rounded),
                    )
                  : IconButton.filled(tooltip: 'Senden', onPressed: _send, icon: const Icon(Icons.arrow_upward_rounded)),
            ]),
          ),
        ),
      ]),
    );
  }
}

final _markdownStyle = MarkdownStyleSheet(
  p: const TextStyle(fontSize: 15.5, height: 1.42, color: Color(0xFFE8EAF0)),
  code: const TextStyle(fontFamily: 'monospace', fontSize: 13.5, backgroundColor: surfaceHigh, color: Color(0xFFCBD2E0)),
  codeblockDecoration: BoxDecoration(color: surface, borderRadius: BorderRadius.circular(10)),
  codeblockPadding: const EdgeInsets.all(12),
  a: const TextStyle(color: cyan),
  blockquoteDecoration: const BoxDecoration(border: Border(left: BorderSide(color: violet, width: 3))),
  blockquotePadding: const EdgeInsets.only(left: 12),
);

void _openLink(String? href) {
  final uri = href == null ? null : Uri.tryParse(href);
  if (uri != null) launchUrl(uri, mode: LaunchMode.externalApplication);
}

class _Markdown extends StatelessWidget {
  const _Markdown(this.text);
  final String text;

  @override
  Widget build(BuildContext context) =>
      MarkdownBody(data: text, selectable: true, styleSheet: _markdownStyle, onTapLink: (_, href, _) => _openLink(href));
}

class _ToolChip extends StatelessWidget {
  const _ToolChip({required this.label, required this.state});
  final String label;
  final String state;

  @override
  Widget build(BuildContext context) {
    final Widget icon = switch (state) {
      'run' => const SizedBox(width: 13, height: 13, child: CircularProgressIndicator(strokeWidth: 2, color: cyan)),
      'wait' => const Icon(Icons.shield_outlined, size: 15, color: violet),
      'err' => const Icon(Icons.close_rounded, size: 15, color: danger),
      _ => const Icon(Icons.check_rounded, size: 15, color: ok),
    };
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 3),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(color: surface, borderRadius: BorderRadius.circular(10)),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        icon,
        const SizedBox(width: 8),
        Flexible(
          child: Text(
            state == 'wait' ? '$label (wartet auf Freigabe)' : label,
            maxLines: 1, overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 12.5, color: textDim, fontFamily: 'monospace'),
          ),
        ),
      ]),
    );
  }
}

void _openImage(BuildContext context, ImageProvider provider) {
  showDialog(
    context: context,
    barrierColor: Colors.black87,
    builder: (c) => GestureDetector(
      onTap: () => Navigator.pop(c),
      child: InteractiveViewer(
        child: Center(child: Image(image: provider)),
      ),
    ),
  );
}

class _StreamBubble extends StatelessWidget {
  const _StreamBubble({required this.text, required this.tools, required this.images});
  final String text;
  final List<Json> tools;
  final List<String> images;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 14, right: 24),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        for (final t in tools) _ToolChip(label: t['label'] as String? ?? '', state: t['state'] as String? ?? 'run'),
        for (final f in images)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: GestureDetector(
              onTap: () => _openImage(context, NetworkImage(Api.media(f))),
              child: ClipRRect(
                borderRadius: BorderRadius.circular(14),
                child: Image.network(Api.media(f), width: 280, fit: BoxFit.cover, errorBuilder: (_, _, _) => const Icon(Icons.image_not_supported_outlined)),
              ),
            ),
          ),
        if (text.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 4), child: _Markdown(text)),
        if (text.isEmpty && images.isEmpty && !tools.any((t) => t['state'] == 'run' || t['state'] == 'wait'))
          const Padding(
            padding: EdgeInsets.only(top: 4),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              AlphaOrb(size: 18, active: true),
              SizedBox(width: 4),
              Text('Alpha denkt nach …', style: TextStyle(color: textDim, fontSize: 13.5)),
            ]),
          ),
      ]),
    );
  }
}

class _MessageView extends StatelessWidget {
  const _MessageView({required this.message, required this.speaking, required this.onSpeak});
  final Json message;
  final bool speaking;
  final void Function(String text) onSpeak;

  @override
  Widget build(BuildContext context) {
    final role = message['role'] as String;
    if (role == 'event') {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 10),
        child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
          const Icon(Icons.schedule, size: 14, color: textDim),
          const SizedBox(width: 6),
          Flexible(child: Text(message['text'] as String? ?? '', style: const TextStyle(color: textDim, fontSize: 12.5))),
        ]),
      );
    }
    if (role == 'user') {
      final images = (message['images'] as List? ?? const []).cast<String>();
      final local = (message['localImages'] as List? ?? const []).cast<Uint8List>();
      final text = message['text'] as String? ?? '';
      return Align(
        alignment: Alignment.centerRight,
        child: Container(
          margin: const EdgeInsets.only(bottom: 14, left: 48),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          decoration: BoxDecoration(color: violet.withValues(alpha: 0.28), borderRadius: BorderRadius.circular(18)),
          child: Column(crossAxisAlignment: CrossAxisAlignment.end, mainAxisSize: MainAxisSize.min, children: [
            for (final f in images)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: GestureDetector(
                  onTap: () => _openImage(context, NetworkImage(Api.media(f))),
                  child: ClipRRect(borderRadius: BorderRadius.circular(12), child: Image.network(Api.media(f), width: 200, fit: BoxFit.cover, errorBuilder: (_, _, _) => const Icon(Icons.image_not_supported_outlined))),
                ),
              ),
            for (final b in local)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: GestureDetector(
                  onTap: () => _openImage(context, MemoryImage(b)),
                  child: ClipRRect(borderRadius: BorderRadius.circular(12), child: Image.memory(b, width: 200, fit: BoxFit.cover)),
                ),
              ),
            if (text.isNotEmpty && text != '(Bild)') SelectableText(text, style: const TextStyle(fontSize: 15.5, height: 1.35)),
          ]),
        ),
      );
    }
    final parts = (message['parts'] as List? ?? const []).cast<Json>();
    final images = (message['images'] as List? ?? const []).cast<String>();
    final sources = (message['sources'] as List? ?? const []).cast<Json>();
    final fullText = parts.where((p) => p['k'] != 'tool').map((p) => p['text'] as String? ?? '').join('\n').trim();
    return Padding(
      padding: const EdgeInsets.only(bottom: 14, right: 24),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        if (message['proactive'] == true)
          const Padding(
            padding: EdgeInsets.only(bottom: 4),
            child: Text('Alpha meldet sich von selbst', style: TextStyle(color: violet, fontSize: 12, fontWeight: FontWeight.w600)),
          ),
        for (final p in parts)
          if (p['k'] == 'tool')
            // In stored history an unanswered call is simply over, never still spinning.
            _ToolChip(label: p['label'] as String? ?? '', state: p['state'] == 'err' ? 'err' : 'ok')
          else
            Padding(padding: const EdgeInsets.symmetric(vertical: 3), child: _Markdown(p['text'] as String? ?? '')),
        for (final f in images)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: GestureDetector(
              onTap: () => _openImage(context, NetworkImage(Api.media(f))),
              child: ClipRRect(
                borderRadius: BorderRadius.circular(14),
                child: Image.network(Api.media(f), width: 280, fit: BoxFit.cover, errorBuilder: (_, _, _) => const Icon(Icons.image_not_supported_outlined)),
              ),
            ),
          ),
        if (sources.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Wrap(spacing: 6, runSpacing: 6, children: [
              for (final s in sources.take(6))
                ActionChip(
                  visualDensity: VisualDensity.compact,
                  backgroundColor: surface,
                  side: BorderSide.none,
                  avatar: const Icon(Icons.link, size: 14, color: cyan),
                  label: Text(Uri.tryParse(s['url'] as String)?.host.replaceFirst('www.', '') ?? 'Quelle', style: const TextStyle(fontSize: 12)),
                  onPressed: () => _openLink(s['url'] as String?),
                ),
            ]),
          ),
        if (fullText.isNotEmpty && Live.I.status['tts'] == true)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: InkWell(
              borderRadius: BorderRadius.circular(8),
              onTap: () => onSpeak(fullText),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
                child: Row(mainAxisSize: MainAxisSize.min, children: [
                  Icon(speaking ? Icons.stop_circle_outlined : Icons.volume_up_outlined, size: 15, color: speaking ? violet : textDim),
                  const SizedBox(width: 4),
                  Text(speaking ? 'Stopp' : 'Vorlesen', style: TextStyle(fontSize: 12, color: speaking ? violet : textDim)),
                ]),
              ),
            ),
          ),
      ]),
    );
  }
}
