import 'dart:async';

import 'package:flutter/material.dart';

import 'call_page.dart';
import 'chat_page.dart';
import 'core.dart';
import 'settings_page.dart';
import 'theme.dart';

class ChatsPage extends StatefulWidget {
  const ChatsPage({super.key});

  @override
  State<ChatsPage> createState() => _ChatsPageState();
}

class _ChatsPageState extends State<ChatsPage> {
  List<Json> _chats = [];
  StreamSubscription<Json>? _sub;
  bool _wasConnected = false;

  @override
  void initState() {
    super.initState();
    Live.I.addListener(_onLive);
    _sub = Live.I.events.listen((m) {
      if (m['t'] == 'done') _load();
    });
    if (Live.I.connected) _load();
  }

  @override
  void dispose() {
    Live.I.removeListener(_onLive);
    _sub?.cancel();
    super.dispose();
  }

  void _onLive() {
    if (Live.I.connected && !_wasConnected) _load();
    _wasConnected = Live.I.connected;
    if (mounted) setState(() {});
  }

  Future<void> _load() async {
    try {
      final list = (await Api.get('/api/chats') as List).cast<Json>();
      if (mounted) setState(() => _chats = list);
    } catch (_) {}
  }

  Future<void> _open(Json chat) async {
    await Navigator.push(context, MaterialPageRoute(builder: (_) => ChatPage(chatId: chat['id'] as String, title: chat['title'] as String)));
    _load();
  }

  Future<void> _newChat() async {
    try {
      _open(await Api.post('/api/chats') as Json);
    } catch (e) {
      if (mounted) toast(context, 'Alpha ist gerade nicht erreichbar.');
    }
  }

  Future<void> _chatMenu(Json chat) async {
    final action = await showModalBottomSheet<String>(
      context: context,
      builder: (c) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          ListTile(leading: const Icon(Icons.edit_outlined), title: const Text('Umbenennen'), onTap: () => Navigator.pop(c, 'rename')),
          ListTile(leading: const Icon(Icons.delete_outline, color: danger), title: const Text('Löschen', style: TextStyle(color: danger)), onTap: () => Navigator.pop(c, 'delete')),
        ]),
      ),
    );
    if (!mounted) return;
    if (action == 'rename') {
      final ctrl = TextEditingController(text: chat['title'] as String? ?? '');
      final next = await showDialog<String>(
        context: context,
        builder: (c) => AlertDialog(
          title: const Text('Chat umbenennen'),
          content: TextField(controller: ctrl, autofocus: true, textCapitalization: TextCapitalization.sentences),
          actions: [
            TextButton(onPressed: () => Navigator.pop(c), child: const Text('Abbrechen')),
            FilledButton(onPressed: () => Navigator.pop(c, ctrl.text.trim()), child: const Text('Speichern')),
          ],
        ),
      );
      ctrl.dispose();
      if (next != null && next.isNotEmpty) {
        await Api.patch('/api/chats/${chat['id']}', {'title': next});
        _load();
      }
      return;
    }
    if (action != 'delete') return;
    final sure = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Chat löschen?'),
        content: Text('„${chat['title']}“ wird mit allen Nachrichten gelöscht.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Abbrechen')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('Löschen')),
        ],
      ),
    );
    if (sure != true) return;
    await Api.del('/api/chats/${chat['id']}');
    _load();
  }

  Future<void> _settings() async {
    await Navigator.push(context, MaterialPageRoute(builder: (_) => const SettingsPage()));
    if (mounted) setState(() {});
    _load();
  }

  String get _statusText {
    if (!Cfg.paired) return 'Nicht gekoppelt';
    if (!Live.I.connected) return 'Verbinde …';
    return Live.I.mac ? 'Online · Mac verbunden' : 'Online · Mac nicht verbunden';
  }

  @override
  Widget build(BuildContext context) {
    final online = Live.I.connected;
    return Scaffold(
      appBar: AppBar(
        titleSpacing: 8,
        title: Row(children: [
          AlphaOrb(size: 30, active: online),
          const SizedBox(width: 6),
          Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            const Text('Alpha', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 20)),
            Text(_statusText, style: TextStyle(fontSize: 12, color: online ? ok : textDim)),
          ]),
        ]),
        actions: [
          if (Cfg.paired) ...[
            IconButton(tooltip: 'Geplante Aufgaben', icon: const Icon(Icons.schedule), onPressed: () => openTasksPage(context)),
            IconButton(tooltip: 'Gedächtnis', icon: const Icon(Icons.psychology_outlined), onPressed: () => openMemoriesPage(context)),
            IconButton(
              tooltip: 'Alpha anrufen',
              icon: const Icon(Icons.call_outlined),
              onPressed: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const CallPage(chatId: 'main'))),
            ),
          ],
          IconButton(tooltip: 'Einstellungen', icon: const Icon(Icons.tune), onPressed: _settings),
        ],
      ),
      floatingActionButton: Cfg.paired
          ? FloatingActionButton.extended(onPressed: _newChat, icon: const Icon(Icons.add), label: const Text('Neuer Chat'))
          : null,
      body: !Cfg.paired
          ? _Onboarding(onPair: _settings)
          : RefreshIndicator(
              onRefresh: () async {
                Live.I.connect();
                await _load();
              },
              child: ListView.separated(
                padding: const EdgeInsets.fromLTRB(12, 8, 12, 96),
                itemCount: _chats.length,
                separatorBuilder: (_, _) => const SizedBox(height: 8),
                itemBuilder: (_, i) {
                  final c = _chats[i];
                  final main = c['id'] == 'main';
                  return Card(
                    clipBehavior: Clip.antiAlias,
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(16),
                      side: main ? BorderSide(color: violet.withValues(alpha: 0.5)) : BorderSide.none,
                    ),
                    child: ListTile(
                      contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
                      leading: main ? const AlphaOrb(size: 30) : const CircleAvatar(backgroundColor: surfaceHigh, child: Icon(Icons.chat_bubble_outline, size: 18, color: textDim)),
                      title: Text(c['title'] as String, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600)),
                      subtitle: Text(
                        (c['preview'] as String).isEmpty ? (main ? 'Hier meldet sich Alpha auch von selbst.' : 'Noch leer') : c['preview'] as String,
                        maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(color: textDim),
                      ),
                      onTap: () => _open(c),
                      onLongPress: main ? null : () => _chatMenu(c),
                    ),
                  );
                },
              ),
            ),
    );
  }
}

class _Onboarding extends StatelessWidget {
  const _Onboarding({required this.onPair});
  final VoidCallback onPair;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          const AlphaOrb(size: 96, active: true),
          const SizedBox(height: 28),
          const Text('Hi, ich bin Alpha.', style: TextStyle(fontSize: 26, fontWeight: FontWeight.w700)),
          const SizedBox(height: 10),
          const Text(
            'Koppel mich mit deinem Mac: Öffne dort http://localhost:8787/pair und scanne den QR-Code.',
            textAlign: TextAlign.center, style: TextStyle(color: textDim, fontSize: 15, height: 1.4),
          ),
          const SizedBox(height: 24),
          FilledButton.icon(onPressed: onPair, icon: const Icon(Icons.qr_code_scanner), label: const Text('Jetzt koppeln')),
        ]),
      ),
    );
  }
}
