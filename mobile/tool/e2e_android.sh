#!/usr/bin/env bash
# Runs on a booted Android emulator (CI: .github/workflows/release.yml), from mobile/.
#  1. the end-to-end test: pair, sign in, dispatch (integration_test/app_test.dart)
#  2. the release APK itself: installs, starts, and is still running ten seconds later
#     (release builds are shrunk by R8, which the test's debug build is not)
# Needs SERVER, USER, PASSWORD and APK in the environment.
set -euo pipefail

flutter test integration_test/app_test.dart --dart-define="SERVER=$SERVER" \
  --dart-define="USER=$USER" --dart-define="PASSWORD=$PASSWORD"

package=in.launchpixel.swarm_dispatch
adb uninstall "$package" > /dev/null 2>&1 || true
adb install -r "$APK"
adb logcat -c
adb shell monkey -p "$package" -c android.intent.category.LAUNCHER 1 > /dev/null
sleep 10
if ! adb shell pidof "$package" > /dev/null; then
  echo "The release APK is not running ten seconds after launch:"
  adb logcat -d -t 200 | grep -iE "fatal|exception|$package" | tail -40 || true
  exit 1
fi
if adb logcat -d | grep -q "FATAL EXCEPTION"; then
  echo "The release APK crashed:"
  adb logcat -d | grep -A 20 "FATAL EXCEPTION" | head -40
  exit 1
fi
echo "Release APK installed, started and still running."
