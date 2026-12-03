# Android native signer verification (Windows PowerShell guide)

Checkpoint 4 readiness: build the real Android app on your Windows machine and exercise the
Keystore-backed `RideazeLinkSigner` on a physical phone with the debug-only diagnostics screen.

> **Status of this guide.** Everything below comes from the repository's actual configuration, but
> **no Android build, install or hardware run has been performed** (the cloud session where this was
> written has no Android SDK). Every "expect" line is a prediction until you run it. Checkpoint 4
> is **not** passed until you complete section 8 on a real device and record the results.

The diagnostics use **disposable test identities only**. They never join a ride, request a ride
credential, use a real ride identity, touch the outbox, or enable authenticated connectivity.

## 1. What the repository requires

| Item | Value (source) |
|---|---|
| React Native | 0.87.0, Hermes on, New Architecture on (`mobile/package.json`, `android/gradle.properties`) |
| Node.js | `>= 22.11.0` (`engines` in `mobile/package.json`) |
| Gradle wrapper | **9.4.1** (`android/gradle/wrapper/gradle-wrapper.properties`) |
| Android Gradle Plugin | 9.2.1 (from `@react-native/gradle-plugin`, `libs.versions.toml`) |
| Kotlin | 2.2.0 (`android/build.gradle`) |
| compileSdk / targetSdk / minSdk | 37 / 36 / 24 (`android/build.gradle`) |
| Build-tools | 37.0.0 |
| NDK | 27.1.12297006 |
| Application id | `com.rideaze.mobile` |
| JDK | The repo pins no toolchain. Gradle 9 and AGP 9 need **JDK 17 or newer**; use the JDK bundled with a current Android Studio, or Temurin 17/21. (Unverified on Windows; the cloud session used JDK 21 only for JVM-side checks.) |
| Phone | Android 7.0 (API 24) or newer, with Google Play services only if you also test Nearby features (not needed here) |

Install: Android Studio (current stable), then in **SDK Manager** install *Android SDK Platform 37*,
*Android SDK Build-Tools 37.0.0*, *NDK (Side by side) 27.1.12297006*, *Android SDK Command-line Tools*
and *Platform-Tools* (provides `adb`). Accept licences: `& "$env:LOCALAPPDATA\Android\Sdk\cmdline-tools\latest\bin\sdkmanager.bat" --licenses`.

## 2. Get the right code

```powershell
git clone https://github.com/vitheshakula/Ridezz.git C:\src\Ridezz   # short path: avoids Windows path-length errors
cd C:\src\Ridezz
git switch master
git pull --ff-only
git log -1 --format=%H    # note this commit hash in your results
```

Use `master` once the harness PR is merged. Before that, use the harness branch
(`git switch claude/task-2-5-6b-android-verification-harness`) and say so in your results.
Do not commit local files. `mobile/.env` is optional for this test and must never hold production credentials.

## 3. One-time machine setup

```powershell
cd C:\src\Ridezz\mobile
node -v                     # expect v22.11 or newer
java -version               # expect 17 or newer
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"   # also set permanently in System settings
npm ci                      # runs patch-package via postinstall
Copy-Item android\local.properties.example android\local.properties
notepad android\local.properties
```

Set the SDK path with **forward slashes** (or doubled backslashes):

```properties
sdk.dir=C:/Users/YOUR_NAME/AppData/Local/Android/Sdk
```

The example file in the repo uses single backslashes. `local.properties` is a Java properties
file, where a single backslash is an escape character, so that form can silently corrupt the path.
The file is git-ignored (`mobile/.gitignore`); do not commit it.

## 4. Phone setup

1. Settings > About phone > tap **Build number** seven times.
2. Settings > Developer options > enable **USB debugging**.
3. Connect by USB, choose *File transfer*, accept the RSA fingerprint prompt on the phone.

```powershell
adb devices          # expect your serial followed by "device" (not "unauthorized" or "offline")
adb shell getprop ro.build.version.release
adb shell getprop ro.product.model     # note model + Android version in your results
```

## 5. Build the debug app

```powershell
cd C:\src\Ridezz\mobile\android
.\gradlew.bat --version                    # first run downloads Gradle 9.4.1
.\gradlew.bat :app:assembleDebug 2>&1 | Tee-Object ..\gradle-debug.log
```

Expect `BUILD SUCCESSFUL` and `android\app\build\outputs\apk\debug\app-debug.apk`. A first build is
slow (all four ABIs; `-PreactNativeArchitectures=arm64-v8a` builds only the phone's usual ABI).

Optional native JVM unit tests (run on your PC's JVM; **they are not hardware evidence**):

```powershell
.\gradlew.bat :app:testDebugUnitTest --tests "com.rideaze.mobile.linkauth.*"
```

Install and start Metro (a debug build loads its JavaScript from Metro, so it must keep running):

```powershell
cd C:\src\Ridezz\mobile
adb install -r android\app\build\outputs\apk\debug\app-debug.apk
adb reverse tcp:8081 tcp:8081
npm start            # leave this window open
```

Launch the app on the phone (or `adb shell monkey -p com.rideaze.mobile -c android.intent.category.LAUNCHER 1`).
Alternative that builds, installs and launches in one step: `npm run android`.

## 6. Open the diagnostics

```powershell
adb shell input keyevent 82     # opens the React Native dev menu (or shake the phone)
```

Choose **Rideaze: native signer diagnostics**. The screen shows a PASS / FAIL / NOT RUN card per
diagnostic. Nothing runs until you press a button, and nothing is deleted automatically.

## 7. Confirm the harness is absent from release builds

The harness is loaded only inside an `__DEV__` branch of `mobile/index.js`, which Metro folds to
`false` for release bundles. In the cloud session this was checked with a real Metro bundle: the
`--dev false` bundle contained **0** occurrences of the harness marker and the `--dev true`
bundle contained it. Repeat on your machine:

```powershell
cd C:\src\Ridezz\mobile
$m = 'rideaze-native-signer-harness-marker-v1'
npx react-native bundle --platform android --dev false --minify false --entry-file index.js --bundle-output $env:TEMP\rel.bundle --assets-dest $env:TEMP\rel-assets
npx react-native bundle --platform android --dev true  --minify false --entry-file index.js --bundle-output $env:TEMP\dbg.bundle --assets-dest $env:TEMP\dbg-assets
Select-String -Path $env:TEMP\rel.bundle -SimpleMatch $m -Quiet   # expect False
Select-String -Path $env:TEMP\dbg.bundle -SimpleMatch $m -Quiet   # expect True
```

Optionally build `:app:assembleRelease`, install it, and confirm the dev menu is not available and
no diagnostics can be opened. (The release variant is signed with the debug keystore per
`app/build.gradle`; it is for this check only.) Not verified: the Gradle release task itself.

## 8. Device test order

Run in this exact order. Record PASS / FAIL for each, the phone model, Android version and the
**native security level** the screen reports (`strongbox`, `tee` or `software`).

1. **A. Discover bridge**: all five methods present.
2. **B. Create test identity**: first `ensureIdentity` creates, the second reuses; security level reported.
3. **C. Sign + verify**: PROOF and CONFIRM signatures verify in TypeScript; tampered inputs are rejected.
4. **D. Restart persistence**:
   1. Note the shortened test identity on screen.
   2. `adb shell am force-stop com.rideaze.mobile`
   3. Relaunch the app, make sure Metro is still running, reopen the diagnostics.
   4. Press **D. Check after restart**. Expect the same shortened identity and a successful signature.
   A Metro reload (R, R) is **not** a restart test: the harness cannot tell it from a real restart,
   so always force-stop.
5. **E. Error mapping**: expect **PASS** when all eight mandatory cases match their expected codes.
   One extra `INFO` line says native-level `invalid_argument` was *not exercised* (it is unreachable
   through the adapter, which validates first); it is informational and does not affect PASS / FAIL.
   If the test identity from step 2 is missing, E shows NOT RUN, not PASS.
6. **G. Latency**: record p50 / p95 / max for the sequential and the queued (burst) runs. The
   authenticator's signer timeout is 5000 ms. One run on one phone is not representative of production.
7. **F. Release test identity** (last, manual): tap the red button twice. Expect PASS and
   "Test identity: none". Then run **B** again to confirm a new, different test identity can be made.

If any result is FAIL, stop, capture the sanitized output (below) and do not retry repeatedly.

## 9. Capture sanitized evidence

The screen also logs one plain-text block per diagnostic. Statuses, fixed check names, error
codes, numbers and shortened ids only (no keys, signatures, statements or full identifiers).

```powershell
adb logcat -c
# ... run a diagnostic ...
adb logcat -d -s ReactNativeJS:V | Select-String 'SignerHarness' -Context 0,12 | Out-File ..\harness-log.txt
adb logcat -d | Select-String 'RideazeLinkSigner|AndroidRuntime|FATAL EXCEPTION' | Out-File ..\native-log.txt
```

Also keep: `gradle-debug.log`, a screenshot of each diagnostic card, `git log -1` hash, phone model and
Android version. **Before sharing, remove** your Windows user name from paths and anything else
personal. Never share `local.properties`, `.env`, or keystores. The real app and other apps also
write to logcat, which is why the commands filter it.

## 10. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `SDK location not found` | `android\local.properties` missing or wrong; use forward slashes (section 3). |
| `JAVA_HOME` / "requires Java 17" | Install JDK 17+ and set `JAVA_HOME`; check `.\gradlew.bat --version`. |
| Licence not accepted / missing platform, build-tools or NDK | Install the exact versions in section 1 via SDK Manager; run `sdkmanager --licenses`. |
| Gradle wrapper download fails | Needs `services.gradle.org`; check proxy or firewall. Dependencies come from `dl.google.com` and Maven Central. |
| `Filename too long` / CMake path errors | Clone to a short path such as `C:\src`; enable Windows long paths. |
| Build runs out of memory | Raise `org.gradle.jvmargs` in `android\gradle.properties` locally (do not commit); close other apps. |
| `adb devices` shows `unauthorized` | Accept the RSA prompt; toggle USB debugging; `adb kill-server; adb start-server`. |
| `adb devices` is empty | Different USB cable or port; set *File transfer*; install the phone maker's USB driver. |
| Red screen "Unable to load script" | Metro not running or not reachable: start `npm start`, run `adb reverse tcp:8081 tcp:8081`. |
| Port 8081 busy | Stop the other Metro or run `npm start -- --port 8082` and reverse that port. |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | An APK signed with another key is installed: uninstall it first (this removes that app's data and Keystore keys, test phone only). |
| Dev menu item missing | You are not on a debug build, or the app has not finished loading; reload the JS bundle. |
| Discovery FAILs with missing methods | The installed APK is not from this commit. Rebuild and reinstall. |
| `identity_lost` / `keystore_unavailable` | A real device finding: capture the sanitized log; do not force-clear the Keystore. |
| `npm ci` fails in `patch-package` | Wrong Node version or a modified `node_modules`; re-run `npm ci` after `node -v` shows 22.11+. |

## 11. Known limits (read before interpreting results)

- A JS reload looks like a restart to the harness; only a force-stop proves persistence.
- Native-level `invalid_argument` cannot be reached through the TypeScript adapter, which validates first.
- The harness cannot prove hardware backing beyond what the native module reports as its security level.
- It does not test authenticated rides, Nearby transport, credentials, or the outbox.
- Release-bundle exclusion was verified with Metro in the cloud session, not through Gradle.
