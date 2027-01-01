# Fork Android APK and F-Droid repository

Cloud-Phone's Android companion is built from this repository's Android source. It is not an upstream APK download, and no app-side update checker is added.

## Releases

The APK workflow automatically builds the release variant and runs unit tests on changes to Android source or its workflow. It publishes only after both release-signing secrets are configured; it never substitutes a debug signature. The build uses JDK 17, SDK 36, Android 9+ (API 28), the Gradle wrapper, and the original application ID `com.yiyi.cloud_phone`.

Android releases are tagged `cloud-phone-android-v<versionName>` with assets `cloud-phone-android.apk`, `SHA256SUMS.txt`, `CERTIFICATE.txt` and `android-release.json`. They do not replace the Go CLI's latest release. Each future release needs a strictly larger Android `versionCode` and unique `versionName`; reuse the same APK signing key. An existing upstream APK signed with another certificate cannot be updated in place. Back up its data before deciding whether to uninstall and switch to the fork.

## Owner setup (one-time)

- GitHub repository Actions Secrets: `ANDROID_SIGNING_KEYSTORE_B64`, `ANDROID_SIGNING_PASSWORD`. Use a dedicated release key with alias `cloudphone`; the key password must equal the store password. Base64 encodes the binary keystore, not encryption. Store these only through the repository's secret settings; keep a secure offline copy.
- Separate index signing key: `FDROID_REPO_KEYSTORE_B64`, `FDROID_REPO_KEYSTORE_PASSWORD`, alias `fdroidrepo`, with equal key/store passwords. Keep this independent of the APK key and retain an offline backup. Changing this key breaks trust for installed F-Droid repository clients.
- In Settings → Pages → Build and deployment, explicitly choose GitHub Actions. The `github-pages` environment must permit deployments from the feature branch, or later from the approved main branch. Set Actions repository variable `FDROID_PAGES_ENABLED=true` only after authorizing and configuring these settings.
- For the initial feature-only workflow, go to Actions → Android companion APK (fork release) → select the completed build → Re-run all jobs after secrets/settings are configured. GitHub may require a workflow definition on the default branch to show Run workflow; this is why initial setup can rerun the existing push-triggered workflow instead. Do not change main just to trigger a build.
- Confirm the signed release and Pages deployment are successful before sharing the repository URL. The Pages index shows the full F-Droid URL including its independently verified certificate fingerprint. Add it in F-Droid's repository settings; future updates are discovered by F-Droid. The APK byte-for-byte matches the corresponding release; no app re-signing occurs in Pages.

Repository base URL after deployment: https://mairiqiu.github.io/Cloud-Phone/fdroid/repo (not guaranteed live until successful deployment).

See [F-Droid repository guide](https://f-droid.org/docs/Setup_an_F-Droid_App_Repo/), [signing process](https://f-droid.org/docs/Signing_Process/) and [GitHub Pages custom workflows](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages).
