// Swarm Dispatch: the phone app for Swarm IDE. It finds Swarm IDE on your computer (by
// QR code or address), then shows that server's own phone page, /mobile/, so the app
// always matches the version of Swarm IDE it talks to. Sign-in, chat, multi-agent runs
// and the task list all live on that page; the app adds pairing, a home-screen icon,
// error handling and switching between computers.

import 'package:flutter/material.dart';

import 'connect_screen.dart';
import 'dispatch_screen.dart';
import 'servers.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(SwarmDispatchApp(store: await ServerStore.open()));
}

const accent = Color(0xFF8CCF2E);
// The phone page's own colors: its background, and that of its header and tabs.
const pageBackground = Color(0xFF111110);
const pageFrame = Color(0xFF1A1A19);

ThemeData swarmTheme() {
  final scheme =
      ColorScheme.fromSeed(
        seedColor: accent,
        brightness: Brightness.dark,
      ).copyWith(
        primary: accent,
        onPrimary: const Color(0xFF0B0D06),
        surface: pageBackground,
      );
  return ThemeData(
    colorScheme: scheme,
    scaffoldBackgroundColor: pageBackground,
    appBarTheme: const AppBarTheme(
      backgroundColor: pageBackground,
      surfaceTintColor: Colors.transparent,
    ),
    inputDecorationTheme: const InputDecorationTheme(
      border: OutlineInputBorder(),
    ),
  );
}

class SwarmDispatchApp extends StatelessWidget {
  const SwarmDispatchApp({super.key, required this.store});

  final ServerStore store;

  @override
  Widget build(BuildContext context) {
    final last = store.last;
    return MaterialApp(
      title: 'Swarm Dispatch',
      debugShowCheckedModeBanner: false,
      theme: swarmTheme(),
      home: last == null
          ? ConnectScreen(store: store)
          : DispatchScreen(store: store, server: last),
    );
  }
}
