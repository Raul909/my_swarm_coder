import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:swarm_dispatch/connect_screen.dart';
import 'package:swarm_dispatch/main.dart';
import 'package:swarm_dispatch/servers.dart';

Future<ServerStore> storeWith(Map<String, Object> values) async {
  SharedPreferences.setMockInitialValues(values);
  return ServerStore.open();
}

void main() {
  testWidgets('a first launch opens on the connect screen', (tester) async {
    await tester.pumpWidget(SwarmDispatchApp(store: await storeWith({})));
    expect(find.byType(ConnectScreen), findsOneWidget);
    expect(find.text('Scan the QR code'), findsOneWidget);
    expect(find.text('Recent'), findsNothing);
  });

  testWidgets('says so when the text is not an address', (tester) async {
    await tester.pumpWidget(SwarmDispatchApp(store: await storeWith({})));
    await tester.enterText(find.byType(TextField), 'not an address');
    await tester.tap(find.text('Connect'));
    await tester.pump();
    expect(find.textContaining("That isn't an address"), findsOneWidget);
  });

  testWidgets('lists computers used before, and forgets one on request', (
    tester,
  ) async {
    final store = await storeWith({});
    await store.remember(parseServer('10.0.0.1:3000')!);
    await store.remember(parseServer('10.0.0.2:3000')!);
    await store.leave();
    await tester.pumpWidget(SwarmDispatchApp(store: store));
    expect(find.text('Recent'), findsOneWidget);
    expect(find.text('10.0.0.2:3000'), findsOneWidget);
    expect(find.text('10.0.0.1:3000'), findsOneWidget);

    await tester.tap(find.byTooltip('Forget').first);
    await tester.pumpAndSettle();
    expect(find.text('10.0.0.2:3000'), findsNothing);
    expect(find.text('10.0.0.1:3000'), findsOneWidget);
  });
}
