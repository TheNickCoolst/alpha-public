import 'dart:convert';

import 'package:alpha/chats_page.dart';
import 'package:alpha/core.dart';
import 'package:alpha/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  test('Cfg.applyQr parses valid payload and rejects invalid ones', () async {
    SharedPreferences.setMockInitialValues({});
    await Cfg.load();
    expect(Cfg.paired, false);

    expect(await Cfg.applyQr('not-json'), false);
    expect(await Cfg.applyQr(jsonEncode({'v': 1, 'token': ''})), false);

    final ok = await Cfg.applyQr(jsonEncode({
      'v': 1,
      'url': 'https://alpha.example.com/',
      'lan': 'http://192.168.1.10:8787/',
      'token': 'secret-token-123',
    }));
    expect(ok, true);
    expect(Cfg.paired, true);
    expect(Cfg.url, 'https://alpha.example.com');
    expect(Cfg.lan, 'http://192.168.1.10:8787');
    expect(Cfg.token, 'secret-token-123');
    expect(Api.ttsStreamUrl('abc').contains('stream/abc'), true);
  });

  testWidgets('ChatsPage shows onboarding when not paired', (tester) async {
    SharedPreferences.setMockInitialValues({});
    await Cfg.load();

    await tester.pumpWidget(MaterialApp(theme: alphaTheme, home: const ChatsPage()));
    expect(find.text('Hi, ich bin Alpha.'), findsOneWidget);
    expect(find.text('Jetzt koppeln'), findsOneWidget);
  });
}
