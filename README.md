# Sumi

Sumi is a Linux-first desktop mail client built with Rust, Tauri 2, and SQLite. Its three-pane layout uses warm paper colors, understated vermilion controls, and serif headings inspired by Japanese editorial design.

## Open Sumi

Run `./outputs/Sumi` on the Linux machine where it was built. The executable uses the system WebKitGTK 4.1 and GTK 3 libraries. To build from source, install the [Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/) and run these commands from the project root.

```sh
cargo run --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo build --release --locked --manifest-path src-tauri/Cargo.toml
```

All interface assets are bundled into the native executable. Starting the app requires no web server.

## Connect a mailbox

On first launch, choose **Connect an account** or **Explore the sample inbox**. You can connect another account anytime under **Settings → Add an email account**. Sumi starts with your address and fills in editable server settings for [Gmail](https://developers.google.com/workspace/gmail/imap/imap-smtp), [iCloud Mail](https://support.apple.com/en-us/102525), [Yahoo Mail](https://help.yahoo.com/kb/imap-settings-sln4075.html), and [Fastmail](https://www.fastmail.help/hc/en-us/articles/1500000278342-Server-names-and-ports). For other domains, enter the IMAP and SMTP settings from your provider. Use the provider’s app password when required.

Sumi checks both servers before adding the account. IMAP uses implicit TLS, and SMTP supports implicit TLS and STARTTLS. On Linux, the desktop’s Secret Service keychain stores the password. Sample messages stay on the device and disappear from the account switcher after the first real account connects.

Refresh from the toolbar or let Sumi refresh the active mailbox every three minutes while the window is visible. Sumi looks for the standard Inbox, Sent, Drafts, Archive, and Trash folders and caches up to 50 recent messages per folder. Search reads the local cache, including senders, subjects, and available message bodies. Moving messages uses the server’s IMAP MOVE capability.

Compose, reply, forward, attach files, and save local drafts. Drafts are saved explicitly or when closing the composer. Attachment downloads go to the system Downloads directory and keep existing files with the same name. When an SMTP server accepts a message, Sumi keeps a local Sent copy and attempts to add it to the provider’s Sent folder.

Sumi defaults to a dark theme and an icon-only sidebar. Search, refresh, and sorting sit in the mailbox header. The sidebar carries its own collapse control. Use **Show sidebar** in the title bar to reopen it when hidden. Use **Settings → Appearance** to change the theme, choose Roomy, Balanced, or Compact density, or expand or hide the sidebar. Press **Ctrl+Space** in the mailbox to open the command launcher.

The reader displays formatted HTML with supported newsletter styles and a plain-text alternative. Embedded raster images are available offline. Use **Show images** below the message’s three-dot button to fetch hosted raster images over HTTPS for one message. **Always load images from this sender** saves a local preference for that sender address in the receiving mailbox. Revoke it from the same menu. Email scripts, external stylesheets, and active elements are filtered out. Older cached messages acquire the updated formatted version on their next refresh. OAuth, custom-folder management, a complete historical archive, and signed installers are outside this version.


### Inbox photos and logos

The message’s three-dot menu lets you choose, replace, or remove a local photo for its sender. Sumi caches a small PNG for that address in the selected mailbox. For messages without a contact photo, Sumi uses a verified BIMI thumbnail when available and falls back to initials.

Under **Settings → Inbox brand logos**, enter your receiving server’s authentication service hostname if your provider or administrator supplies one. This requires a receiver that validates BIMI, strips externally supplied BIMI and matching Authentication-Results headers, and embeds the verified SVG in a BIMI-Indicator header. Sumi validates the receiver, sender domain, and any supplied indicator hash, then rasterizes the indicator during mailbox sync. Sumi never fetches a sender’s logo URL. Providers that only expose logos in their own webmail will still show initials in Sumi.

### Mail assistant

Choose a provider under **Settings → Assistant**. The OpenAI API uses an OpenAI API key. On Linux, Sumi uses the existing Codex CLI sign-in and shows the models reported by that CLI. Claude CLI uses an Anthropic API key. CLI providers require Bubblewrap. Sumi stores configured keys in the system keychain.

Open **Draft with AI** in the composer to generate text from your instructions. The chat bubble can prepare a draft, ask to read the open message or recent Inbox, and propose moving the cached Inbox to Archive or Trash. You approve every mail excerpt request for that turn. **All locally cached mail** is an explicit scope, and uses short excerpts from the active account. Attachments are excluded. Review drafts in the composer before sending and confirm Inbox moves separately.
