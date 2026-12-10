import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/material.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:permission_handler/permission_handler.dart';

import 'core.dart';
import 'main.dart';
import 'theme.dart';

class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key});

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  late final _url = TextEditingController(text: Cfg.url);
  late final _lan = TextEditingController(text: Cfg.lan);
  late final _token = TextEditingController(text: Cfg.token);
  final _voice = TextEditingController();
  Json _settings = {};
  List<Json> _models = [];
  Json _status = {};
  bool _wasConnected = false;

  @override
  void initState() {
    super.initState();
    Live.I.addListener(_onLive);
    _wasConnected = Live.I.connected;
    if (Live.I.connected) _load();
  }

  @override
  void dispose() {
    Live.I.removeListener(_onLive);
    for (final c in [_url, _lan, _token, _voice]) {
      c.dispose();
    }
    super.dispose();
  }

  void _onLive() {
    if (Live.I.connected && !_wasConnected) _load();
    _wasConnected = Live.I.connected;
    if (mounted) setState(() {});
  }

  Future<void> _load() async {
    try {
      final s = await Api.get('/api/settings') as Json;
      final st = await Api.get('/api/status') as Json;
      if (!mounted) return;
      setState(() {
        _settings = s['settings'] as Json;
        _models = (s['models'] as List).cast<Json>();
        _status = st;
        _voice.text = _settings['voice_id'] as String? ?? '';
      });
    } catch (_) {}
  }

  Future<void> _set(String key, String value) async {
    setState(() => _settings[key] = value);
    try {
      await Api.post('/api/settings', {key: value});
    } catch (_) {
      if (mounted) toast(context, 'Konnte nicht speichern.');
    }
  }

  Future<void> _connect() async {
    await Cfg.save(url: _url.text, lan: _lan.text, token: _token.text);
    await startConnections();
    if (mounted) toast(context, 'Gespeichert. Verbinde …');
  }

  Future<void> _scan() async {
    final raw = await Navigator.push<String>(context, MaterialPageRoute(builder: (_) => const _ScanPage()));
    if (raw == null || !mounted) return;
    if (!await Cfg.applyQr(raw)) {
      if (mounted) toast(context, 'Das ist kein Alpha-QR-Code.');
      return;
    }
    _url.text = Cfg.url;
    _lan.text = Cfg.lan;
    _token.text = Cfg.token;
    await startConnections();
    if (mounted) toast(context, 'Gekoppelt.');
  }

  Future<void> _testVoice() async {
    await _set('voice_id', _voice.text.trim());
    final audio = await Api.tts('Hi, ich bin Alpha. So klinge ich.');
    if (!mounted) return;
    if (audio == null) return toast(context, 'Keine Stimme vom Server. Fish-Audio-Key oder Voice-ID prüfen.');
    final player = AudioPlayer();
    player.onPlayerComplete.first.then((_) => player.dispose());
    await player.play(BytesSource(audio, mimeType: 'audio/mpeg'));
  }

  Widget _dropdown(String label, String key, List<DropdownMenuItem<String>> items) {
    final value = _settings[key] as String? ?? '';
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: DropdownButtonFormField<String>(
        initialValue: items.any((i) => i.value == value) ? value : null,
        decoration: InputDecoration(labelText: label),
        items: items,
        onChanged: (v) => v == null ? null : _set(key, v),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final online = Live.I.connected;
    final modelItems = [for (final m in _models) DropdownMenuItem(value: m['id'] as String, child: Text(m['label'] as String))];
    final usage = _status['usage'] as Json? ?? {};
    final google = _status['google'] as Json? ?? {};
    String money(dynamic v) => '${((v as num?) ?? 0).toStringAsFixed(2)} \$';

    return Scaffold(
      appBar: AppBar(title: const Text('Einstellungen')),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
        children: [
          const _Header('Verbindung'),
          Row(children: [
            Icon(Icons.circle, size: 10, color: online ? ok : danger),
            const SizedBox(width: 8),
            Expanded(child: Text(online ? 'Verbunden über ${Api.base}' : (Cfg.paired ? 'Nicht erreichbar' : 'Noch nicht gekoppelt'), style: const TextStyle(color: textDim))),
          ]),
          const SizedBox(height: 12),
          FilledButton.icon(onPressed: _scan, icon: const Icon(Icons.qr_code_scanner), label: const Text('QR-Code scannen')),
          const SizedBox(height: 6),
          const Text('Am Mac http://localhost:8787/pair öffnen.', style: TextStyle(color: textDim, fontSize: 12.5)),
          ExpansionTile(
            tilePadding: EdgeInsets.zero,
            title: const Text('Manuell eintragen', style: TextStyle(fontSize: 14.5)),
            childrenPadding: const EdgeInsets.only(bottom: 8),
            children: [
              TextField(controller: _url, decoration: const InputDecoration(labelText: 'Adresse von überall (https://…)'), keyboardType: TextInputType.url),
              const SizedBox(height: 10),
              TextField(controller: _lan, decoration: const InputDecoration(labelText: 'Adresse im WLAN (http://192.168…:8787)'), keyboardType: TextInputType.url),
              const SizedBox(height: 10),
              TextField(controller: _token, decoration: const InputDecoration(labelText: 'Token'), obscureText: true),
              const SizedBox(height: 10),
              Align(alignment: Alignment.centerRight, child: OutlinedButton(onPressed: _connect, child: const Text('Speichern und verbinden'))),
            ],
          ),
          if (online && _settings.isNotEmpty) ...[
            const _Header('Alphas Gehirn'),
            _dropdown('Modell für Chats', 'model', modelItems),
            _dropdown('Modell für Anrufe', 'call_model', [const DropdownMenuItem(value: '', child: Text('Wie im Chat')), ...modelItems]),
            _dropdown('Modell für Hintergrund-Checks', 'bg_model', modelItems),
            _dropdown('Von selbst nach dem Rechten sehen', 'hb_min', const [
              DropdownMenuItem(value: '0', child: Text('Aus')),
              DropdownMenuItem(value: '15', child: Text('Alle 15 Minuten')),
              DropdownMenuItem(value: '30', child: Text('Alle 30 Minuten')),
              DropdownMenuItem(value: '60', child: Text('Jede Stunde')),
              DropdownMenuItem(value: '180', child: Text('Alle 3 Stunden')),
            ]),
            const _Header('Stimme'),
            TextField(controller: _voice, decoration: const InputDecoration(labelText: 'Fish Audio Voice-ID (leer = Standardstimme)')),
            const SizedBox(height: 8),
            Align(alignment: Alignment.centerRight, child: OutlinedButton.icon(onPressed: _testVoice, icon: const Icon(Icons.volume_up_outlined), label: const Text('Speichern und anhören'))),
            const _Header('Status'),
            _Fact('Mac', Live.I.mac ? 'verbunden' : 'nicht verbunden'),
            _Fact('Stimme (Fish Audio)', _status['tts'] == true ? 'bereit' : 'kein Key, Handy-Stimme'),
            _Fact('Spracherkennung (ElevenLabs)', _status['stt'] == true ? 'bereit' : 'Geräte-Standard'),
            _Fact('Mail', ((_status['mail'] as List?) ?? const []).isEmpty ? 'nicht eingerichtet' : (_status['mail'] as List).join(', ')),
            _Fact('Google', google['ready'] == true ? '${google['email']}' : (google['configured'] == true ? 'Login am Mac offen' : 'nicht eingerichtet')),
            _Fact('Kosten heute', '${money(usage['today'])} von ${money(usage['dailyBudget'])} Hintergrund-Budget'),
            _Fact('Kosten diesen Monat', money(usage['month'])),
            const SizedBox(height: 8),
            ListTile(
              contentPadding: EdgeInsets.zero, leading: const Icon(Icons.schedule), title: const Text('Geplante Aufgaben'), trailing: const Icon(Icons.chevron_right),
              onTap: () => openTasksPage(context),
            ),
            ListTile(
              contentPadding: EdgeInsets.zero, leading: const Icon(Icons.psychology_outlined), title: const Text('Gedächtnis'), trailing: const Icon(Icons.chevron_right),
              onTap: () => openMemoriesPage(context),
            ),
          ],
          const _Header('Handy'),
          ListTile(
            contentPadding: EdgeInsets.zero, leading: const Icon(Icons.battery_saver_outlined),
            title: const Text('Akku-Optimierung für Alpha ausschalten'),
            subtitle: const Text('Sonst beendet Android die Verbindung im Hintergrund und Pushes kommen verspätet.', style: TextStyle(color: textDim, fontSize: 12.5)),
            onTap: () async {
              final r = await Permission.ignoreBatteryOptimizations.request();
              if (context.mounted) toast(context, r.isGranted ? 'Erledigt.' : 'Nicht geändert.');
            },
          ),
        ],
      ),
    );
  }
}

void openTasksPage(BuildContext context) {
  Navigator.push(context, MaterialPageRoute(builder: (_) => CollectionPage(
    title: 'Geplante Aufgaben', path: '/api/tasks', empty: 'Alpha hat nichts geplant.',
    line: (t) => (t['title'] as String, '${_when(t)}\n${t['prompt']}'),
  )));
}

void openMemoriesPage(BuildContext context) {
  Navigator.push(context, MaterialPageRoute(builder: (_) => CollectionPage(
    title: 'Gedächtnis', path: '/api/memories', empty: 'Alpha hat sich noch nichts gemerkt.',
    line: (m) => (m['text'] as String, '${m['category']}${m['important'] == true ? ' · wichtig' : ''}'),
  )));
}

String _when(Json t) {
  final next = t['next_run'] as int?;
  final at = next == null ? '' : ', nächster Lauf ${DateTime.fromMillisecondsSinceEpoch(next).toString().substring(0, 16)}';
  return switch (t['kind']) {
    'daily' => 'Täglich ${t['time']}$at',
    'interval' => 'Alle ${t['every_min']} Minuten$at',
    _ => 'Einmalig$at',
  };
}

class _Header extends StatelessWidget {
  const _Header(this.text);
  final String text;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(top: 26, bottom: 12),
        child: Text(text.toUpperCase(), style: const TextStyle(color: violet, fontSize: 12.5, fontWeight: FontWeight.w700, letterSpacing: 1.1)),
      );
}

class _Fact extends StatelessWidget {
  const _Fact(this.label, this.value);
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 5),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          SizedBox(width: 150, child: Text(label, style: const TextStyle(color: textDim))),
          Expanded(child: Text(value)),
        ]),
      );
}

/// A deletable list backed by a REST collection (tasks, memories).
class CollectionPage extends StatefulWidget {
  const CollectionPage({super.key, required this.title, required this.path, required this.empty, required this.line});
  final String title;
  final String path;
  final String empty;
  final (String, String) Function(Json item) line;

  @override
  State<CollectionPage> createState() => _CollectionPageState();
}

class _CollectionPageState extends State<CollectionPage> {
  List<Json>? _items;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final list = (await Api.get(widget.path) as List).cast<Json>();
      if (mounted) setState(() => _items = list);
    } catch (_) {
      if (mounted) setState(() => _items = []);
    }
  }

  @override
  Widget build(BuildContext context) {
    final items = _items;
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: items == null
          ? const Center(child: CircularProgressIndicator())
          : items.isEmpty
              ? Center(child: Text(widget.empty, style: const TextStyle(color: textDim)))
              : ListView.separated(
                  padding: const EdgeInsets.all(12),
                  itemCount: items.length,
                  separatorBuilder: (_, _) => const SizedBox(height: 8),
                  itemBuilder: (_, i) {
                    final (title, sub) = widget.line(items[i]);
                    return Card(
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                      child: ListTile(
                        title: Text(title),
                        subtitle: Text(sub, style: const TextStyle(color: textDim, fontSize: 12.5)),
                        trailing: IconButton(
                          tooltip: 'Löschen',
                          icon: const Icon(Icons.delete_outline),
                          onPressed: () async {
                            await Api.del('${widget.path}/${items[i]['id']}');
                            _load();
                          },
                        ),
                      ),
                    );
                  },
                ),
    );
  }
}

class _ScanPage extends StatefulWidget {
  const _ScanPage();

  @override
  State<_ScanPage> createState() => _ScanPageState();
}

class _ScanPageState extends State<_ScanPage> {
  bool _found = false;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('QR-Code vom Mac scannen')),
      body: MobileScanner(
        onDetect: (capture) {
          final raw = capture.barcodes.firstOrNull?.rawValue;
          if (_found || raw == null) return;
          _found = true;
          Navigator.pop(context, raw);
        },
      ),
    );
  }
}
