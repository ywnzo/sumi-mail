#[cfg(target_os = "android")]
mod android;
mod assistant;
mod avatar;
mod caldav;
mod contacts;
mod credentials;
mod domain_logos;
mod mail_html;
mod mail_image;
mod notifications;
mod plugins;
mod remote;
pub mod store;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod updater;

use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::Utc;
use lettre::Transport;
use rusqlite::{params, Connection, OptionalExtension};
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use store::{Account, Attachment, Draft, Message, Result, DEMO, MAX_ATTACHMENT_BYTES};
use tauri::{Emitter, Manager, State};

#[derive(Clone)]
struct Mailbox {
    path: PathBuf,
    network: Arc<Mutex<()>>,
    user_waiting: Arc<std::sync::atomic::AtomicUsize>,
    logo_wake: std::sync::mpsc::SyncSender<()>,
}

struct WaitingGuard(Arc<std::sync::atomic::AtomicUsize>);
impl WaitingGuard {
    fn new(counter: &Arc<std::sync::atomic::AtomicUsize>) -> Self {
        counter.fetch_add(1, std::sync::atomic::Ordering::Release);
        Self(counter.clone())
    }
}
impl Drop for WaitingGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::Release);
    }
}

impl Mailbox {
    fn open(&self) -> Result<Connection> {
        let db = Connection::open(&self.path).map_err(store::db_error)?;
        db.busy_timeout(Duration::from_secs(5))
            .map_err(store::db_error)?;
        db.pragma_update(None, "foreign_keys", "ON")
            .map_err(store::db_error)?;
        // WAL makes NORMAL durable enough for a re-downloadable cache and avoids an fsync per write.
        db.pragma_update(None, "synchronous", "NORMAL")
            .map_err(store::db_error)?;
        Ok(db)
    }

    async fn dispatch<T, F>(&self, serial: bool, operation: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    {
        let mailbox = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _waiting = serial.then(|| WaitingGuard::new(&mailbox.user_waiting));
            let _guard = if serial {
                Some(
                    mailbox
                        .network
                        .lock()
                        .map_err(|_| "Mailbox worker is unavailable.")?,
                )
            } else {
                None
            };
            operation(&mut mailbox.open()?)
        })
        .await
        .map_err(|_| "Mailbox operation was interrupted.")?
    }
}

#[tauri::command]
async fn list_contacts(state: State<'_, Mailbox>, account: String) -> Result<contacts::Book> {
    state
        .dispatch(false, move |db| contacts::list(db, &account))
        .await
}

#[tauri::command]
async fn save_contact(
    state: State<'_, Mailbox>,
    account: String,
    contact: contacts::Contact,
    original: Option<String>,
) -> Result<()> {
    state
        .dispatch(false, move |db| {
            contacts::save(db, &account, contact, original.as_deref())
        })
        .await
}

#[tauri::command]
async fn remove_contact(state: State<'_, Mailbox>, account: String, email: String) -> Result<()> {
    state
        .dispatch(false, move |db| contacts::remove(db, &account, &email))
        .await
}

#[tauri::command]
async fn set_auto_save_contacts(
    state: State<'_, Mailbox>,
    account: String,
    enabled: bool,
) -> Result<()> {
    state
        .dispatch(false, move |db| {
            contacts::set_auto_save(db, &account, enabled)
        })
        .await
}

#[tauri::command]
async fn suggest_recipients(
    state: State<'_, Mailbox>,
    account: String,
    query: String,
    excluded: Vec<String>,
) -> Result<Vec<contacts::Suggestion>> {
    state
        .dispatch(false, move |db| {
            contacts::suggest(db, &account, &query, excluded)
        })
        .await
}

#[tauri::command]
async fn get_assistant_settings(
    state: State<'_, Mailbox>,
) -> Result<Option<assistant::ConnectionInfo>> {
    state.dispatch(false, |db| assistant::info(db)).await
}

#[tauri::command]
async fn get_codex_connection() -> Result<assistant::CodexConnection> {
    tauri::async_runtime::spawn_blocking(assistant::codex_connection)
        .await
        .map_err(|_| "The Codex connection check was interrupted.")?
}

#[tauri::command]
async fn save_assistant_settings(
    state: State<'_, Mailbox>,
    settings: assistant::Settings,
    secret: String,
) -> Result<()> {
    state
        .dispatch(false, move |db| assistant::save(db, settings, secret))
        .await
}

#[tauri::command]
async fn ask_mail_assistant(
    state: State<'_, Mailbox>,
    request: assistant::Request,
) -> Result<assistant::Action> {
    if matches!(request.mode, assistant::Mode::Answer) {
        return Err("Approve a specific set of emails before sharing any mail.".into());
    }
    let settings = state
        .dispatch(false, |db| assistant::active_settings(db))
        .await?;
    tauri::async_runtime::spawn_blocking(move || assistant::ask(settings, request))
        .await
        .map_err(|_| "The assistant request was interrupted.")?
}

#[tauri::command]
async fn read_mail_assistant(
    state: State<'_, Mailbox>,
    account: String,
    ids: Vec<String>,
    scope: assistant::ApprovedScope,
    prompt: String,
) -> Result<assistant::Action> {
    if ids.is_empty() || ids.len() > scope.limit() {
        return Err("The approved mail scope is empty or too large.".into());
    }
    let (settings, messages) = state
        .dispatch(false, move |db| {
            let settings = assistant::active_settings(db)?;
            let mut excerpts = Vec::new();
            let mut seen = std::collections::HashSet::new();
            for id in ids {
                let (message, _) = store::message_and_remote(db, &id)?;
                if message.account != account
                    || (scope.inbox_only() && message.folder != "inbox")
                    || !seen.insert(id)
                {
                    return Err(
                        "The mailbox changed before approval. Review the current selection.".into(),
                    );
                }
                excerpts.push(scope.excerpt(message));
            }
            Ok((settings, excerpts))
        })
        .await?;
    let request = assistant::Request {
        prompt,
        mode: assistant::Mode::Answer,
        messages,
    };
    tauri::async_runtime::spawn_blocking(move || assistant::ask(settings, request))
        .await
        .map_err(|_| "The assistant request was interrupted.")?
}

fn move_selected(
    db: &mut Connection,
    account: &str,
    selection: Vec<store::MoveSelection>,
    operation: store::MoveDestination,
) -> Result<store::MoveResult> {
    if selection.is_empty() || selection.len() > 350 {
        return Err("Select up to 350 messages to move.".into());
    }
    let destination = operation.folder();
    let mut seen = std::collections::HashSet::new();
    let mut local = Vec::new();
    let mut remote = Vec::new();
    for entry in selection {
        if entry.folder == "drafts" || entry.folder == destination || !seen.insert(entry.id.clone())
        {
            return Err("Review the selected messages before moving them.".into());
        }
        let (message, origin) = store::message_and_remote(db, &entry.id)?;
        if message.account != account || message.folder != entry.folder {
            return Err("The mailbox changed. Review the current selection.".into());
        }
        if let Some(origin) = origin {
            remote.push((entry.id, origin));
        } else {
            local.push(message);
        }
    }
    let mut result = if remote.is_empty() {
        store::MoveResult::default()
    } else {
        let account = store::get_account(db, account)?;
        remote::move_batch(db, &account, &remote, destination)?
    };
    if result.warning.is_some() || local.is_empty() {
        return Ok(result);
    }
    let update_local = || -> Result<Vec<String>> {
        let tx = db.transaction().map_err(store::db_error)?;
        for message in &mut local {
            message.folder = destination.into();
            store::update_message_fields(&tx, message)?;
        }
        tx.commit().map_err(store::db_error)?;
        Ok(local.into_iter().map(|message| message.id).collect())
    };
    match update_local() {
        Ok(ids) => result.moved.extend(ids),
        Err(error) if result.moved.is_empty() => return Err(error),
        Err(error) => result.warning = Some(error),
    }
    Ok(result)
}

#[tauri::command]
async fn move_selected_messages(
    state: State<'_, Mailbox>,
    account: String,
    selection: Vec<store::MoveSelection>,
    operation: store::MoveDestination,
) -> Result<store::MoveResult> {
    state
        .dispatch(true, move |db| {
            move_selected(db, &account, selection, operation)
        })
        .await
}

#[tauri::command]
async fn clear_assistant_inbox(
    state: State<'_, Mailbox>,
    account: String,
    ids: Vec<String>,
    operation: store::MoveDestination,
) -> Result<usize> {
    state
        .dispatch(true, move |db| {
            let selection = ids
                .into_iter()
                .map(|id| store::MoveSelection {
                    id,
                    folder: "inbox".into(),
                })
                .collect();
            let result = move_selected(db, &account, selection, operation)?;
            if let Some(warning) = result.warning {
                return Err(warning);
            }
            Ok(result.moved.len())
        })
        .await
}

#[tauri::command]
async fn has_connected_account(state: State<'_, Mailbox>) -> Result<bool> {
    state
        .dispatch(false, |db| store::has_connected_account(db))
        .await
}

#[tauri::command]
async fn calendar_settings(
    state: State<'_, Mailbox>,
    account: String,
) -> Result<Option<caldav::Settings>> {
    state
        .dispatch(false, move |db| caldav::settings(db, &account))
        .await
}

#[tauri::command]
async fn list_calendar_accounts(
    state: State<'_, Mailbox>,
    account: String,
) -> Result<Vec<caldav::CalendarConnection>> {
    state
        .dispatch(false, move |db| caldav::connections(db, &account))
        .await
}

#[tauri::command]
async fn connect_calendar(
    state: State<'_, Mailbox>,
    account: String,
    connection_id: Option<String>,
    settings: caldav::Settings,
    password: String,
) -> Result<Vec<caldav::Calendar>> {
    state
        .dispatch(false, move |db| {
            let account = store::get_account(db, &account)?;
            caldav::connect(db, &account, connection_id.as_deref(), settings, password)
        })
        .await
}

#[tauri::command]
#[cfg(desktop)]
async fn connect_google_calendar(
    state: State<'_, Mailbox>,
    account: String,
    connection_id: Option<String>,
    email: Option<String>,
    client_id: String,
    client_secret: String,
) -> Result<Vec<caldav::Calendar>> {
    state
        .dispatch(false, move |db| {
            let account = store::get_account(db, &account)?;
            caldav::connect_google(
                db,
                &account,
                connection_id.as_deref(),
                email.as_deref(),
                client_id,
                client_secret,
            )
        })
        .await
}

#[tauri::command]
#[cfg(target_os = "android")]
fn connect_google_calendar() -> Result<()> {
    Err("Google Calendar sign-in is currently available on desktop. Use an HTTPS CalDAV server on Android.".into())
}

#[tauri::command]
async fn disconnect_calendar(state: State<'_, Mailbox>, account: String) -> Result<()> {
    state
        .dispatch(false, move |db| caldav::remove(db, &account))
        .await
}

#[tauri::command]
async fn list_calendars(
    state: State<'_, Mailbox>,
    account: String,
) -> Result<Vec<caldav::Calendar>> {
    state
        .dispatch(false, move |db| caldav::client(db, &account)?.calendars())
        .await
}

#[tauri::command]
async fn calendar_events(
    state: State<'_, Mailbox>,
    account: String,
    calendar: String,
    start: String,
    end: String,
) -> Result<Vec<caldav::Event>> {
    state
        .dispatch(false, move |db| {
            caldav::client(db, &account)?.events(&calendar, &start, &end)
        })
        .await
}

#[tauri::command]
async fn save_calendar_event(
    state: State<'_, Mailbox>,
    account: String,
    calendar: String,
    event: caldav::EventInput,
) -> Result<()> {
    state
        .dispatch(false, move |db| {
            caldav::client(db, &account)?.save_event(&calendar, event)
        })
        .await
}

#[tauri::command]
async fn calendar_event_series(
    state: State<'_, Mailbox>,
    account: String,
    calendar: String,
    resource: String,
    etag: String,
) -> Result<caldav::Event> {
    state
        .dispatch(false, move |db| {
            caldav::client(db, &account)?.series(&calendar, &resource, &etag)
        })
        .await
}

#[tauri::command]
async fn delete_calendar_event(
    state: State<'_, Mailbox>,
    account: String,
    calendar: String,
    resource: String,
    etag: String,
    series: Option<bool>,
) -> Result<()> {
    state
        .dispatch(false, move |db| {
            caldav::client(db, &account)?.delete_event(
                &calendar,
                &resource,
                &etag,
                series.unwrap_or(false),
            )
        })
        .await
}

#[tauri::command]
async fn list_accounts(state: State<'_, Mailbox>) -> Result<Vec<Account>> {
    state.dispatch(false, |db| store::accounts(db)).await
}

#[tauri::command]
async fn list_messages(
    state: State<'_, Mailbox>,
    account: String,
    retained: Option<Vec<String>>,
) -> Result<Vec<Message>> {
    state
        .dispatch(false, move |db| {
            store::recent(db, &account, &retained.unwrap_or_default())
        })
        .await
}

#[tauri::command]
async fn list_avatars(state: State<'_, Mailbox>, account: String) -> Result<store::AvatarSnapshot> {
    state
        .dispatch(false, move |db| store::avatars(db, &account))
        .await
}

#[tauri::command]
async fn set_contact_photo(
    state: State<'_, Mailbox>,
    id: String,
    content: Option<String>,
) -> Result<()> {
    state
        .dispatch(true, move |db| {
            let png = content
                .map(|encoded| {
                    let invalid =
                        "Choose a PNG, JPEG, or WebP under 5 MB and up to 4096 pixels per side.";
                    if encoded.len() > avatar::MAX_PHOTO_BYTES.div_ceil(3) * 4 {
                        return Err(invalid);
                    }
                    let bytes = STANDARD.decode(encoded).map_err(|_| invalid)?;
                    avatar::thumbnail(&bytes).ok_or(invalid)
                })
                .transpose()?;
            store::set_contact_photo(db, &id, png.as_deref())
        })
        .await
}

#[tauri::command]
async fn get_domain_logo_preferences(
    state: State<'_, Mailbox>,
    account: String,
) -> Result<domain_logos::LogoPreferences> {
    state
        .dispatch(false, move |db| domain_logos::preferences(db, &account))
        .await
}

#[tauri::command]
async fn set_domain_logo_preferences(
    state: State<'_, Mailbox>,
    account: String,
    preferences: domain_logos::LogoPreferences,
) -> Result<()> {
    state
        .dispatch(false, move |db| {
            domain_logos::save_preferences(db, &account, preferences)
        })
        .await?;
    let _ = state.logo_wake.try_send(());
    Ok(())
}

#[tauri::command]
async fn get_bimi_receiver(state: State<'_, Mailbox>, account: String) -> Result<Option<String>> {
    state
        .dispatch(false, move |db| store::bimi_receiver(db, &account))
        .await
}

#[tauri::command]
async fn set_bimi_receiver(
    state: State<'_, Mailbox>,
    account: String,
    receiver: String,
) -> Result<()> {
    let receiver = if receiver.trim().is_empty() {
        None
    } else {
        Some(
            avatar::receiver_id(&receiver)
                .ok_or("Enter the receiving server’s authentication service hostname.")?,
        )
    };
    state
        .dispatch(true, move |db| {
            store::set_bimi_receiver(db, &account, receiver.as_deref())
        })
        .await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ReaderHtml {
    #[serde(flatten)]
    formatted: mail_html::FormattedMail,
    image_sender: Option<String>,
    auto_load_images: bool,
}

#[tauri::command]
async fn get_message_html(state: State<'_, Mailbox>, id: String) -> Result<Option<ReaderHtml>> {
    state
        .dispatch(false, move |db| {
            if id == "field" {
                return Ok(mail_html::sample().map(|formatted| ReaderHtml {
                    formatted,
                    image_sender: None,
                    auto_load_images: false,
                }));
            }
            let record = db
                .query_row("SELECT body FROM message_html WHERE id=?1", [&id], |row| {
                    row.get::<_, String>(0)
                })
                .optional()
                .map_err(store::db_error)?;
            let Some(record) = record else {
                return Ok(None);
            };
            let formatted = mail_html::read_cached(record);
            let source = store::image_sender(db, &id)?;
            let allowed = source
                .as_ref()
                .map(|(account, sender)| store::sender_images_allowed(db, account, sender))
                .transpose()?
                .unwrap_or(false);
            Ok(Some(ReaderHtml {
                formatted,
                image_sender: source.map(|(_, sender)| sender),
                auto_load_images: allowed,
            }))
        })
        .await
}

#[tauri::command]
async fn set_sender_image_preference(
    state: State<'_, Mailbox>,
    id: String,
    allowed: bool,
) -> Result<()> {
    state
        .dispatch(true, move |db| {
            let (account, sender) = store::image_sender(db, &id)?
                .ok_or("This message has no sender address for an image preference.")?;
            store::set_sender_images(db, &account, &sender, allowed)
        })
        .await
}

#[tauri::command]
async fn load_email_image(state: State<'_, Mailbox>, id: String, index: usize) -> Result<String> {
    let url = state
        .dispatch(false, move |db| {
            let record = db
                .query_row("SELECT body FROM message_html WHERE id=?1", [id], |row| {
                    row.get::<_, String>(0)
                })
                .optional()
                .map_err(store::db_error)?;
            record
                .and_then(|body| {
                    mail_html::read_cached(body)
                        .remote_images
                        .into_iter()
                        .nth(index)
                })
                .ok_or_else(|| "This image is unavailable.".to_owned())
        })
        .await?;
    tauri::async_runtime::spawn_blocking(move || mail_image::download(&url))
        .await
        .map_err(|_| "The image request was interrupted.")?
}

#[tauri::command]
async fn open_email_link(app: tauri::AppHandle, url: String) -> Result<()> {
    let url = mail_html::web_url(&url).ok_or("This message link isn’t a valid web address.")?;
    let target = url.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "linux")]
        {
            use std::process::{Command, Stdio};
            if let Ok(status) = Command::new("gio")
                .args(["open", target.as_str()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
            {
                if status.success() {
                    return Ok(());
                }
            }
            if Command::new("xdg-open")
                .arg(target.as_str())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .is_ok()
            {
                return Ok(());
            }
        }
        use tauri_plugin_opener::OpenerExt;
        app.opener().open_url(target.as_str(), None::<&str>).map_err(|err| {
            eprintln!("open_email_link failed for {target}: {err}");
            "Couldn’t open the link in your browser.".into()
        })
    })
    .await
    .map_err(|_| "Couldn’t open the link in your browser.")?
}

#[tauri::command]
async fn connect_account(
    state: State<'_, Mailbox>,
    mut account: Account,
    password: String,
) -> Result<()> {
    remote::validate(&mut account, &password)?;
    state
        .dispatch(true, move |db| {
            if store::accounts(db)?.iter().any(|existing| {
                existing.id == account.id
                    || (existing.email.eq_ignore_ascii_case(&account.email)
                        && existing.imap_host.eq_ignore_ascii_case(&account.imap_host))
            }) {
                return Err("This mailbox is already connected.".into());
            }
            let mut session = remote::login(&account, &password)?;
            session
                .examine("INBOX")
                .map_err(|_| "Couldn’t open the IMAP inbox.")?;
            let _ = session.logout();
            if !remote::smtp(&account, &password)?
                .test_connection()
                .unwrap_or(false)
            {
                return Err(
                    "Couldn’t sign in to SMTP. Check the outgoing server, port, and credentials."
                        .into(),
                );
            }
            let entry = remote::key(&account.id)?;
            entry
                .set_password(&password)
                .map_err(|_| "Couldn’t save the password to your system keychain.")?;
            if let Err(error) = store::insert_account(db, &account) {
                let _ = entry.delete_credential();
                return Err(error);
            }
            Ok(())
        })
        .await
}

#[tauri::command]
async fn remove_account(state: State<'_, Mailbox>, account: String) -> Result<()> {
    state
        .dispatch(true, move |db| {
            store::get_account(db, &account)?;
            caldav::remove(db, &account)?;
            match remote::key(&account)?.delete_credential() {
                Ok(()) | Err(credentials::Error::NoEntry) => {}
                Err(_) => {
                    return Err("Couldn’t remove the password from your system keychain.".into())
                }
            }
            let tx = db.transaction().map_err(store::db_error)?;
            tx.execute("DELETE FROM messages WHERE account=?1", [&account])
                .map_err(store::db_error)?;
            tx.execute("DELETE FROM deliveries WHERE account=?1", [&account])
                .map_err(store::db_error)?;
            tx.execute("DELETE FROM accounts WHERE id=?1", [&account])
                .map_err(store::db_error)?;
            tx.commit().map_err(store::db_error)
        })
        .await
}

#[tauri::command]
async fn load_older_mail(
    state: State<'_, Mailbox>,
    account: String,
    folder: String,
    before: Option<String>,
) -> Result<remote::OlderMail> {
    if !matches!(
        folder.as_str(),
        "inbox" | "sent" | "drafts" | "archive" | "trash"
    ) {
        return Err("Open a mail folder to load older messages.".into());
    }
    let network = state.network.clone();
    state
        .dispatch(false, move |db| {
            if let Some(before) = before.as_deref() {
                let messages = store::older_cached(db, &account, &folder, before)?;
                if !messages.is_empty() {
                    return Ok(remote::OlderMail {
                        messages,
                        more: true,
                    });
                }
            }
            let account = store::get_account(db, &account)?;
            let password = remote::unlock(&account.id)?;
            let _guard = network
                .lock()
                .map_err(|_| "Mailbox worker is unavailable.")?;
            if let Some(before) = before.as_deref() {
                let messages = store::older_cached(db, &account.id, &folder, before)?;
                if !messages.is_empty() {
                    return Ok(remote::OlderMail {
                        messages,
                        more: true,
                    });
                }
            }
            remote::load_older(db, &account, &password, &folder, 25)
        })
        .await
}

#[tauri::command]
async fn search_cached_mail(
    state: State<'_, Mailbox>,
    account: String,
    query: String,
) -> Result<Vec<Message>> {
    state
        .dispatch(false, move |db| store::search_cached(db, &account, &query))
        .await
}

#[tauri::command]
async fn sync_account(
    app: tauri::AppHandle,
    state: State<'_, Mailbox>,
    account: String,
) -> Result<()> {
    let account_bg = account.clone();
    state
        .dispatch(true, move |db| {
            let account = store::get_account(db, &account)?;
            remote::refresh_inbox(db, &account, &remote::unlock(&account.id)?)
        })
        .await?;
    let mailbox = state.inner().clone();
    std::thread::spawn(move || {
        if mailbox
            .user_waiting
            .load(std::sync::atomic::Ordering::Acquire)
            > 0
        {
            return;
        }
        let Ok(_guard) = mailbox.network.try_lock() else {
            return;
        };
        let result = mailbox.open().and_then(|mut db| {
            let account = store::get_account(&db, &account_bg)?;
            remote::refresh_other_folders(&mut db, &account, &remote::unlock(&account.id)?)
        });
        if result.is_ok() {
            let _ = app.emit_to("main", "sumi-folders-refreshed", &account_bg);
        }
    });
    Ok(())
}

#[derive(serde::Serialize)]
struct MessageFlags {
    id: String,
    unread: bool,
    starred: bool,
}

#[tauri::command]
async fn update_message(
    state: State<'_, Mailbox>,
    id: String,
    action: String,
) -> Result<Option<MessageFlags>> {
    state
        .dispatch(true, move |db| {
            let (mut message, origin) = store::message_and_remote(db, &id)?;
            let folder_change = matches!(action.as_str(), "archive" | "trash" | "inbox");
            match action.as_str() {
                "read" | "unread" | "star" => {}
                "archive" | "trash" | "inbox" if message.folder != "drafts" || origin.is_some() => {
                }
                _ => return Err("This action isn’t available for this message.".into()),
            }
            if let Some(origin) = &origin {
                let account = store::get_account(db, &message.account)?;
                remote::update(db, &account, origin, &message, &action)?;
                if folder_change {
                    return Ok(None);
                }
            }
            match action.as_str() {
                "read" => message.unread = false,
                "unread" => message.unread = true,
                "star" => message.starred = !message.starred,
                _ => message.folder = action,
            }
            store::update_message_fields(db, &message)?;
            Ok((!folder_change).then_some(MessageFlags {
                id,
                unread: message.unread,
                starred: message.starred,
            }))
        })
        .await
}

#[tauri::command]
async fn discard_draft(state: State<'_, Mailbox>, id: String) -> Result<()> {
    state
        .dispatch(true, move |db| {
            let cached = store::cached(db, &id)?;
            if cached.remote.is_some() || cached.message.folder != "drafts" {
                return Err("This draft can’t be discarded locally.".into());
            }
            db.execute("DELETE FROM messages WHERE id=?1", [&id])
                .map_err(store::db_error)?;
            Ok(())
        })
        .await
}

#[tauri::command]
async fn get_draft(state: State<'_, Mailbox>, id: String) -> Result<Draft> {
    state.dispatch(false, move |db| store::draft(db, &id)).await
}

fn valid_header(value: &str, max_bytes: usize) -> bool {
    value.len() <= max_bytes && !value.chars().any(char::is_control)
}

fn decode_files(draft: &Draft) -> Result<Vec<(String, Vec<u8>)>> {
    let count = draft.files.len();
    let encoded = draft
        .files
        .iter()
        .try_fold(0usize, |total, file| total.checked_add(file.content.len()));
    if count > 12 || encoded.is_none_or(|size| size > MAX_ATTACHMENT_BYTES.div_ceil(3) * 4 + 48) {
        return Err("Attach up to 12 files totaling 10 MB or less.".into());
    }
    let mut total = 0;
    draft
        .files
        .iter()
        .map(|file| {
            if !valid_header(&file.name, 240) || file.name.is_empty() {
                return Err("An attachment has an invalid filename.".into());
            }
            let bytes = STANDARD
                .decode(&file.content)
                .map_err(|_| "Couldn’t decode an attachment.")?;
            total += bytes.len();
            if total > MAX_ATTACHMENT_BYTES {
                return Err("Attachments exceed 10 MB.".into());
            }
            Ok((file.name.clone(), bytes))
        })
        .collect()
}

fn validate_draft(draft: &mut Draft) -> Result<Vec<(String, Vec<u8>)>> {
    if uuid::Uuid::parse_str(&draft.id).is_err()
        || !valid_header(&draft.to, 8192)
        || !valid_header(&draft.cc, 8192)
        || !valid_header(&draft.bcc, 8192)
        || !valid_header(&draft.subject, 2048)
        || !valid_header(&draft.in_reply_to, 998)
        || draft.body.len() > 2 * 1024 * 1024
        || draft.html.len() > mail_html::MAX_HTML_BYTES
    {
        return Err("One or more fields are too long or contain invalid characters.".into());
    }
    if !draft.html.is_empty() {
        draft.html = mail_html::clean_outgoing(&draft.html);
    }
    decode_files(draft)
}

fn draft_entry(
    db: &Connection,
    draft: &Draft,
    files: &[(String, Vec<u8>)],
) -> Result<(Message, Option<Account>)> {
    let account = if draft.account == DEMO {
        None
    } else {
        Some(store::get_account(db, &draft.account)?)
    };
    let (sender, address) = account
        .as_ref()
        .map(|item| (item.name.clone(), item.email.clone()))
        .unwrap_or_else(|| ("Hana Mori".into(), "hana@example.com".into()));
    Ok((
        Message {
            id: draft.id.clone(),
            account: draft.account.clone(),
            folder: "drafts".into(),
            sender,
            address,
            subject: draft.subject.clone(),
            body: draft.body.clone(),
            to: draft.to.clone(),
            cc: draft.cc.clone(),
            bcc: draft.bcc.clone(),
            recipient_names: Default::default(),
            date: Utc::now().to_rfc3339(),
            unread: false,
            starred: false,
            label: String::new(),
            reply_to: String::new(),
            message_id: String::new(),
            html_version: mail_html::CACHE_VERSION,
            in_reply_to: draft.in_reply_to.clone(),
            attachments: files
                .iter()
                .map(|(name, bytes)| Attachment {
                    name: name.clone(),
                    size: bytes.len(),
                })
                .collect(),
        },
        account,
    ))
}

#[tauri::command]
async fn save_draft(state: State<'_, Mailbox>, mut draft: Draft) -> Result<()> {
    state
        .dispatch(true, move |db| {
            let files = validate_draft(&mut draft)?;
            let (message, _) = draft_entry(db, &draft, &files)?;
            let tx = db.transaction().map_err(store::db_error)?;
            store::write_draft(&tx, &draft, &message)?;
            tx.commit().map_err(store::db_error)
        })
        .await
}

#[tauri::command]
async fn send_message(state: State<'_, Mailbox>, mut draft: Draft) -> Result<Option<String>> {
    state.dispatch(true, move |db| {
        let files = validate_draft(&mut draft)?;
        let (mut message, account) = draft_entry(db, &draft, &files)?;
        let email = remote::build_email(&draft, message.sender.clone(), &message.address, &files)?;
        let raw = email.formatted();
        let password = account.as_ref().map(|item| remote::unlock(&item.id)).transpose()?;
        let transport = match (&account, &password) {
            (Some(account), Some(password)) => Some(remote::smtp(account, password)?),
            _ => None,
        };
        let delivery = db.query_row("SELECT state FROM deliveries WHERE id=?1", [&draft.id], |row| row.get::<_, String>(0))
            .optional().map_err(store::db_error)?;
        if delivery.is_some() {
            return Err("A delivery was already attempted for this draft. Check Sent on your provider before sending another copy.".into());
        }
        let tx = db.transaction().map_err(store::db_error)?;
        store::write_draft(&tx, &draft, &message)?;
        tx.execute("INSERT INTO deliveries VALUES (?1, ?2, 'attempted')", params![draft.id, draft.account])
            .map_err(store::db_error)?;
        tx.commit().map_err(store::db_error)?;
        if let Some(transport) = &transport {
            if let Err(error) = transport.send(&email) {
                if error.is_permanent() || error.is_transient() {
                    db.execute("DELETE FROM deliveries WHERE id=?1", [&draft.id]).map_err(store::db_error)?;
                    return Err("The outgoing server rejected the message. Your draft was saved.".into());
                }
                return Err("Delivery couldn’t be confirmed. Your draft was saved. Check your provider before sending another copy.".into());
            }
        }
        message.folder = "sent".into();
        message.message_id = format!("{}@mailo.local", draft.id);
        let mut tx = db.transaction().map_err(store::db_error)?;
        let raw_for_cache = (!files.is_empty()).then_some(raw.as_slice());
        store::upsert(&tx, &message, None, raw_for_cache).map_err(store::db_error)?;
        tx.execute("DELETE FROM drafts WHERE id=?1", [&draft.id]).map_err(store::db_error)?;
        tx.execute("UPDATE deliveries SET state='accepted' WHERE id=?1", [&draft.id]).map_err(store::db_error)?;
        let contacts_saved = (|| {
            let savepoint = tx.savepoint().map_err(store::db_error)?;
            contacts::record_sent(&savepoint, &draft)?;
            savepoint.commit().map_err(store::db_error)
        })().is_ok();
        tx.commit().map_err(store::db_error)?;
        if let (Some(account), Some(password)) = (&account, &password) {
            if remote::sent_copy(account, password, &raw, &message.message_id).is_err() {
                return Ok(Some(if contacts_saved {
                    "Message sent. The Sent copy is available on this device.".into()
                } else {
                    "Message sent. The Sent copy is local, and contacts couldn’t be saved.".into()
                }));
            }
        }
        Ok((!contacts_saved).then(|| "Message sent. Recipients couldn’t be saved to Contacts.".into()))
    }).await
}

fn safe_name(name: &str) -> String {
    let mut value: String = name
        .chars()
        .map(|ch| {
            if ch.is_alphanumeric() || matches!(ch, '.' | '-' | '_' | ' ') {
                ch
            } else {
                '_'
            }
        })
        .take(48)
        .collect();
    value = value.trim_matches(['.', ' ']).to_owned();
    if value.is_empty() {
        "attachment".into()
    } else {
        value
    }
}

#[cfg(any(not(target_os = "android"), test))]
fn save_download(directory: &Path, name: &str, bytes: &[u8]) -> Result<String> {
    std::fs::create_dir_all(directory).map_err(|_| "Couldn’t open the Downloads folder.")?;
    let name = safe_name(name);
    let path = Path::new(&name);
    let stem = path
        .file_stem()
        .and_then(|part| part.to_str())
        .unwrap_or("attachment");
    let extension = path
        .extension()
        .and_then(|part| part.to_str())
        .map(|part| format!(".{part}"))
        .unwrap_or_default();
    for index in 0..100 {
        let filename = if index == 0 {
            name.clone()
        } else {
            format!("{stem} ({index}){extension}")
        };
        let output = directory.join(&filename);
        match OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&output)
        {
            Ok(mut file) => {
                if file.write_all(bytes).is_err() {
                    drop(file);
                    let _ = std::fs::remove_file(output);
                    return Err("Couldn’t save the attachment.".into());
                }
                return Ok(filename);
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(_) => return Err("Couldn’t save the attachment in Downloads.".into()),
        }
    }
    Err("Too many downloads already use this filename.".into())
}

fn attachment_contents(db: &Connection, id: &str, index: usize) -> Result<(String, Vec<u8>)> {
    let cached = store::cached(db, id)?;
    let attachment = cached
        .message
        .attachments
        .get(index)
        .ok_or("Attachment is unavailable.")?;
    let contents = if cached.message.id == "garden" && index == 0 {
        include_bytes!("../../src/assets/courtyard.jpg").to_vec()
    } else if cached.message.folder == "drafts" && cached.remote.is_none() {
        decode_files(&store::draft(db, id)?)?
            .into_iter()
            .nth(index)
            .map(|(_, contents)| contents)
            .ok_or("Attachment is unavailable.")?
    } else {
        cached
            .raw
            .as_deref()
            .and_then(|raw| remote::attachment(raw, index))
            .ok_or("The attachment isn’t available in the local mailbox.")?
    };
    Ok((attachment.name.clone(), contents))
}

#[tauri::command]
async fn download_attachment(
    app: tauri::AppHandle,
    state: State<'_, Mailbox>,
    id: String,
    index: usize,
) -> Result<String> {
    #[cfg(target_os = "android")]
    {
        let cache = opened_attachment_cache(&app)?;
        return state
            .dispatch(false, move |db| {
                let (name, contents) = attachment_contents(db, &id, index)?;
                let name = safe_name(&name);
                let (folder, path) = cache_attachment(&cache, &name, &contents)?;
                let saved = android::save_attachment(&path);
                drop(folder);
                saved
            })
            .await;
    }
    #[cfg(not(target_os = "android"))]
    {
        let download = app
            .path()
            .download_dir()
            .map_err(|_| "Couldn’t locate your Downloads folder.")?;
        state
            .dispatch(false, move |db| {
                let (name, contents) = attachment_contents(db, &id, index)?;
                save_download(&download, &name, &contents)
            })
            .await
    }
}

fn opened_attachment_name(name: &str, contents: &[u8]) -> Result<String> {
    let path = Path::new(name);
    let extension = path
        .extension()
        .and_then(|part| part.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let allowed = matches!(
        extension.as_str(),
        "pdf"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "bmp"
            | "tif"
            | "tiff"
            | "heic"
            | "avif"
            | "txt"
            | "md"
            | "csv"
            | "tsv"
            | "rtf"
            | "doc"
            | "docx"
            | "xls"
            | "xlsx"
            | "ppt"
            | "pptx"
            | "odt"
            | "ods"
            | "odp"
            | "zip"
            | "7z"
            | "mp3"
            | "wav"
            | "ogg"
            | "flac"
            | "m4a"
            | "mp4"
            | "webm"
            | "mov"
    );
    let header = contents.strip_prefix(b"\xef\xbb\xbf").unwrap_or(contents);
    if !allowed
        || [b"#!".as_slice(), b"\x7fELF", b"MZ", b"[Desktop Entry]"]
            .iter()
            .any(|prefix| header.starts_with(prefix))
    {
        return Err("Use Download for this attachment type.".into());
    }
    let stem = path
        .file_stem()
        .and_then(|part| part.to_str())
        .unwrap_or_default();
    Ok(format!("{}.{extension}", safe_name(stem)))
}

fn prune_opened_attachments(cache: &Path) {
    let Ok(entries) = std::fs::read_dir(cache) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with("open-")
            && entry.file_type().is_ok_and(|kind| kind.is_dir())
            && entry
                .metadata()
                .and_then(|info| info.modified())
                .is_ok_and(|date| {
                    date.elapsed()
                        .is_ok_and(|age| age > Duration::from_secs(604_800))
                })
        {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[tauri::command]
async fn open_attachment(
    app: tauri::AppHandle,
    state: State<'_, Mailbox>,
    id: String,
    index: usize,
) -> Result<()> {
    let cache = opened_attachment_cache(&app)?;
    state
        .dispatch(false, move |db| {
            let (name, contents) = attachment_contents(db, &id, index)?;
            let name = opened_attachment_name(&name, &contents)?;
            let (folder, path) = cache_attachment(&cache, &name, &contents)?;
            #[cfg(target_os = "android")]
            android::open_attachment(&path)?;
            #[cfg(not(target_os = "android"))]
            tauri_plugin_opener::open_path(&path, None::<&str>).map_err(|_| {
                "Couldn’t open this attachment. Check your default app or use Download."
            })?;
            let _cached_copy = folder.keep();
            Ok(())
        })
        .await
}

fn opened_attachment_cache(app: &tauri::AppHandle) -> Result<PathBuf> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|_| "Couldn’t locate the attachment cache.")?
        .join("opened-attachments"))
}

fn cache_attachment(
    cache: &Path,
    name: &str,
    contents: &[u8],
) -> Result<(tempfile::TempDir, PathBuf)> {
    prepare_directory(cache).map_err(|_| "Couldn’t open the attachment cache.")?;
    prune_opened_attachments(cache);
    let folder = tempfile::Builder::new()
        .prefix("open-")
        .tempdir_in(cache)
        .map_err(|_| "Couldn’t prepare this attachment.")?;
    let path = folder.path().join(name);
    let mut file = prepare_file(&path).map_err(|_| "Couldn’t prepare this attachment.")?;
    file.write_all(contents)
        .map_err(|_| "Couldn’t prepare this attachment.")?;
    Ok((folder, path))
}

fn prepare_directory(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(path)
    }
}

fn prepare_file(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn domain_logo_monitor(
    mailbox: Mailbox,
    app: tauri::AppHandle,
    requests: std::sync::mpsc::Receiver<()>,
) {
    std::thread::spawn(move || {
        use std::{collections::HashMap, time::Instant};

        let mut recent = HashMap::<String, (Instant, Vec<String>)>::new();
        loop {
            let mut more = false;
            if let Ok(db) = mailbox.open() {
                let accounts = domain_logos::enabled_accounts(&db).unwrap_or_default();
                recent.retain(|account, _| accounts.contains(account));
                for account in accounts {
                    if recent
                        .get(&account)
                        .is_none_or(|(loaded, _)| loaded.elapsed() >= Duration::from_secs(180))
                    {
                        if let Ok(updated) = domain_logos::recent_domains(&db, &account) {
                            recent.insert(account.clone(), (Instant::now(), updated));
                        }
                    }
                    let Some((_, domains)) = recent.get(&account) else {
                        continue;
                    };
                    if let Ok((changed, pending)) = domain_logos::refresh(&db, &account, domains) {
                        if changed {
                            let _ = app.emit_to("main", "sumi-domain-logos-refreshed", &account);
                        }
                        more |= pending;
                    }
                }
            }
            match requests.recv_timeout(Duration::from_secs(if more { 1 } else { 15 })) {
                Ok(()) => recent.clear(),
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => (),
            }
        }
    });
}

fn inbox_monitor(mailbox: Mailbox, app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(180));
        let accounts = mailbox
            .open()
            .and_then(|db| store::accounts(&db))
            .unwrap_or_default();
        for account in accounts {
            if mailbox.user_waiting.load(std::sync::atomic::Ordering::Acquire) > 0 {
                break;
            }
            let Ok(_guard) = mailbox.network.try_lock() else {
                break;
            };
            let result = mailbox.open().and_then(|mut db| {
                let account = store::get_account(&db, &account.id)?;
                let password = remote::unlock(&account.id)?;
                remote::refresh_inbox(&mut db, &account, &password)
            });
            if result.is_ok() {
                let _ = app.emit_to("main", "sumi-inbox-refreshed", &account.id);
            }
        }
    });
}

fn backfill(mailbox: Mailbox) {
    std::thread::spawn(move || {
        use std::{collections::HashMap, time::Instant};

        let mut discovered = HashMap::<String, (Instant, Vec<String>)>::new();
        let mut next_fetch = HashMap::<(String, String), Instant>::new();
        let mut offset = 0usize;
        std::thread::sleep(Duration::from_secs(8));
        loop {
            let accounts = mailbox
                .open()
                .and_then(|db| store::accounts(&db))
                .unwrap_or_default();
            if let Some(account) = accounts.iter().find(|account| {
                discovered
                    .get(&account.id)
                    .is_none_or(|(expires, _)| Instant::now() >= *expires)
            }) {
                if let Ok(_guard) = mailbox.network.try_lock() {
                    let result = remote::unlock(&account.id)
                        .and_then(|password| remote::history_folders(account, &password));
                    let lifetime = Duration::from_secs(if result.is_ok() { 1800 } else { 90 });
                    let previous = discovered
                        .remove(&account.id)
                        .map(|(_, folders)| folders)
                        .unwrap_or_default();
                    discovered.insert(
                        account.id.clone(),
                        (Instant::now() + lifetime, result.unwrap_or(previous)),
                    );
                }
            }
            let jobs: Vec<_> = accounts
                .iter()
                .flat_map(|account| {
                    discovered
                        .get(&account.id)
                        .into_iter()
                        .flat_map(|(_, folders)| folders)
                        .map(move |folder| (account, folder))
                })
                .collect();
            for step in 0..jobs.len() {
                let index = (offset + step) % jobs.len();
                let (account, folder) = jobs[index];
                let key = (account.id.clone(), folder.clone());
                if next_fetch
                    .get(&key)
                    .is_some_and(|time| Instant::now() < *time)
                {
                    continue;
                }
                if mailbox.user_waiting.load(std::sync::atomic::Ordering::Acquire) > 0 {
                    break;
                }
                let Ok(_guard) = mailbox.network.try_lock() else {
                    break;
                };
                let result = mailbox.open().and_then(|mut db| {
                    store::get_account(&db, &account.id)?;
                    let password = remote::unlock(&account.id)?;
                    remote::load_older(&mut db, account, &password, folder, 4)
                });
                match result {
                    Ok(page) if !page.more => {
                        next_fetch.insert(key, Instant::now() + Duration::from_secs(900));
                    }
                    Ok(_) => {
                        next_fetch.remove(&key);
                    }
                    Err(_) => {
                        next_fetch.insert(key, Instant::now() + Duration::from_secs(90));
                    }
                }
                offset = (index + 1) % jobs.len();
                break;
            }
            std::thread::sleep(Duration::from_secs(2));
        }
    });
}

#[cfg(desktop)]
const TRAY_ID: &str = "sumi";

#[cfg(desktop)]
fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn remember_window_size(app: &tauri::AppHandle) {
    use tauri_plugin_window_state::{AppHandleExt, StateFlags};
    let _ = app.save_window_state(StateFlags::SIZE | StateFlags::MAXIMIZED);
}

#[cfg(desktop)]
fn toggle_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
            #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
            remember_window_size(app);
            let _ = window.hide();
        } else {
            show_main(app);
        }
    }
}

#[cfg(desktop)]
fn install_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let open = MenuItem::with_id(app, "tray-open", "Open Sumi", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", "Quit Sumi", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Sumi")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-open" => show_main(app),
            "tray-quit" => {
                show_main(app);
                if app.emit_to("main", "sumi-tray-quit", ()).is_err() {
                    show_main(app);
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                toggle_main(tray.app_handle());
            }
        });
    if let Ok(image) = image::load_from_memory(include_bytes!("../icons/tray.png")) {
        let image = image.into_rgba8();
        let (width, height) = image.dimensions();
        tray = tray.icon(tauri::image::Image::new_owned(
            image.into_raw(),
            width,
            height,
        ));
    }
    tray.build(app)?;
    Ok(())
}

#[tauri::command]
fn quit_sumi(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    use tauri_plugin_window_state::StateFlags;

    let builder = plugins::register(tauri::Builder::default()).plugin(
        tauri_plugin_opener::Builder::new()
            .open_js_links_on_click(false)
            .build(),
    );
    #[cfg(target_os = "android")]
    let builder = builder.plugin(android::init());
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    let builder = builder.plugin(
        tauri_plugin_window_state::Builder::default()
            .with_state_flags(StateFlags::SIZE | StateFlags::MAXIMIZED)
            .build(),
    );
    builder
        .setup(|app| {
            #[cfg(target_os = "android")]
            credentials::initialize()?;
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                window.with_webview(|webview| {
                    use webkit2gtk::{SettingsExt, WebViewExt};
                    if let Some(settings) = webview.inner().settings() {
                        settings.set_enable_smooth_scrolling(false);
                    }
                })?;
            }
            let directory = app.path().app_data_dir()?;
            prepare_directory(&directory)?;
            let path = directory.join("mailo.sqlite3");
            match prepare_file(&path) {
                Ok(_) => {}
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
            let mut db = Connection::open(&path)?;
            store::initialize(&mut db)?;
            plugins::initialize(&db)?;
            let (logo_wake, logo_requests) = std::sync::mpsc::sync_channel(1);
            let mailbox = Mailbox {
                logo_wake,
                path,
                network: Arc::new(Mutex::new(())),
                user_waiting: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            };
            app.manage(mailbox.clone());
            #[cfg(target_os = "android")]
            {
                let mailbox = mailbox.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(3));
                    if let Ok(db) = mailbox.open() {
                        notifications::resume_background_sync(&db);
                    }
                });
            }
            inbox_monitor(mailbox.clone(), app.handle().clone());
            domain_logo_monitor(mailbox.clone(), app.handle().clone(), logo_requests);
            backfill(mailbox);
            #[cfg(desktop)]
            if let (Some(window), Ok(image)) = (
                app.get_webview_window("main"),
                image::load_from_memory(include_bytes!("../icons/icon.png")),
            ) {
                let image = image.into_rgba8();
                let (width, height) = image.dimensions();
                let _ = window.set_icon(tauri::image::Image::new_owned(image.into_raw(), width, height));
            }
            #[cfg(desktop)]
            if let Err(error) = install_tray(app) {
                eprintln!("Sumi couldn’t install the system tray icon: {error}");
            }
            Ok(())
        })
        .on_window_event(|_window, _event| {
            #[cfg(desktop)]
            let (window, event) = (_window, _event);
            #[cfg(desktop)]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" && window.app_handle().tray_by_id(TRAY_ID).is_some() {
                    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
                    remember_window_size(window.app_handle());
                    if window.hide().is_ok() {
                        api.prevent_close();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "android")]
            android::background_android,
            #[cfg(target_os = "android")]
            android::check_android_update,
            #[cfg(target_os = "android")]
            android::install_android_update,
            notifications::notification_settings,
            notifications::set_mail_notifications,
            notifications::test_system_notification,
            plugins::workspace_plugins,
            plugins::bundled_agenda,
            plugins::workspace_agenda_week,
            plugins::change_workspace_agenda_task,
            plugins::install_workspace_plugin,
            plugins::enable_workspace_plugin,
            plugins::remove_workspace_plugin,
            plugins::read_workspace_plugin_state,
            plugins::write_workspace_plugin_state,
            #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
            updater::linux_updates_supported,
            #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
            updater::check_linux_update,
            #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
            updater::install_linux_update,
            quit_sumi,
            list_accounts,
            calendar_settings,
            list_calendar_accounts,
            connect_calendar,
            connect_google_calendar,
            disconnect_calendar,
            list_calendars,
            calendar_events,
            save_calendar_event,
            delete_calendar_event,
            calendar_event_series,
            list_contacts,
            save_contact,
            remove_contact,
            set_auto_save_contacts,
            suggest_recipients,
            get_assistant_settings,
            get_codex_connection,
            save_assistant_settings,
            ask_mail_assistant,
            read_mail_assistant,
            clear_assistant_inbox,
            move_selected_messages,
            has_connected_account,
            list_messages,
            list_avatars,
            set_contact_photo,
            get_domain_logo_preferences,
            set_domain_logo_preferences,
            get_bimi_receiver,
            set_bimi_receiver,
            get_message_html,
            set_sender_image_preference,
            load_email_image,
            open_email_link,
            connect_account,
            remove_account,
            sync_account,
            load_older_mail,
            search_cached_mail,
            update_message,
            discard_draft,
            get_draft,
            save_draft,
            send_message,
            download_attachment,
            open_attachment,
        ])
        .run(tauri::generate_context!())
        .expect("start Sumi");
}

#[cfg(test)]
mod move_tests {
    use super::*;
    use store::{MoveDestination, MoveSelection};

    #[test]
    fn validates_the_entire_selection_before_moving_only_requested_local_messages() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&mut db).unwrap();
        let request = |id: &str, folder: &str| MoveSelection {
            id: id.into(),
            folder: folder.into(),
        };
        let inbox = store::list(&db, DEMO)
            .unwrap()
            .into_iter()
            .filter(|message| message.folder == "inbox")
            .collect::<Vec<_>>();
        let first = &inbox[0].id;
        let second = &inbox[1].id;
        let third = &inbox[2].id;
        let stale = vec![request(first, "inbox"), request(second, "sent")];
        assert!(move_selected(&mut db, DEMO, stale, MoveDestination::Trash).is_err());
        assert_eq!(
            store::message_and_remote(&db, first).unwrap().0.folder,
            "inbox"
        );
        let selection = vec![request(first, "inbox"), request(second, "inbox")];
        let result = move_selected(&mut db, DEMO, selection, MoveDestination::Archive).unwrap();
        assert_eq!(result.moved, [first.clone(), second.clone()]);
        assert_eq!(
            store::message_and_remote(&db, first).unwrap().0.folder,
            "archive"
        );
        assert_eq!(
            store::message_and_remote(&db, second).unwrap().0.folder,
            "archive"
        );
        assert_eq!(
            store::message_and_remote(&db, third).unwrap().0.folder,
            "inbox"
        );
    }
}

#[cfg(test)]
mod attachment_open_tests {
    use super::*;

    #[test]
    fn opening_retains_the_extension_and_rejects_launchers() {
        let long_name = format!("{}.PDF", "document".repeat(12));
        let name = opened_attachment_name(&long_name, b"%PDF-1.7").unwrap();
        assert!(name.ends_with(".pdf"));
        assert!(opened_attachment_name("Setup.desktop", b"[Desktop Entry]").is_err());
        assert!(opened_attachment_name("Setup.txt", b"#!/bin/sh").is_err());
        assert!(opened_attachment_name("Setup.pdf", b"\x7fELF").is_err());
    }

    #[test]
    fn opening_and_downloading_can_read_the_same_sample_attachment() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&mut db).unwrap();
        let (name, contents) = attachment_contents(&db, "garden", 0).unwrap();
        assert!(opened_attachment_name(&name, &contents)
            .unwrap()
            .ends_with(".jpg"));
        assert!(contents.starts_with(&[0xff, 0xd8]));
        assert!(attachment_contents(&db, "garden", 1).is_err());
    }
}
