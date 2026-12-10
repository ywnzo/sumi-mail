use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

pub type Result<T> = std::result::Result<T, String>;
pub const DEMO: &str = "demo";
pub const MAX_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub name: String,
    pub email: String,
    pub username: String,
    #[serde(default)]
    pub smtp_username: String,
    pub imap_host: String,
    pub imap_port: u16,
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_security: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub account: String,
    pub folder: String,
    pub sender: String,
    pub address: String,
    pub to: String,
    #[serde(default)]
    pub cc: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub bcc: String,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub recipient_names: HashMap<String, String>,
    pub subject: String,
    pub body: String,
    pub date: String,
    pub unread: bool,
    pub starred: bool,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub reply_to: String,
    #[serde(default)]
    pub message_id: String,
    #[serde(default)]
    pub in_reply_to: String,
    pub attachments: Vec<Attachment>,
    #[serde(default)]
    pub html_version: u8,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Attachment {
    pub name: String,
    pub size: usize,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub id: String,
    pub account: String,
    pub to: String,
    pub cc: String,
    #[serde(default)]
    pub bcc: String,
    pub subject: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub html: String,
    #[serde(default)]
    pub in_reply_to: String,
    pub files: Vec<DraftFile>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct DraftFile {
    pub name: String,
    pub content: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct Remote {
    pub mailbox: String,
    pub validity: u32,
    pub uid: u32,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MoveDestination {
    Trash,
    Archive,
}

impl MoveDestination {
    pub fn folder(self) -> &'static str {
        match self {
            Self::Trash => "trash",
            Self::Archive => "archive",
        }
    }
}

#[derive(Serialize, Default)]
pub struct MoveResult {
    pub moved: Vec<String>,
    pub warning: Option<String>,
}

#[derive(Deserialize)]
pub struct MoveSelection {
    pub id: String,
    pub folder: String,
}

pub struct Cached {
    pub message: Message,
    pub remote: Option<Remote>,
    pub raw: Option<Vec<u8>>,
}

pub(crate) fn db_error(_: rusqlite::Error) -> String {
    "Sumi couldn’t access the local mailbox.".into()
}

pub fn initialize(db: &mut Connection) -> rusqlite::Result<()> {
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch(
        "PRAGMA foreign_keys=ON;
         PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, json TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS sender_image_preferences (
             account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
             sender TEXT NOT NULL,
             PRIMARY KEY (account, sender)
         );
         CREATE TABLE IF NOT EXISTS messages (
             id TEXT PRIMARY KEY, account TEXT NOT NULL, folder TEXT NOT NULL, json TEXT NOT NULL,
             remote TEXT, raw BLOB
         );
         CREATE INDEX IF NOT EXISTS messages_account_folder ON messages (account, folder);
         CREATE VIRTUAL TABLE IF NOT EXISTS mail_search USING fts5(
             sender, address, recipients, subject, body, tokenize='unicode61 remove_diacritics 2'
         );
         CREATE TRIGGER IF NOT EXISTS mail_search_insert AFTER INSERT ON messages BEGIN
             INSERT INTO mail_search(rowid, sender, address, recipients, subject, body)
             VALUES (new.rowid, json_extract(new.json, '$.sender'), json_extract(new.json, '$.address'),
                 json_extract(new.json, '$.to'), json_extract(new.json, '$.subject'), json_extract(new.json, '$.body'));
         END;
         CREATE TRIGGER IF NOT EXISTS mail_search_delete AFTER DELETE ON messages BEGIN
             DELETE FROM mail_search WHERE rowid=old.rowid;
         END;
         CREATE TRIGGER IF NOT EXISTS mail_search_update AFTER UPDATE OF json ON messages
         WHEN json_extract(old.json, '$.sender') IS NOT json_extract(new.json, '$.sender')
             OR json_extract(old.json, '$.address') IS NOT json_extract(new.json, '$.address')
             OR json_extract(old.json, '$.to') IS NOT json_extract(new.json, '$.to')
             OR json_extract(old.json, '$.subject') IS NOT json_extract(new.json, '$.subject')
             OR json_extract(old.json, '$.body') IS NOT json_extract(new.json, '$.body')
         BEGIN
             DELETE FROM mail_search WHERE rowid=old.rowid;
             INSERT INTO mail_search(rowid, sender, address, recipients, subject, body)
             VALUES (new.rowid, json_extract(new.json, '$.sender'), json_extract(new.json, '$.address'),
                 json_extract(new.json, '$.to'), json_extract(new.json, '$.subject'), json_extract(new.json, '$.body'));
         END;
         CREATE TABLE IF NOT EXISTS message_html (
             id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
             body TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS contacts (
             book TEXT NOT NULL, key TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL,
             PRIMARY KEY (book, key)
         );
         CREATE TABLE IF NOT EXISTS calendar_connections (
             account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
             json TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS contact_preferences (
             book TEXT PRIMARY KEY, enabled INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS contact_photos (
             account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
             sender TEXT NOT NULL, png BLOB NOT NULL, PRIMARY KEY (account, sender)
         );
         CREATE TABLE IF NOT EXISTS bimi_receivers (
             account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
             authserv TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS bimi_indicators (
             id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
             png BLOB
         );
         CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, account TEXT NOT NULL, state TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS drafts (
             id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
             json TEXT NOT NULL
         );",
    )?;
    crate::notifications::initialize(db)?;
    crate::domain_logos::initialize(db)?;
    let tx = db.transaction()?;
    if tx.execute(
        "INSERT OR IGNORE INTO metadata VALUES ('mail_search_seeded', '1')",
        [],
    )? == 1
    {
        tx.execute(
            "INSERT INTO mail_search(rowid, sender, address, recipients, subject, body)
             SELECT rowid, json_extract(json, '$.sender'), json_extract(json, '$.address'),
                 json_extract(json, '$.to'), json_extract(json, '$.subject'), json_extract(json, '$.body')
             FROM messages", [],
        )?;
    }
    tx.execute(
        "INSERT OR IGNORE INTO metadata SELECT 'real_account_connected', '1'
         WHERE EXISTS (SELECT 1 FROM accounts)",
        [],
    )?;
    if tx.execute(
        "INSERT OR IGNORE INTO metadata VALUES ('demo_seeded', '1')",
        [],
    )? == 1
    {
        let demo: Vec<Message> = serde_json::from_str(include_str!("../../src/demo.json"))
            .expect("bundled sample mailbox");
        for mut message in demo {
            if message.id == "garden" {
                message.attachments[0].size =
                    include_bytes!("../../src/assets/courtyard.jpg").len();
            }
            upsert(&tx, &message, None, None)?;
        }
    }
    tx.commit()
}

pub fn upsert(
    db: &Connection,
    message: &Message,
    remote: Option<&Remote>,
    raw: Option<&[u8]>,
) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO messages (id, account, folder, json, remote, raw) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET folder=excluded.folder, json=excluded.json, remote=excluded.remote, raw=excluded.raw",
        params![message.id, message.account, message.folder, encode(message), remote.map(encode), raw],
    )?;
    Ok(())
}

pub fn list(db: &Connection, account: &str) -> Result<Vec<Message>> {
    let mut statement = db
        .prepare("SELECT json FROM messages WHERE account=?1")
        .map_err(db_error)?;
    let rows = statement
        .query_map([account], |row| decode(row.get(0)?))
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

pub fn recent(db: &Connection, account: &str, retained: &[String]) -> Result<Vec<Message>> {
    let ids =
        serde_json::to_string(retained).map_err(|_| "Couldn’t load the current mail page.")?;
    let mut statement = db
        .prepare(
            "SELECT json FROM (SELECT id, json, row_number() OVER (
            PARTITION BY folder ORDER BY COALESCE(julianday(json_extract(json, '$.date')),0) DESC, id DESC
         ) AS position FROM messages WHERE account=?1 AND folder NOT LIKE 'custom:%')
         WHERE position<=50 OR id IN (SELECT value FROM json_each(?2))",
        )
        .map_err(db_error)?;
    let rows = statement
        .query_map(params![account, ids], |row| decode(row.get(0)?))
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

pub fn older_cached(
    db: &Connection,
    account: &str,
    folder: &str,
    before: &str,
) -> Result<Vec<Message>> {
    let mut statement = db.prepare(
        "WITH anchor AS (SELECT COALESCE(julianday(json_extract(json, '$.date')),0) date FROM messages WHERE account=?1 AND folder=?2 AND id=?3)
         SELECT json FROM messages, anchor WHERE account=?1 AND folder=?2
           AND (COALESCE(julianday(json_extract(json, '$.date')),0), id) < (anchor.date, ?3)
         ORDER BY COALESCE(julianday(json_extract(json, '$.date')),0) DESC, id DESC LIMIT 50",
    ).map_err(db_error)?;
    let rows = statement
        .query_map(params![account, folder, before], |row| decode(row.get(0)?))
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

pub fn search_cached(db: &Connection, account: &str, query: &str) -> Result<Vec<Message>> {
    if query.trim().is_empty() || query.len() > 400 {
        return Ok(Vec::new());
    }
    let tokens = query
        .split_whitespace()
        .map(|token| format!(r#""{}"*"#, token.replace('"', r#""""#)))
        .collect::<Vec<_>>()
        .join(" ");
    let mut statement = db.prepare(
        "SELECT messages.json FROM mail_search JOIN messages ON messages.rowid=mail_search.rowid
         WHERE mail_search MATCH ?2 AND messages.account=?1
         ORDER BY COALESCE(julianday(json_extract(messages.json, '$.date')),0) DESC, messages.id DESC LIMIT 150",
    ).map_err(db_error)?;
    let rows = statement
        .query_map(params![account, tokens], |row| decode(row.get(0)?))
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

pub fn message_and_remote(db: &Connection, id: &str) -> Result<(Message, Option<Remote>)> {
    db.query_row(
        "SELECT json, remote FROM messages WHERE id=?1",
        [id],
        |row| {
            let remote: Option<String> = row.get(1)?;
            Ok((decode(row.get(0)?)?, remote.map(decode).transpose()?))
        },
    )
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| "This message is no longer available.".into())
}

pub fn update_message_fields(db: &Connection, message: &Message) -> Result<()> {
    db.execute(
        "UPDATE messages SET folder=?2, json=?3 WHERE id=?1",
        params![message.id, message.folder, encode(message)],
    )
    .map_err(db_error)?;
    Ok(())
}

pub fn image_sender(db: &Connection, id: &str) -> Result<Option<(String, String)>> {
    let source = db
        .query_row(
            "SELECT messages.account, json_extract(messages.json, '$.address')
         FROM messages JOIN accounts ON accounts.id=messages.account WHERE messages.id=?1",
            [id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(db_error)?;
    Ok(source.and_then(|(account, address)| {
        let parsed = address.trim().parse::<lettre::Address>().ok()?;
        let normalized = format!("{}@{}", parsed.user(), parsed.domain().to_ascii_lowercase());
        Some((account, normalized))
    }))
}

#[derive(Serialize)]
pub struct AvatarSnapshot {
    photos: HashMap<String, String>,
    logos: HashMap<String, String>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    domains: HashMap<String, String>,
}

pub fn avatars(db: &mut Connection, account: &str) -> Result<AvatarSnapshot> {
    let tx = db.transaction().map_err(db_error)?;
    let photos = avatar_images(
        &tx,
        "SELECT sender, png FROM contact_photos WHERE account=?1",
        account,
    )?;
    let logos = avatar_images(
        &tx,
        "SELECT bimi_indicators.id, png FROM bimi_indicators
         JOIN messages ON messages.id=bimi_indicators.id
         WHERE messages.account=?1 AND png IS NOT NULL AND folder IN ('inbox', 'archive')",
        account,
    )?;
    let domains = crate::domain_logos::images(&tx, account)?;
    tx.commit().map_err(db_error)?;
    Ok(AvatarSnapshot {
        photos,
        logos,
        domains,
    })
}

fn avatar_images(db: &Connection, sql: &str, account: &str) -> Result<HashMap<String, String>> {
    let mut statement = db.prepare(sql).map_err(db_error)?;
    let rows = statement
        .query_map([account], |row| {
            let png: Vec<u8> = row.get(1)?;
            Ok((
                row.get(0)?,
                format!("data:image/png;base64,{}", STANDARD.encode(png)),
            ))
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

pub fn set_contact_photo(db: &Connection, id: &str, png: Option<&[u8]>) -> Result<()> {
    let (account, sender) = image_sender(db, id)?.ok_or("This message has no contact address.")?;
    if let Some(png) = png {
        db.execute(
            "INSERT INTO contact_photos VALUES (?1, ?2, ?3)
             ON CONFLICT(account, sender) DO UPDATE SET png=excluded.png",
            params![account, sender, png],
        )
    } else {
        db.execute(
            "DELETE FROM contact_photos WHERE account=?1 AND sender=?2",
            params![account, sender],
        )
    }
    .map_err(db_error)?;
    Ok(())
}

pub fn bimi_receiver(db: &Connection, account: &str) -> Result<Option<String>> {
    db.query_row(
        "SELECT authserv FROM bimi_receivers WHERE account=?1",
        [account],
        |row| row.get(0),
    )
    .optional()
    .map_err(db_error)
}

pub fn set_bimi_receiver(db: &mut Connection, account: &str, receiver: Option<&str>) -> Result<()> {
    let tx = db.transaction().map_err(db_error)?;
    if bimi_receiver(&tx, account)?.as_deref() != receiver {
        if let Some(receiver) = receiver {
            tx.execute(
                "INSERT INTO bimi_receivers VALUES (?1, ?2)
                 ON CONFLICT(account) DO UPDATE SET authserv=excluded.authserv",
                params![account, receiver],
            )
        } else {
            tx.execute("DELETE FROM bimi_receivers WHERE account=?1", [account])
        }
        .map_err(db_error)?;
        tx.execute(
            "DELETE FROM bimi_indicators WHERE id IN (SELECT id FROM messages WHERE account=?1)",
            [account],
        )
        .map_err(db_error)?;
    }
    tx.commit().map_err(db_error)
}

pub fn sender_images_allowed(db: &Connection, account: &str, sender: &str) -> Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sender_image_preferences WHERE account=?1 AND sender=?2)",
        params![account, sender],
        |row| row.get(0),
    )
    .map_err(db_error)
}

pub fn set_sender_images(
    db: &Connection,
    account: &str,
    sender: &str,
    allowed: bool,
) -> Result<()> {
    let sql = if allowed {
        "INSERT OR IGNORE INTO sender_image_preferences VALUES (?1, ?2)"
    } else {
        "DELETE FROM sender_image_preferences WHERE account=?1 AND sender=?2"
    };
    db.execute(sql, params![account, sender])
        .map_err(db_error)?;
    Ok(())
}

pub fn cached(db: &Connection, id: &str) -> Result<Cached> {
    db.query_row(
        "SELECT json, remote, raw FROM messages WHERE id=?1",
        [id],
        |row| {
            let remote: Option<String> = row.get(1)?;
            Ok(Cached {
                message: decode(row.get(0)?)?,
                remote: remote.map(decode).transpose()?,
                raw: row.get(2)?,
            })
        },
    )
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| "This message is no longer available.".into())
}

pub fn accounts(db: &Connection) -> Result<Vec<Account>> {
    let mut statement = db
        .prepare("SELECT json FROM accounts ORDER BY rowid")
        .map_err(db_error)?;
    let rows = statement
        .query_map([], |row| decode(row.get(0)?))
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

pub fn get_account(db: &Connection, id: &str) -> Result<Account> {
    db.query_row("SELECT json FROM accounts WHERE id=?1", [id], |row| {
        decode(row.get(0)?)
    })
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| "This account is no longer connected.".into())
}

pub fn has_connected_account(db: &Connection) -> Result<bool> {
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM metadata WHERE key='real_account_connected')",
        [],
        |row| row.get(0),
    )
    .map_err(db_error)
}

pub fn insert_account(db: &mut Connection, account: &Account) -> Result<()> {
    let tx = db.transaction().map_err(db_error)?;
    tx.execute(
        "INSERT INTO accounts VALUES (?1, ?2)",
        params![account.id, encode(account)],
    )
    .map_err(db_error)?;
    tx.execute(
        "INSERT OR IGNORE INTO metadata VALUES ('real_account_connected', '1')",
        [],
    )
    .map_err(db_error)?;
    tx.commit().map_err(db_error)
}

pub fn draft(db: &Connection, id: &str) -> Result<Draft> {
    db.query_row(
        "SELECT drafts.json FROM drafts JOIN messages USING(id) WHERE id=?1 AND folder='drafts'",
        [id],
        |row| decode(row.get(0)?),
    )
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| "This draft is no longer available.".into())
}

pub fn write_draft(tx: &Transaction<'_>, draft: &Draft, message: &Message) -> Result<()> {
    if let Some((account, folder)) = tx
        .query_row(
            "SELECT account, folder FROM messages WHERE id=?1",
            [&draft.id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(db_error)?
    {
        if account != draft.account || folder != "drafts" {
            return Err("This draft has already been sent or moved.".into());
        }
    }
    upsert(tx, message, None, None).map_err(db_error)?;
    tx.execute(
        "INSERT INTO drafts VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
        params![draft.id, encode(draft)],
    )
    .map_err(db_error)?;
    if draft.html.is_empty() {
        tx.execute("DELETE FROM message_html WHERE id=?1", [&draft.id])
            .map_err(db_error)?;
    } else {
        let formatted = crate::mail_html::FormattedMail {
            html: draft.html.clone(),
            ..Default::default()
        };
        write_formatted(tx, &draft.id, &formatted)?;
    }
    Ok(())
}

pub(crate) fn write_formatted(
    db: &Connection,
    id: &str,
    formatted: &crate::mail_html::FormattedMail,
) -> Result<()> {
    db.execute(
        "INSERT INTO message_html VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
        params![id, encode(formatted)],
    )
    .map_err(db_error)?;
    Ok(())
}

pub fn encode(value: &impl Serialize) -> String {
    serde_json::to_string(value).expect("serializable mailbox value")
}

pub(crate) fn decode<T: serde::de::DeserializeOwned>(json: String) -> rusqlite::Result<T> {
    serde_json::from_str(&json).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}
