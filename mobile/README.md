# Swarm Dispatch: the phone app

Send coding tasks from your phone to Swarm IDE on your computer. The app pairs with your
computer (QR code or address), then shows that computer's own phone page, `/mobile/`, so
it always matches the version of Swarm IDE it talks to. The page has the conversations of
the computer: ask Auto, Multi-agent or any coding agent that is set up there, in any
project folder that was opened there, and go on with it on either side. The work runs on
the computer, so it does not stop when the phone locks or loses its connection. The app
adds pairing, a home-screen icon, error handling and switching between computers.

```mermaid
flowchart LR
  subgraph Phone
    A[Swarm Dispatch] -->|pair: QR code or address| W[WebView of /mobile/]
  end
  subgraph Computer
    S[Swarm IDE server<br/>phone access on] --> G[Gateway: providers, keys,<br/>failover, usage]
  end
  W -->|HTTP on your Wi-Fi<br/>sign-in required| S
```

## Install

- **Android (64-bit, Android 7 or later):** download `Swarm-Dispatch-<version>-Android.apk`
  from the [latest release](https://github.com/Raul909/my_swarm_coder/releases/latest),
  open it, and allow installing from that source when Android asks. Later versions
  install over it.
- **iPhone:** iOS installs apps only from the App Store, TestFlight, or Xcode, all of which
  need Apple signing. Until there is a signed build, open the address Swarm IDE shows in
  Safari, then **Share → Add to Home Screen**: the same page, with an icon. With Xcode on
  a Mac you can also run this app on your own iPhone (`flutter run --release`, signed with
  your Apple ID).

## Connect

1. On your computer, in Swarm IDE: **Settings → Phone**, then turn on **Let phones on this
   network connect**. It shows a QR code and an address such as
   `http://192.168.1.20:51234/mobile/`. (From a checkout, `npm run dev:lan` starts a server
   that phones can reach, on port 3000.)
2. In the app, **Scan the QR code**, or type the address.
3. Sign in with your Swarm IDE account. Phones always have to sign in; accounts are made
   on the computer.

The phone and the computer must be on the same network, Swarm IDE must be open, and the
computer awake. If the app cannot reach it, a firewall is the usual cause: **Settings →
Phone** on the computer shows whether a phone has got through, and where to allow it.

## Develop

```bash
cd mobile
flutter pub get
flutter analyze && flutter test            # unit and widget tests, no device needed
flutter run                                # on a connected phone or emulator
```

The end-to-end test needs a device and a server that asks it to sign in:

```bash
flutter test integration_test --dart-define=SERVER=http://<computer-ip>:3000 \
  --dart-define=USER=<account> --dart-define=PASSWORD=<password>
```

CI runs it on an Android emulator against a server with throwaway data
(`tool/e2e_android.sh`), then checks that the release APK installs and starts. It also
compiles the iOS app for the simulator.

## Release signing (Android)

A release APK is signed with the project's own key, so each version installs over the one
before. The key never goes in git. Locally, `android/key.properties` (or a file named by
`SWARM_ANDROID_KEY_PROPERTIES`) holds `storeFile`, `storePassword`, `keyAlias` and
`keyPassword`; without one, release builds use the debug key. CI reads the same values from
the repository secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`, and refuses to publish a release without
them. Keep a backup of the keystore: an app signed with a lost key cannot be updated, only
uninstalled and installed again.

Every release APK carries the same certificate, and CI fails a release signed with any
other key. Its SHA-256 digest, pinned in the workflow:

```
6692a16fdc64a67e58f54cc1b9d641cd6530ff0343d6125817dd38bba714eed3
```

To check a download yourself: `apksigner verify --print-certs Swarm-Dispatch-<version>-Android.apk`.

The app's version follows the project's (`npm version` updates `pubspec.yaml`); the build
number is `major×10000 + minor×100 + patch`.

## Icons

`tool/render_icon.py` draws the icon sources from the desktop app's icon, and
`dart run flutter_launcher_icons` makes the Android and iOS icons from them.
