import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:swarm_dispatch/dispatch_screen.dart';
import 'package:swarm_dispatch/main.dart';
import 'package:swarm_dispatch/servers.dart';
import 'package:webview_flutter_platform_interface/webview_flutter_platform_interface.dart';

/// A web view that shows nothing: these tests are about the screen around it.
class _Platform extends WebViewPlatform {
  @override
  PlatformWebViewController createPlatformWebViewController(
    PlatformWebViewControllerCreationParams params,
  ) => _Controller(params);

  @override
  PlatformNavigationDelegate createPlatformNavigationDelegate(
    PlatformNavigationDelegateCreationParams params,
  ) => _Delegate(params);

  @override
  PlatformWebViewWidget createPlatformWebViewWidget(
    PlatformWebViewWidgetCreationParams params,
  ) => _Widget(params);
}

class _Controller extends PlatformWebViewController {
  _Controller(super.params) : super.implementation();

  static final loaded = <Uri>[];

  @override
  Future<void> setJavaScriptMode(JavaScriptMode javaScriptMode) async {}
  @override
  Future<void> setBackgroundColor(Color color) async {}
  @override
  Future<void> setPlatformNavigationDelegate(
    PlatformNavigationDelegate handler,
  ) async {}
  @override
  Future<void> loadRequest(LoadRequestParams params) async =>
      loaded.add(params.uri);
}

class _Delegate extends PlatformNavigationDelegate {
  _Delegate(super.params) : super.implementation();

  static late WebResourceErrorCallback failed;

  @override
  Future<void> setOnProgress(ProgressCallback onProgress) async {}
  @override
  Future<void> setOnPageStarted(PageEventCallback onPageStarted) async {}
  @override
  Future<void> setOnWebResourceError(
    WebResourceErrorCallback onWebResourceError,
  ) async => failed = onWebResourceError;
  @override
  Future<void> setOnNavigationRequest(
    NavigationRequestCallback onNavigationRequest,
  ) async {}
}

class _Widget extends PlatformWebViewWidget {
  _Widget(super.params) : super.implementation();

  @override
  Widget build(BuildContext context) =>
      const SizedBox.expand(key: Key('the page'));
}

void main() {
  Future<void> open(WidgetTester tester) async {
    WebViewPlatform.instance = _Platform();
    SharedPreferences.setMockInitialValues({});
    final store = await ServerStore.open();
    await store.remember(parseServer('10.0.0.1:3000')!);
    await tester.pumpWidget(SwarmDispatchApp(store: store));
  }

  testWidgets('the page ends above the buttons that Android draws', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(400, 800);
    tester.view.padding = const FakeViewPadding(top: 24, bottom: 48);
    addTearDown(tester.view.reset);

    await open(tester);
    expect(find.byType(DispatchScreen), findsOneWidget);
    expect(
      tester.getRect(find.byKey(const Key('the page'))),
      const Rect.fromLTRB(0, 24 + 48, 400, 800 - 48),
      reason: 'between the app bar and the system buttons',
    );
  });

  testWidgets('says that the computer does not answer, and tries again', (
    tester,
  ) async {
    await open(tester);
    _Controller.loaded.clear();
    _Delegate.failed(
      const WebResourceError(errorCode: -6, description: 'refused'),
    );
    await tester.pump();
    expect(find.text("Can't reach your computer"), findsOneWidget);
    expect(find.text('10.0.0.1:3000: refused'), findsOneWidget);

    await tester.tap(find.text('Try again'));
    await tester.pump();
    expect(_Controller.loaded, [Uri.parse('http://10.0.0.1:3000/mobile/')]);
    expect(find.text("Can't reach your computer"), findsNothing);
  });
}
