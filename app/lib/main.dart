import 'dart:async';

import 'package:flutter/material.dart';

import 'bg.dart';
import 'chats_page.dart';
import 'core.dart';
import 'theme.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await Cfg.load();
  runApp(const AlphaApp());
}

/// Starts everything that needs a pairing: the live socket and the background service.
Future<void> startConnections() async {
  if (!Cfg.paired) return;
  Live.I.reconnect();
  await initBackground();
  reconnectBackground();
  setAppVisible(true);
}

class AlphaApp extends StatefulWidget {
  const AlphaApp({super.key});

  @override
  State<AlphaApp> createState() => _AlphaAppState();
}

class _AlphaAppState extends State<AlphaApp> with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    startConnections();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (!Cfg.paired) return;
    if (state == AppLifecycleState.resumed) {
      setAppVisible(true);
      Live.I.connect();
    } else if (state == AppLifecycleState.paused) {
      setAppVisible(false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Alpha',
      debugShowCheckedModeBanner: false,
      theme: alphaTheme,
      builder: (context, child) => ApprovalHost(child: child!),
      home: const ChatsPage(),
    );
  }
}

/// Shows Alpha's approval requests on top of whatever page is open.
class ApprovalHost extends StatefulWidget {
  const ApprovalHost({super.key, required this.child});
  final Widget child;

  @override
  State<ApprovalHost> createState() => _ApprovalHostState();
}

class _ApprovalHostState extends State<ApprovalHost> {
  final List<Json> _pending = [];
  StreamSubscription<Json>? _sub;
  bool _wasConnected = false;

  @override
  void initState() {
    super.initState();
    _sub = Live.I.events.listen(_onEvent);
    Live.I.addListener(_onLive);
  }

  @override
  void dispose() {
    _sub?.cancel();
    Live.I.removeListener(_onLive);
    super.dispose();
  }

  void _onLive() {
    if (Live.I.connected && !_wasConnected) _refresh();
    _wasConnected = Live.I.connected;
  }

  Future<void> _refresh() async {
    try {
      final list = (await Api.get('/api/approvals') as List).cast<Json>();
      if (mounted) setState(() => _pending..clear()..addAll(list));
    } catch (_) {}
  }

  void _onEvent(Json m) {
    if (m['t'] == 'approval' && !_pending.any((p) => p['id'] == m['id'])) {
      setState(() => _pending.add(m));
    } else if (m['t'] == 'approval_done') {
      setState(() => _pending.removeWhere((p) => p['id'] == m['id']));
    }
  }

  Future<void> _answer(Json approval, bool allow) async {
    setState(() => _pending.remove(approval));
    if (!Live.I.send({'t': 'approval', 'id': approval['id'], 'allow': allow})) {
      try {
        await Api.post('/api/approvals/${approval['id']}', {'allow': allow});
      } catch (_) {}
    }
  }

  @override
  Widget build(BuildContext context) {
    return Stack(
      children: [
        widget.child,
        if (_pending.isNotEmpty)
          Positioned(
            left: 12, right: 12, top: MediaQuery.of(context).padding.top + 8,
            child: _ApprovalCard(approval: _pending.first, more: _pending.length - 1, onAnswer: (allow) => _answer(_pending.first, allow)),
          ),
      ],
    );
  }
}

class _ApprovalCard extends StatelessWidget {
  const _ApprovalCard({required this.approval, required this.more, required this.onAnswer});
  final Json approval;
  final int more;
  final void Function(bool allow) onAnswer;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: surfaceHigh,
      elevation: 12,
      borderRadius: BorderRadius.circular(18),
      child: Container(
        decoration: BoxDecoration(borderRadius: BorderRadius.circular(18), border: Border.all(color: violet.withValues(alpha: 0.6))),
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(children: [
              const Icon(Icons.shield_outlined, color: violet, size: 20),
              const SizedBox(width: 8),
              Expanded(child: Text('Alpha braucht deine Freigabe${more > 0 ? '  (+$more)' : ''}', style: const TextStyle(fontWeight: FontWeight.w600))),
            ]),
            const SizedBox(height: 8),
            Text(approval['label'] as String? ?? '', style: const TextStyle(fontSize: 15)),
            const SizedBox(height: 8),
            Container(
              width: double.infinity,
              constraints: const BoxConstraints(maxHeight: 180),
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(10)),
              child: SingleChildScrollView(
                child: Text(approval['detail'] as String? ?? '', style: const TextStyle(fontFamily: 'monospace', fontSize: 12.5, color: Color(0xFFCBD2E0))),
              ),
            ),
            const SizedBox(height: 12),
            Row(children: [
              Expanded(child: OutlinedButton(onPressed: () => onAnswer(false), child: const Text('Ablehnen'))),
              const SizedBox(width: 10),
              Expanded(child: FilledButton(onPressed: () => onAnswer(true), child: const Text('Erlauben'))),
            ]),
          ],
        ),
      ),
    );
  }
}
