import 'package:flutter/material.dart';

import 'dispatch_screen.dart';
import 'scan_screen.dart';
import 'servers.dart';

/// Finds Swarm IDE on your computer: scan the QR code it shows, type its address, or
/// pick a computer used before. Checks the server answers before leaving this screen.
class ConnectScreen extends StatefulWidget {
  const ConnectScreen({super.key, required this.store});

  final ServerStore store;

  @override
  State<ConnectScreen> createState() => _ConnectScreenState();
}

class _ConnectScreenState extends State<ConnectScreen> {
  final _address = TextEditingController();
  String? _error;
  Uri? _busy;

  @override
  void dispose() {
    _address.dispose();
    super.dispose();
  }

  Future<void> _connect(Uri? server) async {
    if (server == null) {
      setState(
        () =>
            _error = "That isn't an address. It looks like 192.168.1.20:3000.",
      );
      return;
    }
    setState(() {
      _busy = server;
      _error = null;
    });
    final problem = await checkServer(server);
    if (!mounted) return;
    if (problem != null) {
      setState(() {
        _busy = null;
        _error =
            "Couldn't reach ${server.authority}: $problem\n\n"
            'Check that Swarm IDE is open on your computer with phone access on '
            '(Account → Connect a phone…), and that this phone is on the same Wi-Fi.';
      });
      return;
    }
    await widget.store.remember(server);
    if (!mounted) return;
    Navigator.of(context).pushReplacement(
      MaterialPageRoute<void>(
        builder: (_) => DispatchScreen(store: widget.store, server: server),
      ),
    );
  }

  Future<void> _scan() async {
    final value = await Navigator.of(
      context,
    ).push<String>(MaterialPageRoute(builder: (_) => const ScanScreen()));
    if (value == null || !mounted) return;
    final server = parseServer(value);
    if (server == null) {
      setState(() => _error = "That QR code doesn't hold a Swarm IDE address.");
      return;
    }
    _address.text = server.authority;
    await _connect(server);
  }

  Future<void> _forget(Uri server) async {
    await widget.store.forget(server);
    setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodyMedium?.copyWith(
      color: theme.colorScheme.onSurfaceVariant,
    );
    final recent = widget.store.recent;
    final busy = _busy != null;
    return Scaffold(
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(24, 32, 24, 24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Icon(Icons.bolt, size: 44, color: theme.colorScheme.primary),
              const SizedBox(height: 12),
              Text('Swarm Dispatch', style: theme.textTheme.headlineMedium),
              const SizedBox(height: 6),
              Text(
                'Send coding tasks to Swarm IDE on your computer.',
                style: muted,
              ),
              const SizedBox(height: 24),
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text(
                    'On your computer, open Swarm IDE → Account → Connect a phone…, and turn on '
                    '“Let phones on this network connect”. It shows a QR code and an address.',
                    style: theme.textTheme.bodyMedium,
                  ),
                ),
              ),
              const SizedBox(height: 20),
              FilledButton.icon(
                onPressed: busy ? null : _scan,
                icon: const Icon(Icons.qr_code_scanner),
                label: const Text('Scan the QR code'),
              ),
              const SizedBox(height: 20),
              TextField(
                controller: _address,
                enabled: !busy,
                keyboardType: TextInputType.url,
                autocorrect: false,
                textInputAction: TextInputAction.go,
                decoration: const InputDecoration(
                  labelText: 'Or type the address',
                  hintText: '192.168.1.20:3000',
                ),
                onSubmitted: (value) => _connect(parseServer(value)),
              ),
              const SizedBox(height: 12),
              FilledButton.tonal(
                onPressed: busy
                    ? null
                    : () => _connect(parseServer(_address.text)),
                child: const Text('Connect'),
              ),
              if (busy) ...[
                const SizedBox(height: 16),
                const LinearProgressIndicator(),
                const SizedBox(height: 8),
                Text('Reaching ${_busy!.authority}…', style: muted),
              ],
              if (_error != null) ...[
                const SizedBox(height: 16),
                Text(
                  _error!,
                  style: theme.textTheme.bodyMedium?.copyWith(
                    color: theme.colorScheme.error,
                  ),
                ),
              ],
              if (recent.isNotEmpty) ...[
                const SizedBox(height: 28),
                Text('Recent', style: theme.textTheme.titleSmall),
                for (final server in recent)
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: const Icon(Icons.computer),
                    title: Text(server.authority),
                    enabled: !busy,
                    onTap: () => _connect(server),
                    trailing: IconButton(
                      tooltip: 'Forget',
                      icon: const Icon(Icons.close),
                      onPressed: busy ? null : () => _forget(server),
                    ),
                  ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
