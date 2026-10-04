import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:swarm_dispatch/servers.dart';

void main() {
  group('parseServer', () {
    test('reads what people type and what the QR code holds', () {
      expect(
        parseServer('192.168.1.20'),
        Uri.parse('http://192.168.1.20:3000'),
      );
      expect(
        parseServer(' 192.168.1.20:4000 '),
        Uri.parse('http://192.168.1.20:4000'),
      );
      expect(
        parseServer('http://192.168.1.20:3000/mobile/'),
        Uri.parse('http://192.168.1.20:3000'),
      );
      expect(
        parseServer('my-mac.local:3000'),
        Uri.parse('http://my-mac.local:3000'),
      );
      expect(
        parseServer('https://swarm.example.com'),
        Uri.parse('https://swarm.example.com:443'),
      );
    });

    test('keeps the port, so the address shows as people typed it', () {
      expect(parseServer('192.168.1.20')!.authority, '192.168.1.20:3000');
    });

    test('refuses what is not an address', () {
      for (final text in [
        '',
        '   ',
        'hello world',
        'ftp://192.168.1.20',
        'http://',
        'mailto:me@example.com',
      ]) {
        expect(parseServer(text), isNull, reason: text);
      }
    });
  });

  group('ServerStore', () {
    setUp(() => SharedPreferences.setMockInitialValues({}));

    test(
      'remembers servers newest first, five at most, and the last one used',
      () async {
        final store = await ServerStore.open();
        for (var i = 1; i <= 7; i++) {
          await store.remember(parseServer('10.0.0.$i')!);
        }
        expect(store.recent.map((u) => u.host), [
          '10.0.0.7',
          '10.0.0.6',
          '10.0.0.5',
          '10.0.0.4',
          '10.0.0.3',
        ]);
        expect(store.last, parseServer('10.0.0.7'));

        await store.remember(
          parseServer('10.0.0.5')!,
        ); // used again: back to the top, once
        expect(store.recent.map((u) => u.host).take(2), [
          '10.0.0.5',
          '10.0.0.7',
        ]);
        expect(store.recent.length, 5);
      },
    );

    test('leaving keeps the list; forgetting removes the server', () async {
      final store = await ServerStore.open();
      final a = parseServer('10.0.0.1')!, b = parseServer('10.0.0.2')!;
      await store.remember(a);
      await store.remember(b);
      await store.leave();
      expect(store.last, isNull);
      expect(store.recent, [b, a]);

      await store.remember(b);
      await store.forget(b);
      expect(store.last, isNull);
      expect(store.recent, [a]);
    });
  });
}
