// End to end, on a phone or emulator, against a real Swarm IDE server:
//
//   flutter test integration_test --dart-define=SERVER=http://10.0.2.2:3999 \
//     --dart-define=USER=phone --dart-define=PASSWORD=phone-pass-12345
//
// It pairs by typing the address, signs in on the server's own phone page, waits for
// "Connected", then dispatches a task and checks the page settles. The server must ask
// this device to sign in (SWARM_REQUIRE_LOGIN=1 when the device reaches it as loopback,
// as an emulator does). CI runs it on an Android emulator: mobile/tool/e2e_android.sh.

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:swarm_dispatch/dispatch_screen.dart';
import 'package:swarm_dispatch/main.dart';
import 'package:swarm_dispatch/servers.dart';

const server = String.fromEnvironment('SERVER');
const user = String.fromEnvironment('USER');
const password = String.fromEnvironment('PASSWORD');

Future<void> until(
  WidgetTester tester,
  Future<bool> Function() ok, {
  required String what,
  Duration timeout = const Duration(seconds: 90),
}) async {
  final end = DateTime.now().add(timeout);
  while (DateTime.now().isBefore(end)) {
    if (await ok()) return;
    await Future<void>.delayed(const Duration(milliseconds: 500));
    await tester.pump();
  }
  fail('timed out after ${timeout.inSeconds}s waiting for $what');
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('pairs with a server, signs in and dispatches a task', (
    tester,
  ) async {
    expect(
      server,
      isNotEmpty,
      reason: 'pass --dart-define=SERVER=http://host:port',
    );
    final store = await ServerStore.open();
    await store.clear();
    await tester.pumpWidget(SwarmDispatchApp(store: store));

    await tester.enterText(find.byType(TextField), server);
    await tester.tap(find.text('Connect'));
    await until(
      tester,
      () async => find.byType(DispatchScreen).evaluate().isNotEmpty,
      what: 'the server to answer',
    );
    expect(
      store.last,
      parseServer(server),
      reason: 'a server that answered is remembered',
    );

    final web = tester
        .state<DispatchScreenState>(find.byType(DispatchScreen))
        .controller;
    // Results come back JSON-encoded on Android and as values on iOS: compare as text.
    Future<String> js(String expression) async =>
        (await web.runJavaScriptReturningResult(
          'String($expression)',
        )).toString().replaceAll('"', '');

    await until(
      tester,
      () async =>
          await js("!!document.querySelector('form input[name=u]')") == 'true',
      what: "the server's sign-in form",
    );
    await web.runJavaScript(
      "const f = document.querySelector('form'); "
      "f.u.value = '$user'; f.p.value = '$password'; f.requestSubmit();",
    );
    await until(
      tester,
      () async =>
          await js("document.getElementById('conn-label').textContent") ==
          'Connected',
      what: '"Connected" after signing in',
    );

    // An answer, or with no key on the server the message that says so; then the button is Send
    // again and no longer Stop.
    await web.runJavaScript(
      "const i = document.getElementById('m-input'); "
      "i.value = 'Reply with exactly one word: pong'; "
      "i.dispatchEvent(new Event('input')); "
      "document.getElementById('m-send').click();",
    );
    await until(
      tester,
      () async =>
          await js(
                "!!document.querySelector('.msg.assistant .body, .notice.crit')",
              ) ==
              'true' &&
          await js("!!document.querySelector('#m-send.stop')") == 'false',
      what: 'the dispatched task to settle',
    );
    expect(
      await js("document.querySelectorAll('.typing').length"),
      '0',
      reason: 'no reply left spinning',
    );
  });
}
