import 'dart:async';
import 'dart:io';

import 'package:shared_preferences/shared_preferences.dart';

/// The port Swarm IDE uses for phones when none is given (desktop app: Connect a phone).
const defaultPort = 3000;

/// Reads a server from what a person types or a QR code holds: "192.168.1.20",
/// "192.168.1.20:3000", "http://192.168.1.20:3000/mobile/", "my-mac.local:3000".
/// Returns the server's origin, or null when the text is not an address.
Uri? parseServer(String input) {
  var text = input.trim();
  if (text.isEmpty || text.contains(' ')) return null;
  if (!text.contains('://')) text = 'http://$text';
  final Uri uri;
  try {
    uri = Uri.parse(text);
  } on FormatException {
    return null;
  }
  if ((uri.scheme != 'http' && uri.scheme != 'https') ||
      uri.host.isEmpty ||
      uri.userInfo.isNotEmpty) {
    return null;
  }
  final port = uri.hasPort
      ? uri.port
      : (uri.scheme == 'https' ? 443 : defaultPort);
  return Uri(scheme: uri.scheme, host: uri.host, port: port);
}

/// Null when a Swarm IDE server answers at [server], otherwise why not. /api/ping is the
/// one endpoint that needs no sign-in.
Future<String?> checkServer(
  Uri server, {
  Duration timeout = const Duration(seconds: 5),
}) async {
  final client = HttpClient()..connectionTimeout = timeout;
  try {
    final request = await client
        .getUrl(server.replace(path: '/api/ping'))
        .timeout(timeout);
    final response = await request.close().timeout(timeout);
    await response.drain<void>();
    if (response.statusCode == 200) return null;
    if (response.statusCode == 403) {
      return 'it refused this address. Use the address Swarm IDE shows under Connect a phone.';
    }
    return 'it answered, but not as Swarm IDE does (HTTP ${response.statusCode}).';
  } on TimeoutException {
    return 'no answer within ${timeout.inSeconds} seconds.';
  } on SocketException catch (e) {
    return e.osError?.message ?? e.message;
  } on HandshakeException {
    return 'the secure connection failed.';
  } finally {
    client.close(force: true);
  }
}

/// The computers this phone has connected to, newest first, and the one to open on launch.
class ServerStore {
  ServerStore._(this._prefs);

  final SharedPreferences _prefs;
  static const _recentKey = 'servers.recent';
  static const _lastKey = 'servers.last';

  static Future<ServerStore> open() async =>
      ServerStore._(await SharedPreferences.getInstance());

  List<Uri> get recent => (_prefs.getStringList(_recentKey) ?? const [])
      .map(parseServer)
      .whereType<Uri>()
      .toList();

  Uri? get last {
    final value = _prefs.getString(_lastKey);
    return value == null ? null : parseServer(value);
  }

  Future<void> remember(Uri server) async {
    final key = server.toString();
    final list = [
      key,
      ...recent.map((u) => u.toString()).where((s) => s != key),
    ].take(5).toList();
    await _prefs.setStringList(_recentKey, list);
    await _prefs.setString(_lastKey, key);
  }

  Future<void> forget(Uri server) async {
    final key = server.toString();
    await _prefs.setStringList(
      _recentKey,
      recent.map((u) => u.toString()).where((s) => s != key).toList(),
    );
    if (_prefs.getString(_lastKey) == key) await _prefs.remove(_lastKey);
  }

  /// Back to the connect screen on the next launch, keeping the recent list.
  Future<void> leave() => _prefs.remove(_lastKey);

  Future<void> clear() async {
    await _prefs.remove(_recentKey);
    await _prefs.remove(_lastKey);
  }
}
