import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:webview_flutter/webview_flutter.dart';

import 'connect_screen.dart';
import 'main.dart' show pageBackground, pageFrame;
import 'servers.dart';

/// Swarm IDE's own phone page, /mobile/, from the computer this phone is paired with.
/// Being that server's page, it signs in with that server's accounts and session cookie,
/// and the server's host and origin checks apply to it unchanged.
class DispatchScreen extends StatefulWidget {
  const DispatchScreen({super.key, required this.store, required this.server});

  final ServerStore store;
  final Uri server;

  @override
  State<DispatchScreen> createState() => DispatchScreenState();
}

class DispatchScreenState extends State<DispatchScreen> {
  late final WebViewController controller;
  String? _error; // why the page didn't load, while it hasn't
  int _progress = 0;

  Uri get page => widget.server.replace(path: '/mobile/');

  bool _onServer(Uri? uri) =>
      uri != null &&
      uri.scheme == widget.server.scheme &&
      uri.host == widget.server.host &&
      uri.port == widget.server.port;

  @override
  void initState() {
    super.initState();
    controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(pageBackground)
      ..setNavigationDelegate(
        NavigationDelegate(
          onProgress: (p) => mounted ? setState(() => _progress = p) : null,
          onPageStarted: (_) => mounted ? setState(() => _error = null) : null,
          onWebResourceError: (e) {
            if ((e.isForMainFrame ?? true) && mounted) {
              setState(() => _error = e.description);
            }
          },
          // The app is for this server only; anything else stays out of it.
          onNavigationRequest: (request) => _onServer(Uri.tryParse(request.url))
              ? NavigationDecision.navigate
              : NavigationDecision.prevent,
        ),
      )
      ..loadRequest(page);
  }

  void _retry() {
    setState(() => _error = null);
    controller.loadRequest(page);
  }

  Future<void> _switchComputer() async {
    await widget.store.leave();
    if (!mounted) return;
    Navigator.of(context).pushReplacement(
      MaterialPageRoute<void>(
        builder: (_) => ConnectScreen(store: widget.store),
      ),
    );
  }

  Future<void> _back() async {
    if (await controller.canGoBack()) {
      await controller.goBack();
    } else {
      await SystemNavigator.pop();
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) => didPop ? null : _back(),
      child: Scaffold(
        backgroundColor: pageFrame,
        appBar: AppBar(
          backgroundColor: pageFrame,
          toolbarHeight: 48,
          titleSpacing: 16,
          title: Text(
            widget.server.authority,
            style: theme.textTheme.titleSmall,
          ),
          actions: [
            IconButton(
              tooltip: 'Reload',
              icon: const Icon(Icons.refresh),
              onPressed: () => controller.reload(),
            ),
            IconButton(
              tooltip: 'Switch computer',
              icon: const Icon(Icons.swap_horiz),
              onPressed: _switchComputer,
            ),
          ],
        ),
        // Android 15 and later draw an app under the system's own buttons. The page has its tabs
        // there, so it has to end above them.
        body: SafeArea(
          top: false,
          child: Stack(
            children: [
              WebViewWidget(controller: controller),
              if (_progress < 100 && _error == null)
                LinearProgressIndicator(value: _progress / 100),
              if (_error != null)
                Positioned.fill(
                  child: ColoredBox(
                    color: pageBackground,
                    child: ListView(
                      padding: const EdgeInsets.all(24),
                      children: [
                        Icon(
                          Icons.wifi_off,
                          size: 40,
                          color: theme.colorScheme.error,
                        ),
                        const SizedBox(height: 12),
                        Text(
                          "Can't reach your computer",
                          style: theme.textTheme.titleLarge,
                        ),
                        const SizedBox(height: 8),
                        Text(
                          '${widget.server.authority}: $_error',
                          style: theme.textTheme.bodyMedium,
                        ),
                        const SizedBox(height: 12),
                        Text(
                          'Swarm IDE has to be open on your computer, with phone access on, and this phone on '
                          'the same Wi-Fi. A computer that is asleep cannot answer.',
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                        const SizedBox(height: 20),
                        FilledButton(
                          onPressed: _retry,
                          child: const Text('Try again'),
                        ),
                        const SizedBox(height: 8),
                        OutlinedButton(
                          onPressed: _switchComputer,
                          child: const Text('Switch computer'),
                        ),
                      ],
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
