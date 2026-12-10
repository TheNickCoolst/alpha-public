// Connection to Alpha's server: stored pairing, REST calls, and the live event socket.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

typedef Json = Map<String, dynamic>;

class Cfg {
  static late SharedPreferences prefs;

  static Future<void> load() async => prefs = await SharedPreferences.getInstance();

  static String get url => prefs.getString('url') ?? '';
  static String get lan => prefs.getString('lan') ?? '';
  static String get token => prefs.getString('token') ?? '';
  static bool get paired => token.isNotEmpty && (url.isNotEmpty || lan.isNotEmpty);

  static Future<void> save({required String url, required String lan, required String token}) async {
    String clean(String s) => s.trim().replaceAll(RegExp(r'/+$'), '');
    await prefs.setString('url', clean(url));
    await prefs.setString('lan', clean(lan));
    await prefs.setString('token', token.trim());
  }

  /// Applies the payload of the pairing QR code shown on the Mac.
  static Future<bool> applyQr(String raw) async {
    try {
      final j = jsonDecode(raw) as Json;
      if (j['token'] is! String || (j['token'] as String).trim().isEmpty) return false;
      await save(url: (j['url'] ?? '') as String, lan: (j['lan'] ?? '') as String, token: j['token'] as String);
      return true;
    } catch (_) {
      return false;
    }
  }
}

Future<bool> _alive(String base, Duration timeout) async {
  if (base.isEmpty) return false;
  try {
    return (await http.get(Uri.parse('$base/health')).timeout(timeout)).statusCode == 200;
  } catch (_) {
    return false;
  }
}

/// Picks the address that answers: the home WLAN one when reachable, else the public one.
Future<String?> resolveBase() async {
  final lan = _alive(Cfg.lan, const Duration(milliseconds: 1500));
  final pub = _alive(Cfg.url, const Duration(seconds: 6));
  if (await lan) return Cfg.lan;
  if (await pub) return Cfg.url;
  return null;
}

class Api {
  static String base = '';

  static Map<String, String> get _headers => {'authorization': 'Bearer ${Cfg.token}', 'content-type': 'application/json'};

  static dynamic _decode(http.Response r) {
    final body = r.body.isEmpty ? null : jsonDecode(utf8.decode(r.bodyBytes));
    if (r.statusCode >= 400) throw Exception(body is Map ? body['error'] ?? 'Fehler ${r.statusCode}' : 'Fehler ${r.statusCode}');
    return body;
  }

  static Future<dynamic> get(String path) async =>
      _decode(await http.get(Uri.parse('$base$path'), headers: _headers).timeout(const Duration(seconds: 15)));

  static Future<dynamic> post(String path, [Object? body]) async =>
      _decode(await http.post(Uri.parse('$base$path'), headers: _headers, body: jsonEncode(body ?? {})).timeout(const Duration(seconds: 15)));

  static Future<dynamic> patch(String path, [Object? body]) async =>
      _decode(await http.patch(Uri.parse('$base$path'), headers: _headers, body: jsonEncode(body ?? {})).timeout(const Duration(seconds: 15)));

  static Future<dynamic> del(String path) async =>
      _decode(await http.delete(Uri.parse('$base$path'), headers: _headers).timeout(const Duration(seconds: 15)));

  /// Alpha's voice for one piece of text, or null when the server has no voice available.
  static Future<Uint8List?> tts(String text) async {
    try {
      final r = await http
          .post(Uri.parse('$base/api/tts'), headers: _headers, body: jsonEncode({'text': text}))
          .timeout(const Duration(seconds: 25));
      return r.statusCode == 200 && r.bodyBytes.isNotEmpty ? r.bodyBytes : null;
    } catch (_) {
      return null;
    }
  }

  /// Transcribes recorded audio via the server's ElevenLabs STT endpoint.
  static Future<String> stt(Uint8List bytes, {String contentType = 'audio/mp4'}) async {
    final r = await http
        .post(
          Uri.parse('$base/api/stt'),
          headers: {'authorization': 'Bearer ${Cfg.token}', 'content-type': contentType},
          body: bytes,
        )
        .timeout(const Duration(seconds: 30));
    final j = _decode(r) as Json?;
    return (j?['text'] as String? ?? '').trim();
  }

  static String ttsStreamUrl(String streamId) => '$base/api/tts/stream/$streamId?token=${Uri.encodeComponent(Cfg.token)}';

  static String ttsUrl(String text) => '$base/api/tts?token=${Uri.encodeComponent(Cfg.token)}&text=${Uri.encodeComponent(text)}';

  static String media(String file) => '$base/api/media/$file?token=${Uri.encodeComponent(Cfg.token)}';
}

/// The live socket. Reconnects on its own; pages listen to [events] and to connection changes.
class Live extends ChangeNotifier {
  Live._();
  static final Live I = Live._();

  final _events = StreamController<Json>.broadcast();
  Stream<Json> get events => _events.stream;

  WebSocket? _ws;
  Timer? _retry;
  bool _connecting = false;
  bool connected = false;
  bool mac = false;
  Json status = {};
  bool get stt => status['stt'] == true;

  Future<void> connect() async {
    if (_connecting || connected || !Cfg.paired) return;
    _connecting = true;
    _retry?.cancel();
    try {
      final base = await resolveBase();
      if (base == null) throw const SocketException('unreachable');
      Api.base = base;
      final ws = await WebSocket.connect('${base.replaceFirst('http', 'ws')}/ws?token=${Uri.encodeComponent(Cfg.token)}')
          .timeout(const Duration(seconds: 8));
      ws.pingInterval = const Duration(seconds: 20);
      _ws = ws;
      connected = true;
      notifyListeners();
      ws.listen(_onData, onDone: () => _lost(ws), onError: (_) => _lost(ws), cancelOnError: true);
    } catch (_) {
      _retry = Timer(const Duration(seconds: 4), connect);
    } finally {
      _connecting = false;
    }
  }

  void _onData(dynamic data) {
    final m = jsonDecode(data as String) as Json;
    if (m['t'] == 'ready' || m['t'] == 'status') {
      mac = m['mac'] == true;
      if (m['t'] == 'ready') {
        status = m;
        // The tunnel address changes when the Mac restarts; learn the new one whenever we are connected.
        final public = m['publicUrl'];
        if (public is String && public.isNotEmpty && public != Cfg.url) Cfg.prefs.setString('url', public);
      }
      notifyListeners();
    }
    _events.add(m);
  }

  void _lost(WebSocket ws) {
    if (_ws != ws) return;
    _ws = null;
    connected = false;
    notifyListeners();
    _retry?.cancel();
    _retry = Timer(const Duration(seconds: 3), connect);
  }

  /// Drops the socket and connects again, e.g. after new pairing data or returning to the app.
  void reconnect() {
    final old = _ws;
    _ws = null;
    old?.close();
    if (connected) {
      connected = false;
      notifyListeners();
    }
    connect();
  }

  bool send(Json message) {
    final ws = _ws;
    if (ws == null) return false;
    ws.add(jsonEncode(message));
    return true;
  }
}
