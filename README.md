# Sumi

Sumi is a mail client for Linux and Android built with Rust, Tauri 2, and SQLite. Its interface uses warm paper colors, understated vermilion controls, and serif headings inspired by Japanese editorial design.

Sumi is open source under the [Apache License 2.0](LICENSE). Third-party components retain their own licenses. See the [F-Droid packaging notes](docs/fdroid.md) for the Android catalog submission.

## Open Sumi

Run `./outputs/Sumi` on the Linux machine where it was built. The executable uses the system WebKitGTK 4.1 and GTK 3 libraries. To build from source, install the [Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/) and run these commands from the project root.

```sh
cargo run --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo build --release --locked --manifest-path src-tauri/Cargo.toml
```

All interface assets are bundled into the native executable. Starting the app requires no web server.

The portable Linux x86-64 release checks GitHub when it opens and periodically while it is visible. You can also use **Settings → Updates**. Sumi installs only after you confirm and verifies the download against GitHub’s SHA-256 digest. After installation, choose **Quit Sumi** and reopen the app to use the new version. Keep the executable named `Sumi` in a folder you own and can write to.

For each release tagged `v<version>`, upload `Sumi-<version>-Linux-x86_64.tar.gz` containing the executable as a single file named `Sumi` at the archive root. The updater uses the latest stable GitHub release. Upload the signed `Sumi-<version>-Android-arm64.apk` to the same release.

## Android

The GitHub build checks for stable releases when you open Sumi and hourly while it is visible. It downloads updates to private cache, including on mobile data. Turn this off or check manually in **Settings → Updates**. Sumi checks the APK size, SHA-256 digest, package name, version and signing certificates before offering installation. Tap **Install update** to open Android’s installer. If Android asks you to allow installs from Sumi, grant permission and tap **Install update** again.

The Android app supports Android 10 and newer. Open the mailbox drawer, Agenda, command launcher, or composer from the top bar. The Android back gesture returns to the inbox from a message and saves an open composer as a draft. Android Keystore protects credentials, and downloads appear in the system Downloads folder.

The OpenAI API and HTTPS CalDAV connections work through the shared Rust backend. Codex and Claude CLI providers and Google's desktop Calendar sign-in are desktop features. Mail notifications require Android's notification permission. Mail checks run while Android keeps Sumi's process alive.

To build an ARM64 APK, install the [Tauri Android prerequisites](https://v2.tauri.app/start/prerequisites/), including JDK 17, Android SDK Platform 36, and NDK r28 or newer. Point `ANDROID_HOME` and `NDK_HOME` at the SDK and NDK, then run:

```sh
rustup target add aarch64-linux-android
npx --yes @tauri-apps/cli@2.13.0 android build --apk --target aarch64
```

Sign the release APK with your [Android signing key](https://v2.tauri.app/distribute/sign/android/) before installing it.

## Connect a mailbox

On first launch, choose **Connect an account** or **Explore the sample inbox**. You can connect another account anytime under **Settings → Add an email account**. Sumi starts with your address and fills in editable server settings for [Gmail](https://developers.google.com/workspace/gmail/imap/imap-smtp), [iCloud Mail](https://support.apple.com/en-us/102525), [Yahoo Mail](https://help.yahoo.com/kb/imap-settings-sln4075.html), and [Fastmail](https://www.fastmail.help/hc/en-us/articles/1500000278342-Server-names-and-ports). For other domains, enter the IMAP and SMTP settings from your provider. Use the provider’s app password when required.

Sumi checks both servers before adding the account. IMAP uses implicit TLS, and SMTP supports implicit TLS and STARTTLS. On Linux, the desktop’s Secret Service keychain stores the password. Sample messages stay on the device and disappear from the account switcher after the first real account connects.

Refresh from the toolbar or let Sumi refresh the active mailbox every three minutes while the window is visible. Sumi looks for the standard Inbox, Sent, Drafts, Archive, and Trash folders and opens with up to 50 recent messages per folder and pages older mail as you scroll. A background worker downloads older messages in small batches. Search indexes downloaded senders, recipients, subjects, and available message bodies. Moving messages uses the server’s IMAP MOVE capability.

Compose, reply, forward, attach files, and save local drafts. Drafts are saved explicitly or when closing the composer. Attachment downloads go to the system Downloads directory and keep existing files with the same name. When an SMTP server accepts a message, Sumi keeps a local Sent copy and attempts to add it to the provider’s Sent folder.

Sumi defaults to a dark theme and an icon-only sidebar. Search, refresh, and sorting sit in the mailbox header. The sidebar carries its own collapse control. Use **Show sidebar** in the title bar to reopen it when hidden. Use **Settings → Appearance** to choose a theme or density, or expand or hide the sidebar. Use **Settings → Reading** to set message width and format. Press **Ctrl+Space** in the mailbox to open the command launcher.

The reader displays formatted HTML with supported newsletter styles and a plain-text alternative. Embedded raster images are available offline. Use **Show images** below the message’s three-dot button to fetch hosted raster images over HTTPS for one message. **Always load images from this sender** saves a local preference for that sender address in the receiving mailbox. Revoke it from the same menu. Email scripts, external stylesheets, and active elements are filtered out. Older cached messages acquire the updated formatted version on their next refresh. OAuth, custom-folder management, a complete historical archive, and signed installers are outside this version.


### Calendar

Open **Calendar** from the sidebar or the command launcher. Connect an HTTPS CalDAV server with its calendar password or explicitly reuse the mailbox password. For Google Calendar, supply a Google OAuth Desktop client ID and secret with Calendar access enabled. Google sign-in opens in the browser.

Sumi discovers event calendars, shows the month and day agenda, and reads all-day, timed, and recurring events. On a writable calendar you can create, edit, and delete individual events and recurring series. Series with individually modified occurrences are available to view. A read-only or shared calendar uses the permissions advertised by its server.

Open **Agenda** from the title bar or sidebar. In **Settings → Appearance**, turn on **Always show Agenda on wide windows** to keep it beside mail at 1,320 px or wider. Drag its divider or focus it and use the arrow keys to resize it. Sumi remembers the width. Double-click the divider to restore the default. **Agenda** shows calendar events and CalDAV tasks due today and over the following six days for the active account, grouped by scheduled date. Events use their own color when provided and otherwise inherit the calendar color. Use **New task** to create a task on a writable list, **Edit** to change its title or due date, and its checkbox to complete or reopen it. Use **Refresh** to fetch changes. Recurring tasks and read-only lists remain viewable. Google Tasks is separate from the Google Calendar CalDAV connection.

The system tray has **Open Sumi** and **Quit Sumi**. Closing the window keeps inbox checks and mail backfill running when a tray is available. Sumi checks for new mail about every three minutes and shows Linux desktop notifications for new unread messages, without including sender names or subjects. **Settings → Notifications** lets you disable alerts or send a test notification.

### Inbox photos and logos

The message’s three-dot menu lets you choose, replace, or remove a local photo for its sender. Sumi caches a small PNG for that address in the selected mailbox. Sumi uses contact photos first, followed by verified BIMI, published domain logos, website icons, and initials. The inbox and message header share these avatars.

Under **Settings → Accounts → Verified BIMI logos**, enter your receiving server’s authentication service hostname if your provider or administrator supplies one. This requires a receiver that validates BIMI, strips externally supplied BIMI and matching Authentication-Results headers, and embeds the verified SVG in a BIMI-Indicator header. Sumi validates the receiver, sender domain, and any supplied indicator hash, then rasterizes the indicator during mailbox sync.

Choose **Set up sender logos** in the inbox or **Sender logo settings** in a message’s three-dot menu. Under **Settings → Accounts → Sender logos**, enable **Look up published domain logos** to query Cloudflare DNS and fetch logos from the published hosts. **Use Google Favicons** separately opts in to sending sender domains to Google for website icons. Both are off by default. These images are decorative. Sumi checks recent inbox and archive domains in the background and caches logos and misses for six hours. The settings show the number of cached domains. Turning a source off and on retries missed lookups.

### Mail assistant

Choose a provider under **Settings → Assistant**. The OpenAI API uses an OpenAI API key. On Linux, Sumi uses the existing Codex CLI sign-in and shows the models reported by that CLI. Claude CLI uses an Anthropic API key. CLI providers require Bubblewrap. Sumi stores configured keys in the system keychain.

Open **Draft with AI** in the composer to generate text from your instructions. The chat bubble can prepare a draft, ask to read the open message or recent Inbox, and propose moving the cached Inbox to Archive or Trash. You approve every mail excerpt request for that turn. **All locally cached mail** is an explicit scope, and uses short excerpts from the active account. Attachments are excluded. Review drafts in the composer before sending and confirm Inbox moves separately.

### Plugins and custom styles

Open **Plugins** in the sidebar or search for **Manage plugins** with **Ctrl+Space**. Use **Install Agenda** to add a seven-day calendar and task view, or **Install from file** to load a plugin. Enable or disable each plugin, pin it to the sidebar, and choose whether it opens in the full workspace or in the reader pane beside your inbox. The launcher lists enabled plugins and their commands.

Use **Plugins → Workspace CSS** to customize Sumi’s layout, colors, and typography. For example, `:root { --sidebar-width: 180px; }` changes the expanded sidebar width. **Restore defaults** removes your stylesheet. Each plugin styles its own view.

A Sumi v1 plugin is a JSON file with a manifest and a self-contained HTML fragment. The fragment can include HTML, inline CSS, and JavaScript. For example, save this as `notes.sumi.json` and install it from the Plugins panel.

```json
{
  "manifest": {
    "id": "notes",
    "name": "Notes",
    "api": 1,
    "commands": [{ "id": "new-note", "title": "Focus my notes" }]
  },
  "html": "<textarea aria-label='Notes'></textarea><script>const notes = document.querySelector('textarea'); sumi.onCommand(id => { if (id === 'new-note') notes.focus(); }); sumi.getState().then(value => { notes.value = value || ''; }); notes.addEventListener('change', () => sumi.setState(notes.value));</script>"
}
```

- `sumi.ready` resolves after the plugin connects. `sumi.getState()` and `sumi.setState(value)` read and write up to 64 KiB of private JSON. Replacing a plugin by installing the same ID keeps its state. Removing it deletes that state.
- `sumi.onCommand(callback)` receives the ID of an invoked launcher command. `sumi.onTheme(callback)` observes theme changes, which also appear as `data-theme` on the plugin’s root element. Both calls return an unsubscribe function.
- `permissions: ["calendar.read"]` requests read access to the active account’s calendar, with confirmation at install time. Use `sumi.calendar.list()` to discover calendars, then `sumi.calendar.events(calendar.url, start, end)` with UTC timestamps such as `20261210T000000Z` and a range of up to 45 days.
- `network: ["https://api.example.com"]` requests access to exact HTTPS origins for browser requests such as `fetch`. The destination still needs to allow those requests through CORS. Plugins run in isolated views with access to the documented bridge.
