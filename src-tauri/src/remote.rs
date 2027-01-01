use crate::{
    credentials,
    store::{self, Account, Attachment, Draft, Message, Remote, Result},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::Utc;
use imap::types::{Fetch, Flag, NameAttribute};
use lettre::message::{header::ContentType, Mailbox, MultiPart, SinglePart};
use lettre::transport::smtp::authentication::Credentials;
use lettre::SmtpTransport;
use mail_parser::{MessageParser, MimeHeaders};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(not(target_os = "android"))]
type ImapStream = native_tls::TlsStream<TcpStream>;
#[cfg(target_os = "android")]
type ImapStream = rustls::StreamOwned<rustls::ClientConnection, TcpStream>;
type Session = imap::Session<ImapStream>;
const WINDOW: u32 = 50;
const MAX_MESSAGE: u32 = 16 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(12);
const FOLDER_CACHE_TTL: Duration = Duration::from_secs(30 * 60);

fn session_pool() -> &'static Mutex<HashMap<String, Session>> {
    static POOL: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn folder_cache() -> &'static Mutex<HashMap<String, (Instant, BTreeMap<String, String>)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, BTreeMap<String, String>)>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn invalidate_folder_cache(account_id: &str) {
    if let Ok(mut cache) = folder_cache().lock() {
        cache.remove(account_id);
    }
}

fn cached_folder_names(session: &mut Session, account_id: &str) -> Result<BTreeMap<String, String>> {
    if let Ok(cache) = folder_cache().lock() {
        if let Some((expires, map)) = cache.get(account_id) {
            if Instant::now() < *expires {
                return Ok(map.clone());
            }
        }
    }
    let map = folder_names(session)?;
    if let Ok(mut cache) = folder_cache().lock() {
        cache.insert(account_id.to_owned(), (Instant::now() + FOLDER_CACHE_TTL, map.clone()));
    }
    Ok(map)
}

fn with_session<T>(
    account: &Account,
    password: &str,
    mut op: impl FnMut(&mut Session) -> Result<T>,
) -> Result<T> {
    let pooled = session_pool()
        .lock()
        .ok()
        .and_then(|mut pool| pool.remove(&account.id));
    let had_pooled = pooled.is_some();
    let mut session = match pooled {
        Some(session) => session,
        None => login(account, password)?,
    };
    match op(&mut session) {
        Ok(value) => {
            if let Ok(mut pool) = session_pool().lock() {
                pool.insert(account.id.clone(), session);
            }
            Ok(value)
        }
        Err(_first_err) if had_pooled => {
            drop(session);
            let mut fresh = login(account, password)?;
            let value = op(&mut fresh)?;
            if let Ok(mut pool) = session_pool().lock() {
                pool.insert(account.id.clone(), fresh);
            }
            Ok(value)
        }
        Err(err) => Err(err),
    }
}
const IMAP_ERROR: &str =
    "The IMAP server couldn’t complete the request. Check the connection and try again.";

pub fn unlock(account: &str) -> Result<String> {
    key(account)?
        .get_password()
        .map_err(|_| "Unlock your system keychain to access this mailbox.".into())
}

pub fn key(account: &str) -> Result<credentials::Entry> {
    credentials::Entry::new("app.mailo.desktop", account)
        .map_err(|_| "Sumi couldn’t open your system keychain.".into())
}

fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() < 254
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label.as_bytes()[0].is_ascii_alphanumeric()
                && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

pub fn validate(account: &mut Account, password: &str) -> Result<()> {
    uuid::Uuid::parse_str(&account.id).map_err(|_| "Invalid account identifier.")?;
    account.name = account.name.trim().to_owned();
    account.email = account.email.trim().to_owned();
    account.username = account.username.trim().to_owned();
    account.smtp_username = account.smtp_username.trim().to_owned();
    if account.username.is_empty() {
        account.username.clone_from(&account.email);
    }
    account.imap_host = account.imap_host.trim().to_owned();
    account.smtp_host = account.smtp_host.trim().to_owned();
    if account.name.is_empty()
        || account.name.len() > 160
        || account.email.len() > 320
        || account.username.len() > 512
        || account.smtp_username.len() > 512
        || password.is_empty()
        || password.len() > 4096
        || [
            &account.name,
            &account.email,
            &account.username,
            &account.smtp_username,
        ]
        .iter()
        .any(|value| value.chars().any(char::is_control))
        || password.chars().any(char::is_control)
        || account.email.parse::<lettre::Address>().is_err()
        || !valid_host(&account.imap_host)
        || !valid_host(&account.smtp_host)
        || account.imap_port == 0
        || account.smtp_port == 0
        || !matches!(account.smtp_security.as_str(), "tls" | "starttls")
    {
        return Err("Check your email address, server names, ports, and credentials.".into());
    }
    Ok(())
}

#[cfg(not(target_os = "android"))]
fn secure_imap(host: &str, tcp: TcpStream) -> Result<ImapStream> {
    let tls = native_tls::TlsConnector::new()
        .map_err(|_| "Couldn’t initialize secure mail transport.")?;
    tls.connect(host, tcp)
        .map_err(|_| "Couldn’t establish a trusted TLS connection to IMAP.".into())
}

#[cfg(target_os = "android")]
fn secure_imap(host: &str, mut tcp: TcpStream) -> Result<ImapStream> {
    use std::sync::{Arc, OnceLock};
    static CONFIG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    let config = CONFIG.get_or_init(|| {
        let roots = rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        Arc::new(
            rustls::ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth(),
        )
    });
    let host = rustls::pki_types::ServerName::try_from(host.to_owned())
        .map_err(|_| "Invalid IMAP hostname.")?;
    let mut tls = rustls::ClientConnection::new(config.clone(), host)
        .map_err(|_| "Couldn’t initialize secure mail transport.")?;
    tls.complete_io(&mut tcp)
        .map_err(|_| "Couldn’t establish a trusted TLS connection to IMAP.")?;
    Ok(rustls::StreamOwned::new(tls, tcp))
}

pub fn login(account: &Account, password: &str) -> Result<Session> {
    let addresses = (account.imap_host.as_str(), account.imap_port)
        .to_socket_addrs()
        .map_err(|_| "The IMAP hostname could not be resolved.")?;
    let tcp = addresses
        .take(4)
        .find_map(|address| TcpStream::connect_timeout(&address, TIMEOUT).ok())
        .ok_or("Couldn’t connect to the IMAP server.")?;
    tcp.set_read_timeout(Some(TIMEOUT))
        .map_err(|_| IMAP_ERROR)?;
    tcp.set_write_timeout(Some(TIMEOUT))
        .map_err(|_| IMAP_ERROR)?;
    let stream = secure_imap(&account.imap_host, tcp)?;
    let mut client = imap::Client::new(stream);
    client.read_greeting().map_err(|_| IMAP_ERROR)?;
    client.login(&account.username, password).map_err(|_| {
        "IMAP sign-in failed. Check your username and password or app password.".into()
    })
}

pub fn smtp(account: &Account, password: &str) -> Result<SmtpTransport> {
    let builder = if account.smtp_security == "starttls" {
        SmtpTransport::starttls_relay(&account.smtp_host)
    } else {
        SmtpTransport::relay(&account.smtp_host)
    }
    .map_err(|_| "Couldn’t configure secure SMTP transport.")?;
    let username = if account.smtp_username.is_empty() {
        &account.username
    } else {
        &account.smtp_username
    };
    Ok(builder
        .port(account.smtp_port)
        .timeout(Some(TIMEOUT))
        .credentials(Credentials::new(username.clone(), password.into()))
        .build())
}

fn folder_names(session: &mut Session) -> Result<BTreeMap<String, String>> {
    let mut result = BTreeMap::from([("inbox".into(), "INBOX".into())]);
    let names = session.list(Some(""), Some("*")).map_err(|_| IMAP_ERROR)?;
    for folder in ["sent", "drafts", "archive", "trash"] {
        let special = format!("\\{folder}");
        let mut fallback = None;
        for mailbox in names.iter() {
            if mailbox.attributes().contains(&NameAttribute::NoSelect) {
                continue;
            }
            if mailbox.attributes().iter().any(|attribute| {
                matches!(attribute, NameAttribute::Custom(value) if value.eq_ignore_ascii_case(&special))
            }) {
                result.insert(folder.into(), mailbox.name().into());
                fallback = None;
                break;
            }
            let name = mailbox
                .delimiter()
                .and_then(|delimiter| mailbox.name().rsplit(delimiter).next())
                .unwrap_or(mailbox.name())
                .to_ascii_lowercase();
            if name == folder
                || matches!(
                    (folder, name.as_str()),
                    ("sent", "sent items" | "sent mail")
                        | ("trash", "deleted items" | "bin")
                        | ("archive", "all mail")
                )
            {
                fallback = Some(mailbox.name().to_owned());
            }
        }
        if let Some(name) = fallback {
            result.insert(folder.into(), name);
        }
    }
    Ok(result)
}

pub fn history_folders(account: &Account, password: &str) -> Result<Vec<String>> {
    let mut session = login(account, password)?;
    let named = folder_names(&mut session)?;
    let mut folders: Vec<_> = named.keys().cloned().collect();
    let mailboxes = session.list(Some(""), Some("*")).map_err(|_| IMAP_ERROR)?;
    for item in mailboxes.iter() {
        let name = item.name();
        if !item.attributes().contains(&NameAttribute::NoSelect)
            && !named.values().any(|known| known == name)
        {
            folders.push(format!("custom:{}", URL_SAFE_NO_PAD.encode(name)));
        }
    }
    let _ = session.logout();
    folders.sort_unstable();
    folders.dedup();
    Ok(folders)
}

fn addresses(value: Option<&mail_parser::Address<'_>>) -> String {
    value
        .into_iter()
        .flat_map(|group| group.iter())
        .filter_map(|item| item.address())
        .take(100)
        .collect::<Vec<_>>()
        .join(", ")
}

fn bounded(value: &str, chars: usize) -> String {
    value.chars().take(chars).collect()
}

fn sent_recipient_details(message: &mut Message, mail: &mail_parser::Message<'_>) {
    let bcc = addresses(mail.bcc());
    if !bcc.is_empty() {
        message.bcc = bcc;
    }
    message.recipient_names = [mail.to(), mail.cc(), mail.bcc()]
        .into_iter()
        .flatten()
        .flat_map(|group| group.iter())
        .take(300)
        .filter_map(|item| {
            Some((
                bounded(item.address()?, 400).to_lowercase(),
                bounded(item.name()?, 200),
            ))
        })
        .filter(|(_, name)| !name.is_empty() && !name.chars().any(char::is_control))
        .collect();
}

fn parse_message(
    raw: &[u8],
    mut message: Message,
    complete: bool,
) -> (Message, Option<crate::mail_html::FormattedMail>) {
    let mut html = None;
    message.html_version = crate::mail_html::CACHE_VERSION;
    if let Some(mail) = MessageParser::default().parse(raw) {
        let from = mail.from().and_then(|group| group.first());
        message.address = bounded(
            from.and_then(|item| item.address()).unwrap_or_default(),
            400,
        );
        message.sender = bounded(
            from.and_then(|item| item.name())
                .unwrap_or(&message.address),
            200,
        );
        message.to = addresses(mail.to());
        message.cc = addresses(mail.cc());
        if message.folder == "sent" {
            sent_recipient_details(&mut message, &mail);
        }
        message.reply_to = bounded(
            mail.reply_to()
                .and_then(|items| items.first())
                .and_then(|item| item.address())
                .unwrap_or_default(),
            400,
        );
        message.message_id = bounded(mail.message_id().unwrap_or_default(), 998);
        message.subject = bounded(mail.subject().unwrap_or_default(), 998);
        message.in_reply_to = bounded(mail.in_reply_to().as_text().unwrap_or_default(), 998);
        if complete {
            message.body = bounded(&mail.body_text(0).unwrap_or_default(), 120_000);
            if let Some(part) = mail.html_part(0).filter(|part| part.is_text_html()) {
                html = part
                    .text_contents()
                    .and_then(|body| crate::mail_html::from_message(body, &mail));
            }
            message.attachments = mail
                .attachments()
                .take(100)
                .enumerate()
                .map(|(index, part)| Attachment {
                    name: bounded(
                        part.attachment_name()
                            .map(str::to_owned)
                            .unwrap_or_else(|| format!("Attachment {}", index + 1))
                            .as_str(),
                        140,
                    ),
                    size: part.contents().len(),
                })
                .collect();
        }
    }
    (message, html)
}

fn new_message(id: String, account: &Account, folder: &str, item: &Fetch) -> Message {
    Message {
        id,
        account: account.id.clone(),
        folder: folder.into(),
        sender: String::new(),
        address: String::new(),
        to: String::new(),
        cc: String::new(),
        bcc: String::new(),
        recipient_names: HashMap::new(),
        subject: String::new(),
        body: String::new(),
        date: item
            .internal_date()
            .map(|date| date.to_rfc3339())
            .unwrap_or_else(|| Utc::now().to_rfc3339()),
        unread: !item.flags().contains(&Flag::Seen),
        starred: item.flags().contains(&Flag::Flagged),
        label: String::new(),
        reply_to: String::new(),
        message_id: String::new(),
        in_reply_to: String::new(),
        attachments: Vec::new(),
        html_version: 0,
    }
}

fn sync_folder(
    db: &mut Connection,
    session: &mut imap::Session<impl std::io::Read + std::io::Write>,
    account: &Account,
    folder: &str,
    name: &str,
) -> Result<()> {
    let selected = session.examine(name).map_err(|_| IMAP_ERROR)?;
    let validity = selected
        .uid_validity
        .ok_or("The server returned a mailbox without a stable identity.")?;
    let bimi_receiver = if matches!(folder, "inbox" | "archive") {
        store::bimi_receiver(db, &account.id)?
    } else {
        None
    };
    let mut seen = HashSet::new();
    let mut arrivals = Vec::new();
    let mut first_uid = None;
    if selected.exists > 0 {
        let sequence = format!(
            "{}:{}",
            selected.exists.saturating_sub(WINDOW - 1).max(1),
            selected.exists
        );
        let mailbox_key = URL_SAFE_NO_PAD.encode(name);
        let summary = session
            .fetch(sequence, "(UID FLAGS)")
            .map_err(|_| IMAP_ERROR)?;
        first_uid = summary.iter().filter_map(|item| item.uid).min();

        let mut need_uids = Vec::new();
        let mut flag_updates = Vec::new();
        for item in summary
            .iter()
            .filter(|item| !item.flags().contains(&Flag::Deleted))
        {
            let Some(uid) = item.uid else { continue };
            let unread = !item.flags().contains(&Flag::Seen);
            let starred = item.flags().contains(&Flag::Flagged);
            if folder == "inbox" {
                arrivals.push((uid, unread));
            }
            let id = format!("{}:{folder}:{mailbox_key}:{validity}:{uid}", account.id);
            let existing = store::message_and_remote(db, &id)
                .ok()
                .map(|(message, _)| message);
            let up_to_date = existing.as_ref().is_some_and(|message| {
                message.html_version == crate::mail_html::CACHE_VERSION
                    && !(folder == "sent" && message.recipient_names.is_empty())
            });
            let needs_bimi = bimi_receiver.is_some()
                && !db
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM bimi_indicators WHERE id=?1)",
                        [&id],
                        |row| row.get::<_, bool>(0),
                    )
                    .unwrap_or(true);
            if up_to_date && !needs_bimi {
                let mut message = existing.expect("checked existing message");
                if message.unread != unread || message.starred != starred {
                    message.unread = unread;
                    message.starred = starred;
                    let remote = Remote {
                        mailbox: name.into(),
                        validity,
                        uid,
                    };
                    flag_updates.push((id.clone(), store::encode(&message), store::encode(&remote)));
                }
                seen.insert(id);
            } else {
                need_uids.push(uid);
            }
        }

        if !flag_updates.is_empty() {
            let tx = db.transaction().map_err(store::db_error)?;
            for (id, json, remote) in flag_updates {
                tx.execute(
                    "UPDATE messages SET json=?2, remote=?3 WHERE id=?1",
                    params![id, json, remote],
                )
                .map_err(store::db_error)?;
            }
            tx.commit().map_err(store::db_error)?;
        }

        if !need_uids.is_empty() {
            let uid_set = need_uids
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(",");
            let messages = session
                .uid_fetch(
                    uid_set,
                    "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER])",
                )
                .map_err(|_| IMAP_ERROR)?;
            let live: Vec<&Fetch> = messages
                .iter()
                .filter(|item| !item.flags().contains(&Flag::Deleted))
                .collect();
            let mut bodies =
                prefetch_bodies(db, session, account, folder, name, validity, &live);
            for item in live {
                let Some(uid) = item.uid else { continue };
                let id = cache_fetch(
                    db,
                    session,
                    account,
                    folder,
                    name,
                    validity,
                    item,
                    uid,
                    bimi_receiver.as_deref(),
                    &mut bodies,
                )?;
                seen.insert(id);
            }
        }
    }
    let tx = db.transaction().map_err(store::db_error)?;
    let candidates = {
        let mut statement = tx.prepare(
            "SELECT id FROM messages WHERE account=?1 AND folder=?2 AND remote IS NOT NULL
             AND (?3<=?7 OR json_extract(remote, '$.validity')<>?4 OR json_extract(remote, '$.mailbox')<>?5
                OR json_extract(remote, '$.uid')>=?6)"
        ).map_err(store::db_error)?;
        let rows = statement
            .query_map(
                params![
                    account.id,
                    folder,
                    selected.exists,
                    validity,
                    name,
                    first_uid,
                    WINDOW
                ],
                |row| row.get::<_, String>(0),
            )
            .map_err(store::db_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(store::db_error)?
    };
    for id in candidates.iter().filter(|id| !seen.contains(*id)) {
        tx.execute("DELETE FROM messages WHERE id=?1", [id])
            .map_err(store::db_error)?;
    }
    let count = if folder == "inbox" {
        crate::notifications::count_arrivals(&tx, &account.id, name, validity, &arrivals)?
    } else {
        0
    };
    tx.commit().map_err(store::db_error)?;
    crate::notifications::new_mail(db, count);
    Ok(())
}

/// Downloads the bodies of every message that still needs one in a few batched round trips,
/// instead of one request per message. Failures fall back to the per-message fetch.
fn prefetch_bodies(
    db: &Connection,
    session: &mut imap::Session<impl std::io::Read + std::io::Write>,
    account: &Account,
    folder: &str,
    name: &str,
    validity: u32,
    items: &[&Fetch],
) -> HashMap<u32, Vec<u8>> {
    const BATCH_COUNT: usize = 8;
    const BATCH_BYTES: u64 = 3 * 1024 * 1024;
    let mailbox_key = URL_SAFE_NO_PAD.encode(name);
    let mut wanted = Vec::new();
    for item in items {
        let (Some(uid), Some(size)) = (item.uid, item.size) else { continue };
        if size > MAX_MESSAGE {
            continue;
        }
        let id = format!("{}:{folder}:{mailbox_key}:{validity}:{uid}", account.id);
        let current = store::message_and_remote(db, &id)
            .is_ok_and(|(message, _)| message.html_version == crate::mail_html::CACHE_VERSION);
        if current || store::cached(db, &id).is_ok_and(|cached| cached.raw.is_some()) {
            continue;
        }
        wanted.push((uid, size));
    }
    let mut bodies = HashMap::new();
    let mut start = 0;
    while start < wanted.len() {
        let mut end = start;
        let mut bytes = 0u64;
        while end < wanted.len() && end - start < BATCH_COUNT && (end == start || bytes + u64::from(wanted[end].1) <= BATCH_BYTES) {
            bytes += u64::from(wanted[end].1);
            end += 1;
        }
        let set = wanted[start..end].iter().map(|(uid, _)| uid.to_string()).collect::<Vec<_>>().join(",");
        if let Ok(result) = session.uid_fetch(set, format!("(UID BODY.PEEK[]<0.{MAX_MESSAGE}>)")) {
            for part in result.iter() {
                if let (Some(uid), Some(body)) = (part.uid, part.body()) {
                    bodies.insert(uid, body.to_vec());
                }
            }
        }
        start = end;
    }
    bodies
}

#[allow(clippy::too_many_arguments)]
fn cache_fetch(
    db: &mut Connection,
    session: &mut imap::Session<impl std::io::Read + std::io::Write>,
    account: &Account,
    folder: &str,
    name: &str,
    validity: u32,
    item: &Fetch,
    uid: u32,
    bimi_receiver: Option<&str>,
    bodies: &mut HashMap<u32, Vec<u8>>,
) -> Result<String> {
    let mailbox_key = URL_SAFE_NO_PAD.encode(name);
    let id = format!("{}:{folder}:{mailbox_key}:{validity}:{uid}", account.id);
    let previous_message = store::message_and_remote(db, &id)
        .ok()
        .map(|(message, _)| message);
    let remote = Remote {
        mailbox: name.into(),
        validity,
        uid,
    };
    if let Some(previous) = previous_message
        .as_ref()
        .filter(|message| message.html_version == crate::mail_html::CACHE_VERSION)
    {
        let mut message = previous.clone();
        if folder == "sent" && message.recipient_names.is_empty() {
            if let Some(headers) = item
                .header()
                .and_then(|bytes| MessageParser::default().parse(bytes))
            {
                sent_recipient_details(&mut message, &headers);
            }
        }
        message.unread = !item.flags().contains(&Flag::Seen);
        message.starred = item.flags().contains(&Flag::Flagged);
        db.execute(
            "UPDATE messages SET json=?2, remote=?3 WHERE id=?1",
            params![id, store::encode(&message), store::encode(&remote)],
        )
        .map_err(store::db_error)?;
    } else {
        let previous = previous_message.as_ref();
        let cached_raw = if previous.is_some() {
            store::cached(db, &id)?.raw
        } else {
            None
        };
        let base = new_message(id.clone(), account, folder, item);
        let bytes = if cached_raw.is_some() {
            cached_raw
        } else if let Some(body) = bodies.remove(&uid) {
            Some(body)
        } else if item.size.is_some_and(|size| size <= MAX_MESSAGE) {
            let result = session
                .uid_fetch(uid.to_string(), format!("BODY.PEEK[]<0.{MAX_MESSAGE}>"))
                .map_err(|_| IMAP_ERROR)?;
            result
                .iter()
                .find_map(|part| part.body())
                .map(<[u8]>::to_vec)
        } else {
            None
        };
        let (mut message, raw, html) = match bytes {
            Some(raw) => {
                let (decoded, html) = parse_message(&raw, base, true);
                let raw = (!decoded.attachments.is_empty()).then_some(raw);
                (decoded, raw, html)
            }
            None if previous.is_some() => {
                let mut decoded = previous.expect("existing cached message").clone();
                decoded.unread = base.unread;
                decoded.starred = base.starred;
                if item.size.is_some_and(|size| size > MAX_MESSAGE) {
                    decoded.html_version = crate::mail_html::CACHE_VERSION;
                }
                (decoded, None, None)
            }
            None => {
                let (mut decoded, _) =
                    parse_message(item.header().unwrap_or_default(), base, false);
                decoded.body = "The message body is unavailable in the local mailbox.".into();
                (decoded, None, None)
            }
        };
        let tx = db.transaction().map_err(store::db_error)?;
        if folder == "sent" && !message.message_id.is_empty() {
            if message.bcc.is_empty() {
                message.bcc = previous
                    .map(|message| message.bcc.clone())
                    .unwrap_or_default();
                if message.bcc.is_empty() {
                    message.bcc = tx
                        .query_row(
                            "SELECT COALESCE(json_extract(json, '$.bcc'), '') FROM messages
                         WHERE account=?1 AND folder='sent' AND remote IS NULL
                           AND json_extract(json, '$.messageId')=?2",
                            params![account.id, message.message_id],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()
                        .map_err(store::db_error)?
                        .unwrap_or_default();
                }
            }
            tx.execute(
                "DELETE FROM messages WHERE account=?1 AND folder='sent' AND remote IS NULL AND json_extract(json, '$.messageId')=?2",
                params![account.id, message.message_id],
            ).map_err(store::db_error)?;
        }
        store::upsert(&tx, &message, Some(&remote), raw.as_deref()).map_err(store::db_error)?;
        if let Some(html) = html {
            store::write_formatted(&tx, &id, &html)?;
        }
        tx.commit().map_err(store::db_error)?;
    }
    if let Some(receiver) = bimi_receiver {
        if !db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM bimi_indicators WHERE id=?1)",
                [&id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(store::db_error)?
        {
            if let Some(headers) = item.header() {
                let png = crate::avatar::bimi_thumbnail(headers, receiver);
                db.execute(
                    "INSERT OR IGNORE INTO bimi_indicators VALUES (?1, ?2)",
                    params![id, png],
                )
                .map_err(store::db_error)?;
            }
        }
    }
    Ok(id)
}

#[derive(serde::Serialize)]
pub struct OlderMail {
    pub messages: Vec<Message>,
    pub more: bool,
}

pub fn load_older(
    db: &mut Connection,
    account: &Account,
    password: &str,
    folder: &str,
    limit: usize,
) -> Result<OlderMail> {
    let empty = OlderMail {
        messages: Vec::new(),
        more: false,
    };
    let mut session = login(account, password)?;
    let name = if let Some(encoded) = folder.strip_prefix("custom:") {
        let name = URL_SAFE_NO_PAD
            .decode(encoded)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .filter(|value| {
                !value.is_empty() && value.len() <= 2048 && !value.chars().any(char::is_control)
            })
            .ok_or("Invalid IMAP history folder.")?;
        let mailboxes = session.list(Some(""), Some("*")).map_err(|_| IMAP_ERROR)?;
        if !mailboxes.iter().any(|item| {
            item.name() == name && !item.attributes().contains(&NameAttribute::NoSelect)
        }) {
            return Ok(empty);
        }
        name
    } else {
        let Some(name) = folder_names(&mut session)?.remove(folder) else {
            return Ok(empty);
        };
        name
    };
    let selected = session.examine(&name).map_err(|_| IMAP_ERROR)?;
    let validity = selected
        .uid_validity
        .ok_or("The server returned a mailbox without a stable identity.")?;
    let oldest: Option<u32> = db.query_row(
        "SELECT MIN(json_extract(remote, '$.uid')) FROM messages
         WHERE account=?1 AND folder=?2 AND json_extract(remote, '$.validity')=?3 AND json_extract(remote, '$.mailbox')=?4",
        params![account.id, folder, validity, name], |row| row.get(0),
    ).map_err(store::db_error)?;
    if oldest == Some(1) {
        return Ok(empty);
    }
    if selected.exists == 0 {
        return Ok(empty);
    }
    let previous_sequence = match oldest {
        Some(uid) => session
            .uid_fetch(uid.to_string(), "(UID)")
            .map_err(|_| IMAP_ERROR)?
            .iter()
            .find(|item| item.uid == Some(uid))
            .map(|item| item.message.saturating_sub(1)),
        None => Some(selected.exists),
    };
    if previous_sequence == Some(0) {
        return Ok(empty);
    }
    const FIELDS: &str = "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER])";
    let header_batch = if let Some(end) = previous_sequence {
        let start = end.saturating_sub(limit as u32 - 1).max(1);
        let batch = session
            .fetch(format!("{start}:{end}"), FIELDS)
            .map_err(|_| IMAP_ERROR)?;
        let usable = batch.iter().any(|item| {
            item.uid
                .is_some_and(|uid| oldest.is_none_or(|oldest| uid < oldest))
                && !item.flags().contains(&Flag::Deleted)
        });
        usable.then_some((batch, start > 1))
    } else {
        None
    };
    let (batch, more) = if let Some(batch) = header_batch {
        batch
    } else {
        // A server-side deletion can remove the UID cursor between pages.
        let query = oldest.map_or_else(
            || "NOT DELETED".into(),
            |uid| format!("UID 1:{} NOT DELETED", uid - 1),
        );
        let mut uids: Vec<u32> = session
            .uid_search(query)
            .map_err(|_| IMAP_ERROR)?
            .into_iter()
            .collect();
        uids.sort_unstable_by(|a, b| b.cmp(a));
        let more = uids.len() > limit;
        uids.truncate(limit);
        if uids.is_empty() {
            return Ok(empty);
        }
        let uid_set = uids
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        (
            session.uid_fetch(uid_set, FIELDS).map_err(|_| IMAP_ERROR)?,
            more,
        )
    };
    let receiver = if matches!(folder, "inbox" | "archive") {
        store::bimi_receiver(db, &account.id)?
    } else {
        None
    };
    let mut messages = Vec::new();
    let mut items: Vec<_> = batch
        .iter()
        .filter(|item| !item.flags().contains(&Flag::Deleted))
        .collect();
    items.sort_unstable_by_key(|item| std::cmp::Reverse(item.uid));
    items.retain(|item| {
        item.uid
            .is_some_and(|uid| oldest.is_none_or(|oldest| uid < oldest))
    });
    let mut bodies = prefetch_bodies(db, &mut session, account, folder, &name, validity, &items);
    for item in items {
        let Some(uid) = item.uid else { continue };
        let id = cache_fetch(
            db,
            &mut session,
            account,
            folder,
            &name,
            validity,
            item,
            uid,
            receiver.as_deref(),
            &mut bodies,
        )?;
        messages.push(store::message_and_remote(db, &id)?.0);
    }
    let _ = session.logout();
    Ok(OlderMail {
        more: more && !messages.is_empty(),
        messages,
    })
}

pub fn refresh_inbox(db: &mut Connection, account: &Account, password: &str) -> Result<()> {
    with_session(account, password, |session| {
        sync_folder(db, session, account, "inbox", "INBOX")
    })
}

pub fn refresh_other_folders(db: &mut Connection, account: &Account, password: &str) -> Result<()> {
    with_session(account, password, |session| {
        let mut folders = cached_folder_names(session, &account.id)?;
        folders.remove("inbox");
        for (folder, name) in folders {
            if let Err(err) = sync_folder(db, session, account, &folder, &name) {
                invalidate_folder_cache(&account.id);
                return Err(err);
            }
        }
        Ok(())
    })
}

pub fn refresh(
    db: &mut Connection,
    account: &Account,
    password: &str,
    inbox_ready: impl FnOnce(),
) -> Result<()> {
    let mut inbox_ready = Some(inbox_ready);
    with_session(account, password, |session| {
        let mut folders = cached_folder_names(session, &account.id)?;
        if let Some(name) = folders.remove("inbox") {
            sync_folder(db, session, account, "inbox", &name)?;
            if let Some(ready) = inbox_ready.take() {
                ready();
            }
        }
        for (folder, name) in folders {
            if let Err(err) = sync_folder(db, session, account, &folder, &name) {
                invalidate_folder_cache(&account.id);
                return Err(err);
            }
        }
        Ok(())
    })
}

pub fn update(
    db: &mut Connection,
    account: &Account,
    remote: &Remote,
    message: &Message,
    action: &str,
) -> Result<()> {
    let mut session = login(account, &unlock(&account.id)?)?;
    let destination = if matches!(action, "archive" | "trash" | "inbox") {
        Some(
            folder_names(&mut session)?
                .remove(action)
                .ok_or("Your provider hasn’t configured that IMAP folder.")?,
        )
    } else {
        None
    };
    let mailbox = session.select(&remote.mailbox).map_err(|_| IMAP_ERROR)?;
    if mailbox.uid_validity != Some(remote.validity) {
        return Err("This mailbox changed on the server. Refresh it before trying again.".into());
    }
    let uid = remote.uid.to_string();
    if let Some(destination) = destination {
        if destination == remote.mailbox {
            return Ok(());
        }
        if !session
            .capabilities()
            .map_err(|_| IMAP_ERROR)?
            .has_str("MOVE")
        {
            return Err("This server doesn’t support moving messages through IMAP.".into());
        }
        session.uid_mv(&uid, &destination).map_err(|_| IMAP_ERROR)?;
        db.execute("DELETE FROM messages WHERE id=?1", [&message.id])
            .map_err(store::db_error)?;
        let _ = sync_folder(db, &mut session, account, action, &destination);
    } else {
        let flags = match action {
            "read" => "+FLAGS.SILENT (\\Seen)",
            "unread" => "-FLAGS.SILENT (\\Seen)",
            "star" if message.starred => "-FLAGS.SILENT (\\Flagged)",
            "star" => "+FLAGS.SILENT (\\Flagged)",
            _ => return Err("Unknown message action.".into()),
        };
        session.uid_store(&uid, flags).map_err(|_| IMAP_ERROR)?;
    }
    let _ = session.logout();
    Ok(())
}

pub fn move_batch(
    db: &mut Connection,
    account: &Account,
    targets: &[(String, Remote)],
    action: &str,
) -> Result<store::MoveResult> {
    let mut session = login(account, &unlock(&account.id)?)?;
    let destination = folder_names(&mut session)?
        .remove(action)
        .ok_or("Your provider hasn’t configured that IMAP folder.")?;
    if !session
        .capabilities()
        .map_err(|_| IMAP_ERROR)?
        .has_str("MOVE")
    {
        return Err("This server doesn’t support moving these messages safely.".into());
    }
    let result = move_batch_with_session(db, &mut session, account, targets, action, &destination);
    let _ = session.logout();
    result
}

fn move_batch_with_session(
    db: &mut Connection,
    session: &mut imap::Session<impl std::io::Read + std::io::Write>,
    account: &Account,
    targets: &[(String, Remote)],
    action: &str,
    destination: &str,
) -> Result<store::MoveResult> {
    let mut groups = BTreeMap::<(&str, u32), Vec<(&str, u32)>>::new();
    for (id, origin) in targets {
        groups
            .entry((&origin.mailbox, origin.validity))
            .or_default()
            .push((id, origin.uid));
    }
    let changed = "The mailbox changed on the server. Refresh it before trying again.";
    let mut batches = Vec::new();
    for ((mailbox, validity), rows) in groups {
        if mailbox == destination {
            return Err("Some selected messages are already in the destination folder.".into());
        }
        let selected = session.select(mailbox).map_err(|_| IMAP_ERROR)?;
        let uids = rows
            .iter()
            .map(|(_, uid)| uid.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let available = session
            .uid_search(format!("UID {uids}"))
            .map_err(|_| IMAP_ERROR)?;
        if selected.uid_validity != Some(validity) || available.len() != rows.len() {
            return Err(changed.into());
        }
        batches.push((mailbox, validity, rows, uids));
    }

    let mut result = store::MoveResult::default();
    for (mailbox, validity, rows, uids) in batches {
        let valid = session
            .select(mailbox)
            .is_ok_and(|box_| box_.uid_validity == Some(validity));
        if !valid {
            result.warning = Some(changed.into());
            break;
        }
        if session.uid_mv(uids, destination).is_err() {
            result.warning = Some("The server couldn’t confirm the move. Refresh the mailbox to check which messages moved.".into());
            if let Some((id, _)) = rows.first() {
                if let Ok((message, _)) = store::message_and_remote(db, id) {
                    let _ = sync_folder(db, session, account, &message.folder, mailbox);
                }
            }
            break;
        }

        result.moved.extend(rows.iter().map(|(id, _)| (*id).into()));
        let update_cache = (|| -> Result<()> {
            let tx = db.transaction().map_err(store::db_error)?;
            for (id, _) in rows {
                tx.execute("DELETE FROM messages WHERE id=?1", [id])
                    .map_err(store::db_error)?;
            }
            tx.commit().map_err(store::db_error)
        })();
        if update_cache.is_err() {
            result.warning = Some(
                "Messages moved on the server. Refresh the mailbox to update the local list."
                    .into(),
            );
            break;
        }
    }
    if !result.moved.is_empty() {
        let _ = sync_folder(db, session, account, action, destination);
    }
    Ok(result)
}

pub fn build_email(
    draft: &Draft,
    name: String,
    email: &str,
    files: &[(String, Vec<u8>)],
) -> Result<lettre::Message> {
    let from = Mailbox::new(
        Some(name),
        email.parse().map_err(|_| "Invalid sender address.")?,
    );
    let mut builder = lettre::Message::builder()
        .from(from)
        .subject(draft.subject.as_str())
        .message_id(Some(format!("<{}@mailo.local>", draft.id)));
    let mut has_recipient = false;
    for (field, value) in [("To", &draft.to), ("Cc", &draft.cc), ("Bcc", &draft.bcc)] {
        for recipient in value
            .split(',')
            .map(str::trim)
            .filter(|item| !item.is_empty())
        {
            let mailbox = recipient
                .parse()
                .map_err(|_| format!("Enter valid {field} addresses separated by commas."))?;
            builder = match field {
                "To" => builder.to(mailbox),
                "Cc" => builder.cc(mailbox),
                _ => builder.bcc(mailbox),
            };
            has_recipient = true;
        }
    }
    if !has_recipient {
        return Err("Enter at least one recipient.".into());
    }
    if !draft.in_reply_to.is_empty() {
        let reply = format!("<{}>", draft.in_reply_to.trim_matches(['<', '>']));
        builder = builder.in_reply_to(reply.clone()).references(reply);
    }
    let alternatives = || MultiPart::alternative_plain_html(draft.body.clone(), draft.html.clone());
    let result = if files.is_empty() {
        if draft.html.is_empty() {
            builder.singlepart(SinglePart::plain(draft.body.clone()))
        } else {
            builder.multipart(alternatives())
        }
    } else {
        let mut multipart = if draft.html.is_empty() {
            MultiPart::mixed().singlepart(SinglePart::plain(draft.body.clone()))
        } else {
            MultiPart::mixed().multipart(alternatives())
        };
        for (name, bytes) in files {
            multipart = multipart.singlepart(lettre::message::Attachment::new(name.clone()).body(
                bytes.clone(),
                ContentType::parse("application/octet-stream").expect("static MIME type"),
            ));
        }
        builder.multipart(multipart)
    };
    result.map_err(|_| "Couldn’t build this email. Check the recipients and try again.".into())
}

pub fn sent_copy(account: &Account, password: &str, raw: &[u8], message_id: &str) -> Result<()> {
    let mut session = login(account, password)?;
    let folder = folder_names(&mut session)?
        .remove("sent")
        .ok_or("No IMAP Sent folder.")?;
    session.examine(&folder).map_err(|_| IMAP_ERROR)?;
    let existing = session
        .uid_search(format!("HEADER Message-ID \"<{message_id}>\""))
        .map_err(|_| IMAP_ERROR)?;
    if existing.is_empty() {
        session
            .append_with_flags(&folder, raw, &[Flag::Seen])
            .map_err(|_| IMAP_ERROR)?;
    }
    let _ = session.logout();
    Ok(())
}

pub fn attachment(raw: &[u8], index: usize) -> Option<Vec<u8>> {
    let mail = MessageParser::default().parse(raw)?;
    Some(
        mail.attachment(u32::try_from(index).ok()?)?
            .contents()
            .to_vec(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;
    use std::io::{self, Cursor, Read, Write};

    struct Transcript(
        Cursor<Vec<u8>>,
        Option<std::rc::Rc<std::cell::RefCell<Vec<u8>>>>,
    );

    impl Read for Transcript {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            self.0.read(buffer)
        }
    }

    impl Write for Transcript {
        fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
            if let Some(written) = &self.1 {
                written.borrow_mut().extend_from_slice(buffer);
            }
            Ok(buffer.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn bulk_move_preflights_all_folders_and_moves_only_selected_uids() {
        let select = |tag, validity, exists| {
            format!(
            "* {exists} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY {validity}] UIDs valid\r\na{tag} OK SELECT\r\n"
        )
        };
        let script = format!(
            "a1 OK LOGIN\r\n{}* SEARCH 41 43\r\na3 OK SEARCH\r\n{}* SEARCH 82\r\na5 OK SEARCH\r\n{}a7 OK MOVE\r\n{}a9 OK MOVE\r\n{}",
            select(2, 9, 3), select(4, 17, 1), select(6, 9, 3), select(8, 17, 1), select(10, 21, 0)
        );
        let written = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let mut session = imap::Client::new(Transcript(
            Cursor::new(script.into_bytes()),
            Some(written.clone()),
        ))
        .login("mailo", "fixture")
        .map_err(|(error, _)| error)
        .unwrap();
        let account: Account = serde_json::from_value(serde_json::json!({
            "id": "test", "name": "Fixture", "email": "me@example.org", "username": "me",
            "imapHost": "localhost", "imapPort": 993, "smtpHost": "localhost", "smtpPort": 465, "smtpSecurity": "tls"
        })).unwrap();
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&mut db).unwrap();
        let sample = store::list(&db, store::DEMO).unwrap().remove(0);
        let mut targets = Vec::new();
        for (uid, mailbox, validity, folder) in [
            (41, "INBOX", 9, "inbox"),
            (42, "INBOX", 9, "inbox"),
            (43, "INBOX", 9, "inbox"),
            (82, "Sent", 17, "sent"),
        ] {
            let remote = Remote {
                mailbox: mailbox.into(),
                validity,
                uid,
            };
            let mut message = sample.clone();
            message.id = format!("fixture-{uid}");
            message.account = account.id.clone();
            message.folder = folder.into();
            store::upsert(&db, &message, Some(&remote), None).unwrap();
            if uid != 42 {
                targets.push((message.id, remote));
            }
        }
        let result =
            move_batch_with_session(&mut db, &mut session, &account, &targets, "trash", "Trash")
                .unwrap();
        assert_eq!(result.moved, ["fixture-41", "fixture-43", "fixture-82"]);
        assert!(result.warning.is_none());
        assert_eq!(store::list(&db, &account.id).unwrap()[0].id, "fixture-42");
        let commands = String::from_utf8(written.borrow().clone()).unwrap();
        assert!(commands.find("UID SEARCH UID 82").unwrap() < commands.find("UID MOVE").unwrap());
        assert!(commands.contains("UID MOVE 41,43 "));
        assert!(commands.contains("UID MOVE 82 "));
        assert_eq!(commands.matches("UID MOVE").count(), 2);
    }

    #[test]
    fn refresh_reads_partial_body_and_drops_stale_uid_validity() {
        let indicator = STANDARD.encode(br#"<svg xmlns="http://www.w3.org/2000/svg" baseProfile="tiny-ps" version="1.2" viewBox="0 0 100 100"><title>Brand</title><rect width="100" height="100" fill="green"/></svg>"#);
        let header = format!(
            "From: Mina <mina@example.com>\r\nAuthentication-Results: mx.example.net; bimi=pass header.d=example.com\r\nBIMI-Indicator: {indicator}\r\nSubject: Hello\r\nContent-Type: text/html\r\n\r\n"
        );
        let raw = format!("{header}<p>Sumi fixture</p>");
        let ok = |tag: u8, status: &str| format!("a{tag} OK {status}\r\n");
        let select = |tag: u8, validity: u8, exists: u8| {
            format!(
                "* {exists} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY {validity}] UIDs valid\r\n{}",
                ok(tag, "EXAMINE")
            )
        };
        let script = format!(
            "{}{}* 1 FETCH (UID 42 FLAGS (\\Flagged))\r\n{}* 1 FETCH (UID 42 FLAGS (\\Flagged) INTERNALDATE \"18-Mar-2026 10:00:00 +0000\" RFC822.SIZE {} BODY[HEADER] {{{}}}\r\n{})\r\n{}* 1 FETCH (UID 42 BODY[]<0> {{{}}}\r\n{})\r\n{}{}",
            ok(1, "LOGIN"), select(2, 9, 1), ok(3, "FETCH"), raw.len(), header.len(), header,
            ok(4, "FETCH"), raw.len(), raw, ok(5, "FETCH"), select(6, 10, 0)
        );
        let mut session = imap::Client::new(Transcript(Cursor::new(script.into_bytes()), None))
            .login("mailo", "fixture")
            .map_err(|(error, _)| error)
            .unwrap();
        let account = Account {
            id: "fixture".into(),
            name: "Fixture".into(),
            email: "fixture@example.com".into(),
            username: "fixture".into(),
            smtp_username: String::new(),
            imap_host: "localhost".into(),
            imap_port: 993,
            smtp_host: "localhost".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
        };
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&mut db).unwrap();
        store::insert_account(&mut db, &account).unwrap();
        store::set_bimi_receiver(&mut db, &account.id, Some("mx.example.net")).unwrap();

        sync_folder(&mut db, &mut session, &account, "inbox", "INBOX").unwrap();
        let messages = store::list(&db, &account.id).unwrap();
        let [message] = messages.as_slice() else {
            panic!("expected exactly one message")
        };
        assert_eq!(message.id, "fixture:inbox:SU5CT1g:9:42");
        assert!(message.body.contains("Sumi fixture"));
        assert_eq!(message.html_version, crate::mail_html::CACHE_VERSION);
        let rich: String = db
            .query_row(
                "SELECT body FROM message_html WHERE id=?1",
                [&message.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            crate::mail_html::read_cached(rich).html,
            "<p>Sumi fixture</p>"
        );
        assert!(!message.body.contains("<p>"));
        assert!(message.starred);
        assert!(message.unread);
        assert_eq!(
            store::cached(&db, &message.id).unwrap().remote.unwrap().uid,
            42
        );

        let png: Vec<u8> = db
            .query_row(
                "SELECT png FROM bimi_indicators WHERE id=?1",
                [&message.id],
                |row| row.get(0),
            )
            .unwrap();
        let data = format!("data:image/png;base64,{}", STANDARD.encode(&png));
        assert!(data.starts_with("data:image/png;base64,iVBOR"));
        store::set_contact_photo(&db, &message.id, Some(&png)).unwrap();
        let snapshot = serde_json::to_value(store::avatars(&mut db, &account.id).unwrap()).unwrap();
        assert_eq!(snapshot["logos"][&message.id], data);
        assert_eq!(snapshot["photos"]["mina@example.com"], data);
        let other =
            serde_json::to_value(store::avatars(&mut db, "different-account").unwrap()).unwrap();
        assert_eq!(other, serde_json::json!({"photos": {}, "logos": {}}));
        store::set_bimi_receiver(&mut db, &account.id, None).unwrap();
        let reset = serde_json::to_value(store::avatars(&mut db, &account.id).unwrap()).unwrap();
        assert_eq!(reset["logos"], serde_json::json!({}));
        assert_eq!(reset["photos"]["mina@example.com"], data);
        store::set_contact_photo(&db, &message.id, None).unwrap();

        sync_folder(&mut db, &mut session, &account, "inbox", "INBOX").unwrap();
        assert!(store::list(&db, &account.id).unwrap().is_empty());
        assert_eq!(
            db.query_row("SELECT count(*) FROM message_html", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn encoded_unicode_mail_round_trips_with_an_attachment_and_reply_reference() {
        let draft = Draft {
            id: uuid::Uuid::new_v4().to_string(),
            account: "demo".into(),
            to: "a@example.com, b@example.com".into(),
            cc: "c@example.com".into(),
            bcc: "private@example.com".into(),
            subject: "雨のあと".into(),
            body: "A walk through Kyoto".into(),
            html: "<div>A walk through <strong>Kyoto</strong></div>".into(),
            in_reply_to: "original@example.com".into(),
            files: Vec::new(),
        };
        let bytes = b"attachment bytes".to_vec();
        let email = build_email(
            &draft,
            "花".into(),
            "hana@example.com",
            &[("写真.txt".into(), bytes.clone())],
        )
        .unwrap();
        assert!(email
            .envelope()
            .to()
            .iter()
            .any(|address| address.to_string() == "private@example.com"));
        let outbound = email.formatted();
        let parsed = MessageParser::default().parse(&outbound).unwrap();
        assert!(parsed.bcc().is_none());
        assert!(!String::from_utf8_lossy(&outbound).contains("private@example.com"));
        assert_eq!(parsed.body_text(0).unwrap().trim(), "A walk through Kyoto");
        assert!(parsed.html_part(0).unwrap().is_text_html());
        assert!(parsed
            .body_html(0)
            .unwrap()
            .contains("<strong>Kyoto</strong>"));
        assert_eq!(parsed.subject(), Some("雨のあと"));
        assert_eq!(parsed.in_reply_to().as_text(), Some("original@example.com"));
        assert_eq!(addresses(parsed.to()), "a@example.com, b@example.com");
        assert_eq!(addresses(parsed.cc()), "c@example.com");
        assert_eq!(
            parsed.attachment(0).unwrap().attachment_name(),
            Some("写真.txt")
        );
        assert_eq!(attachment(&outbound, 0), Some(bytes));
    }
}
