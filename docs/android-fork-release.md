# Cloud-Phone Android APK, unified release and F-Droid repository

The stable Cloud-Phone release includes the Android companion, custom scrcpy device server and desktop Go CLI. All assets are built from the same source commit in this repository. The upstream project and scrcpy attribution and licenses remain unchanged.

## Manual stable release

1. Update Android `versionName` and strictly increase `versionCode` in the application Gradle file.
2. On the feature branch, source changes automatically run release-variant Android and scrcpy compilation and tests plus all six Go CLI builds. They do not publish.
3. Merge the reviewed changes to main. Ordinary main pushes do not publish releases.
4. In Actions → **Cloud-Phone release** → **Run workflow**, choose main, enter the project version (e.g. `1.30.0`) and run. Alternatively, commit just `.release/request.json` to main (for example `{"version":"1.30.0"}`); that explicit one-file commit is itself a manual release request, and the exact commit is built. The version must match Android versionName. The workflow prepares and verifies all downloadable assets before publishing a single `v<version>` Release. A rerun of the exact same commit reuses existing verified assets, never overwrites them.
5. When enabled, F-Droid includes this version and up to four preceding stable APKs; all are distributed byte-for-byte with the original APK signer. After both Release and Pages deployment are verified, the workflow retains the five newest stable Release objects. Git tags/source history and unrelated releases are never removed. The initial 1.30.0 request may explicitly opt in to cleaning the two historical trial Releases via `"cleanupLegacyTrials":true`, only after both the unified Release and F-Droid Pages are verified.

## Download assets

- `cloud-phone-android.apk`: official release variant, signed using the dedicated stable Cloud-Phone key. Android 9+; application ID `com.yiyi.cloud_phone`.
- `scrcpy-server-android-<version>.jar`: device-side screen/audio/control service built from `backend/source/scrcpy` custom WebSocket-enabled Android source. The version matches the backend protocol; upload via the Cloud-Phone server management interface, not the Android package installer.
- `cloud-phone-adb-<os>-<arch>.zip`: Windows, Linux and macOS in x64 and ARM64. Extract, read the included README, install compatible adb platform-tools, then run the CLI.
- `SHA256SUMS.txt`: SHA-256 checksums for all downloadable assets; `CERTIFICATE.txt`: public APK signing certificate; `android-release.json` and `project-release.json`: version, source commit and asset provenance.

Existing upstream APKs signed with another certificate cannot be updated in place; back up app data before choosing whether to switch to this release. Reuse the same signature for subsequent updates.

## Connecting the Android companion to a private HTTPS server (1.30.1+)

Enter the server host with the explicit `https://` scheme and its port. A server certificate trusted by the normal Android system trust store works immediately. If a self-signed server certificate is rejected, Cloud-Phone shows a TLS-specific error and its actual SHA-256 fingerprint. Obtain the expected fingerprint independently, e.g. in a trusted terminal on the server:

```sh
openssl x509 -in /path/to/actual-server-certificate.pem -noout -fingerprint -sha256
```

Compare and enter that fingerprint (colons and spaces are accepted). The app first performs a credential-free HTTPS ping with the selected certificate, retaining standard hostname and validity verification. Only on success is the exact certificate saved for that host and port. The saved trust is shared by HTTPS login/API requests and WSS screen/terminal connections. A different certificate, expired certificate or hostname mismatch is rejected. Certificate replacement requires a new independent fingerprint verification; the previous login session is cleared. There is no trust-all mode or HTTPS-to-HTTP fallback. Existing explicitly configured HTTP endpoints remain supported; HTTPS is recommended.

## Owner setup (one-time)

- GitHub Actions repository Secrets: `ANDROID_SIGNING_KEYSTORE_B64`, `ANDROID_SIGNING_PASSWORD`. Dedicated alias `cloudphone`, with equal key/store passwords. Keep an offline backup; never put keys/passwords into code, logs or chat.
- Separate F-Droid index signer: `FDROID_REPO_KEYSTORE_B64`, `FDROID_REPO_KEYSTORE_PASSWORD`, alias `fdroidrepo`, equal key/store passwords. Keep this independent and retain a secure offline backup. Key rotation invalidates existing repository trust.
- GitHub Settings → Pages → Build and deployment: choose GitHub Actions; the `github-pages` environment must allow deployment from main. Set the Actions repository variable `FDROID_PAGES_ENABLED=true` to enable publishing the self-managed repository. No deployment occurs without explicit configuration.
- The Pages index gives the exact signed repository URL including its certificate fingerprint and QR code. Scan or paste this in F-Droid's repository settings. No app-side update checker; F-Droid handles refresh and installation. This is a self-managed source, not the official F-Droid application catalogue.

Pages: https://mairiqiu.github.io/Cloud-Phone/.

F-Droid repository (certificate fingerprint pinned):

```text
https://mairiqiu.github.io/Cloud-Phone/fdroid/repo?fingerprint=b29a8c945056a2c31c5ad79e4fd269c5f9076a85d7fdc153099492a780a41240
```

[QR code](https://mairiqiu.github.io/Cloud-Phone/fdroid-repo-qr.png).
See [F-Droid repository guide](https://f-droid.org/docs/Setup_an_F-Droid_App_Repo/) and [GitHub Pages custom workflows](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages).

## Branding and repository refresh (1.30.2+)

The canonical mascot artwork is `frontend/android/branding/cloud-phone-icon.png`. Regenerate the Android density/raster/adaptive resources using `python3 scripts/generate-android-branding.py` (Pillow). The same artwork is copied to both F-Droid's repository icon and localized app metadata. The signed v1/v2 indexes are verified for the latest stable version and APK identity; the repository icon and store icon are checked before publishing and again on live Pages before retention. A verified previous v2 snapshot is used to generate an incremental index when available; older or uncached clients can still fetch the complete index. GitHub Pages may cache objects for about ten minutes; refresh F-Droid after the deployment has completed. The APK and index signing identities must remain unchanged.
