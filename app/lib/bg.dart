// Foreground service that keeps a socket to Alpha open while the app is closed,
// so pushes, finished answers and approval requests still reach the phone.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:ui';

import 'package:flutter_background_service/flutter_background_service.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _serviceChannel = 'alpha_service';
const _messageChannel = 'alpha_messages';
const _serviceNotificationId = 4711;
const _initSettings = InitializationSettings(android: AndroidInitializationSettings('ic_bg_service_small'));

Future<void> initBackground() async {
  final fln = FlutterLocalNotificationsPlugin();
  await fln.initialize(settings: _initSettings);
  final android = fln.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
  await android?.createNotificationChannel(const AndroidNotificationChannel(
    _serviceChannel, 'Verbindung zu Alpha',
    description: 'Hält die Verbindung im Hintergrund offen.', importance: Importance.low,
  ));
  await android?.createNotificationChannel(const AndroidNotificationChannel(
    _messageChannel, 'Nachrichten von Alpha',
    description: 'Antworten, Erinnerungen und Freigabe-Anfragen.', importance: Importance.high,
  ));
  await android?.requestNotificationsPermission();

  final service = FlutterBackgroundService();
  await service.configure(
    androidConfiguration: AndroidConfiguration(
      onStart: backgroundMain,
      autoStart: true,
      autoStartOnBoot: true,
      isForegroundMode: true,
      notificationChannelId: _serviceChannel,
      initialNotificationTitle: 'Alpha',
      initialNotificationContent: 'Verbindung wird aufgebaut',
      foregroundServiceNotificationId: _serviceNotificationId,
      foregroundServiceTypes: [AndroidForegroundType.remoteMessaging],
    ),
    iosConfiguration: IosConfiguration(autoStart: false),
  );
  if (!await service.isRunning()) await service.startService();
}

/// Tells the service whether the app is on screen; while it is, the app shows things itself.
void setAppVisible(bool visible) => FlutterBackgroundService().invoke('visible', {'value': visible});

/// Asks the service to reconnect with freshly stored pairing data.
void reconnectBackground() => FlutterBackgroundService().invoke('reconnect');

@pragma('vm:entry-point')
void backgroundMain(ServiceInstance service) async {
  DartPluginRegistrant.ensureInitialized();
  final fln = FlutterLocalNotificationsPlugin();
  await fln.initialize(settings: _initSettings);
  final prefs = await SharedPreferences.getInstance();

  var appVisible = false;
  WebSocket? socket;
  Timer? retry;

  void setStatus(String text) {
    if (service is AndroidServiceInstance) service.setForegroundNotificationInfo(title: 'Alpha', content: text);
  }

  void show(int id, String title, String body) {
    fln.show(
      id: id, title: title, body: body,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          _messageChannel, 'Nachrichten von Alpha',
          importance: Importance.high, priority: Priority.high,
          styleInformation: BigTextStyleInformation(body),
        ),
      ),
    );
  }

  void onEvent(Map<String, dynamic> m) {
    final eid = m['eid'];
    if (eid is int) {
      // Each durable event is announced once, even across reconnects and replays.
      if (eid <= (prefs.getInt('bg_eid') ?? 0)) return;
      prefs.setInt('bg_eid', eid);
    }
    final id = eid is int ? eid % 100000 : DateTime.now().millisecondsSinceEpoch % 100000;
    switch (m['t']) {
      case 'notify':
        show(id, m['title'] as String? ?? 'Alpha', m['body'] as String? ?? '');
      case 'approval':
        if (!appVisible) show(id, 'Alpha braucht deine Freigabe', m['label'] as String? ?? '');
      case 'done':
        final preview = m['preview'] as String? ?? '';
        if (!appVisible && m['mode'] == 'chat' && preview.isNotEmpty) show(id, 'Alpha', preview);
    }
  }

  Future<void> connect() async {
    retry?.cancel();
    final old = socket;
    socket = null;
    await old?.close();
    await prefs.reload();
    final token = prefs.getString('token') ?? '';
    final bases = [prefs.getString('lan') ?? '', prefs.getString('url') ?? ''].where((b) => b.isNotEmpty);
    for (final base in bases) {
      try {
        final ws = await WebSocket.connect('${base.replaceFirst('http', 'ws')}/ws?token=${Uri.encodeComponent(token)}')
            .timeout(const Duration(seconds: 6));
        ws.pingInterval = const Duration(seconds: 25);
        socket = ws;
        setStatus('Verbunden');
        ws.add(jsonEncode({'t': 'hello', 'since': prefs.getInt('bg_eid') ?? 0}));
        void lost() {
          if (socket != ws) return;
          socket = null;
          setStatus('Getrennt, verbinde neu');
          retry = Timer(const Duration(seconds: 10), connect);
        }
        ws.listen((data) {
          try {
            final m = jsonDecode(data as String) as Map<String, dynamic>;
            // On a fresh install nothing older than "now" should be announced.
            if (m['t'] == 'ready' && prefs.getInt('bg_eid') == null) prefs.setInt('bg_eid', m['lastEid'] as int? ?? 0);
            onEvent(m);
          } catch (_) {}
        }, onDone: lost, onError: (_) => lost(), cancelOnError: true);
        return;
      } catch (_) {}
    }
    setStatus(token.isEmpty ? 'Nicht gekoppelt' : 'Alpha nicht erreichbar');
    retry = Timer(const Duration(seconds: 20), connect);
  }

  service.on('visible').listen((e) => appVisible = e?['value'] == true);
  service.on('reconnect').listen((_) => connect());
  connect();
}
