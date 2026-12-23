# F-Droid packaging

Sumi's Android package is `app.sumi.mail`. It supports Android 10 and newer. The existing GitHub APK targets `arm64-v8a`. Its signed 0.1.6 release uses version code `1006`.

The [F-Droid inclusion policy](https://f-droid.org/docs/Inclusion_Policy/) generally asks for three months of active public development and lists exceptions. Sumi's GitHub repository was created on December 9, 2026. A maintainer can assess an exception based on demonstrated users. The GitHub release includes APK downloads for users in the meantime.

## Licensing and services

The [Apache License 2.0](../LICENSE) applies to Sumi's original source and artwork where copyright applies. The courtyard image is an original illustration created for the sample mailbox. The launcher artwork is the Sumi project mark. Third-party dependencies and generated build tooling retain their own licenses.

The checked-in Gradle wrapper JAR matches an [official Gradle wrapper checksum](https://gradle.org/release-checksums/) published for 9.6.1. The wrapper properties pin and verify the Gradle 9.9.2 distribution used for the build.

The Android app uses standard IMAP, SMTP and HTTPS CalDAV. The OpenAI API assistant is optional and requires a separately supplied API key. Disclose this service to reviewers for an [anti-feature assessment](https://f-droid.org/docs/Anti-Features/). The core mail and calendar features work independently of it. Optional sender logos send domains to Cloudflare DNS and published image hosts, with a separate opt-in for Google Favicons.

The GitHub build also checks for APK updates and requests `REQUEST_INSTALL_PACKAGES`. Before submitting a store-managed build, remove the GitHub updater and its install permission from that variant.

## Build and submit

1. Pick a tagged source release that includes the license and the listing under `fastlane/metadata/android/en-US`. Use the version code reported by the resulting APK.
2. Test the unsigned ARM64 build in F-Droid's build environment. The upstream build uses JDK 17, Android SDK Platform 36, NDK `28.2.13676358`, Rust with `aarch64-linux-android`, and the Tauri CLI pinned to `2.13.0`.
3. Use `npx --yes @tauri-apps/cli@2.13.0 android build --ci --apk --target aarch64` from the repository root. The usual output is `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk`.
4. Compare a clean rebuild against the corresponding signed upstream APK using [F-Droid's reproducibility workflow](https://f-droid.org/docs/Reproducible_Builds/). The current GitHub signature is the intended upgrade path for existing installs. Keep the private signing key local.
5. File a [Request for Packaging](https://gitlab.com/fdroid/rfp/-/issues/new) or open a merge request in [fdroiddata](https://gitlab.com/fdroid/fdroiddata) with validated build metadata. Include the package ID, source repository, license, and optional network service from the draft below. F-Droid's maintainers review the submission before publishing it.

## Request for Packaging draft

**Title** — Sumi (`app.sumi.mail`)

Sumi is an IMAP and SMTP email client with offline search, configurable swipe actions, a rich-text composer and a CalDAV agenda. The Android app requires Android 10 or later.

- Source and issue tracker — https://github.com/ywnzo/sumi-mail
- License — Apache-2.0
- Signed APKs — https://github.com/ywnzo/sumi-mail/releases
- Build instructions and listing metadata — `docs/fdroid.md` and `fastlane/metadata/android/en-US` in the source repository
- Optional network services — The mail assistant uses the OpenAI API with a user-supplied key. Sender logos use Cloudflare DNS and published image hosts, with a separate opt-in for Google Favicons.

I maintain the upstream project and approve its inclusion in F-Droid. I'd like to pursue a reproducible build using the existing Sumi signing certificate so people can update their GitHub installs through F-Droid.
