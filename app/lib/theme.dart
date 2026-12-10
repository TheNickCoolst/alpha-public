import 'dart:math' as math;

import 'package:flutter/material.dart';

const bg = Color(0xFF0B0D12);
const surface = Color(0xFF151924);
const surfaceHigh = Color(0xFF1E2433);
const violet = Color(0xFF8B5CF6);
const cyan = Color(0xFF22D3EE);
const textDim = Color(0xFF8A93A6);
const danger = Color(0xFFF87171);
const ok = Color(0xFF34D399);
const alphaGradient = LinearGradient(colors: [violet, cyan], begin: Alignment.topLeft, end: Alignment.bottomRight);

final alphaTheme = ThemeData(
  useMaterial3: true,
  brightness: Brightness.dark,
  scaffoldBackgroundColor: bg,
  colorScheme: ColorScheme.fromSeed(seedColor: violet, brightness: Brightness.dark).copyWith(
    surface: bg, primary: violet, secondary: cyan, error: danger,
  ),
  appBarTheme: const AppBarTheme(backgroundColor: bg, surfaceTintColor: Colors.transparent, elevation: 0),
  cardTheme: const CardThemeData(color: surface, elevation: 0, margin: EdgeInsets.zero),
  dividerTheme: const DividerThemeData(color: surfaceHigh, space: 1),
  inputDecorationTheme: InputDecorationTheme(
    filled: true, fillColor: surface,
    border: OutlineInputBorder(borderRadius: BorderRadius.circular(14), borderSide: BorderSide.none),
    contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
  ),
  snackBarTheme: const SnackBarThemeData(behavior: SnackBarBehavior.floating, backgroundColor: surfaceHigh, contentTextStyle: TextStyle(color: Colors.white)),
);

void toast(BuildContext context, String text) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(text)));
}

/// Alpha's face: a breathing gradient orb. [level] 0..1 makes it swell (speaking, listening).
class AlphaOrb extends StatefulWidget {
  const AlphaOrb({super.key, this.size = 44, this.active = false, this.level = 0});
  final double size;
  final bool active;
  final double level;

  @override
  State<AlphaOrb> createState() => _AlphaOrbState();
}

class _AlphaOrbState extends State<AlphaOrb> with SingleTickerProviderStateMixin {
  late final AnimationController _c = AnimationController(vsync: this, duration: const Duration(milliseconds: 2400));

  @override
  void initState() {
    super.initState();
    if (widget.active) _c.repeat();
  }

  @override
  void didUpdateWidget(AlphaOrb old) {
    super.didUpdateWidget(old);
    if (widget.active && !_c.isAnimating) _c.repeat();
    if (!widget.active && _c.isAnimating) _c.stop();
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = widget.size;
    return AnimatedBuilder(
      animation: _c,
      builder: (_, _) {
        final breathe = widget.active ? 0.5 + 0.5 * math.sin(_c.value * 2 * math.pi) : 0.0;
        final scale = 1 + 0.05 * breathe + 0.18 * widget.level;
        return SizedBox(
          width: s * 1.4,
          height: s * 1.4,
          child: Center(
            child: Transform.scale(
              scale: scale,
              child: Container(
                width: s,
                height: s,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  gradient: SweepGradient(colors: const [violet, cyan, violet], transform: GradientRotation(_c.value * 2 * math.pi)),
                  boxShadow: [BoxShadow(color: violet.withValues(alpha: 0.25 + 0.35 * breathe), blurRadius: s * 0.5, spreadRadius: s * 0.04)],
                ),
                child: Center(
                  child: Container(
                    width: s * 0.58,
                    height: s * 0.58,
                    decoration: const BoxDecoration(shape: BoxShape.circle, color: bg),
                    child: Center(
                      child: Container(
                        width: s * 0.2,
                        height: s * 0.2,
                        decoration: const BoxDecoration(shape: BoxShape.circle, color: Color(0xFFE8EAF0)),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}
