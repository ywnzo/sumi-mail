use crate::{avatar, mail_image, store};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use tauri::Url;

const TTL: i64 = 6 * 60 * 60;
const PUBLISHED: usize = 0;
const GOOGLE: usize = 1;
const BATCH_SIZE: usize = 8;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub struct LogoPreferences {
    pub published: bool,
    pub google: bool,
}

pub fn initialize(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS domain_logo_preferences (
             account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
             published INTEGER NOT NULL, google INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS domain_logo_cache (
             account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
             domain TEXT NOT NULL, source INTEGER NOT NULL, checked INTEGER NOT NULL, png BLOB,
             PRIMARY KEY (account, domain, source)
         );",
    )
}

pub fn preferences(db: &Connection, account: &str) -> store::Result<LogoPreferences> {
    Ok(db
        .query_row(
            "SELECT published, google FROM domain_logo_preferences WHERE account=?1",
            [account],
            |row| {
                Ok(LogoPreferences {
                    published: row.get(0)?,
                    google: row.get(1)?,
                })
            },
        )
        .optional()
        .map_err(store::db_error)?
        .unwrap_or_default())
}

pub fn save_preferences(
    db: &Connection,
    account: &str,
    value: LogoPreferences,
) -> store::Result<()> {
    // Re-enabling a source retries failed lookups, keeping successful thumbnails.
    db.execute(
        "DELETE FROM domain_logo_cache WHERE account=?1 AND png IS NULL AND EXISTS (
            SELECT 1 FROM domain_logo_preferences WHERE account=?1 AND
            ((source=0 AND ?2 AND NOT published) OR (source=1 AND ?3 AND NOT google)))",
        params![account, value.published, value.google],
    )
    .map_err(store::db_error)?;
    db.execute(
        "INSERT INTO domain_logo_preferences VALUES (?1, ?2, ?3)
         ON CONFLICT(account) DO UPDATE SET published=excluded.published, google=excluded.google",
        params![account, value.published, value.google],
    )
    .map_err(store::db_error)?;
    Ok(())
}

pub fn enabled_accounts(db: &Connection) -> store::Result<Vec<String>> {
    let mut statement = db.prepare(
        "SELECT account FROM domain_logo_preferences WHERE published OR google ORDER BY account",
    ).map_err(store::db_error)?;
    let rows = statement
        .query_map([], |row| row.get(0))
        .map_err(store::db_error)?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(store::db_error)
}

pub fn images(db: &Connection, account: &str) -> store::Result<HashMap<String, String>> {
    let mut statement = db
        .prepare(
            "SELECT domain, png FROM domain_logo_cache
         JOIN domain_logo_preferences USING (account)
         WHERE account=?1 AND png IS NOT NULL
             AND CASE source WHEN 0 THEN published WHEN 1 THEN google END
         ORDER BY source DESC",
        )
        .map_err(store::db_error)?;
    let rows = statement
        .query_map([account], |row| {
            let png: Vec<u8> = row.get(1)?;
            Ok((
                row.get(0)?,
                format!("data:image/png;base64,{}", STANDARD.encode(png)),
            ))
        })
        .map_err(store::db_error)?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(store::db_error)
}

fn sender_domain(address: &str) -> Option<String> {
    let (local, domain) = address.trim().rsplit_once('@')?;
    if local.is_empty() || domain.parse::<IpAddr>().is_ok() {
        return None;
    }
    let domain = avatar::receiver_id(domain)?;
    let tld = domain.rsplit_once('.')?.1;
    (!matches!(
        tld,
        "local" | "localhost" | "test" | "invalid" | "example" | "onion" | "internal"
    ))
    .then_some(domain)
}

fn favicon_domain(domain: &str) -> &str {
    match domain {
        "hotmail.com" | "live.com" | "msn.com" => "outlook.com",
        "email.cz" | "post.cz" => "seznam.cz",
        "googlemail.com" => "gmail.com",
        "me.com" | "mac.com" => "icloud.com",
        _ => domain,
    }
}

fn assertion_url(data: &str) -> Option<Url> {
    // TXT records may contain multiple quoted character strings, joined without spaces.
    let mut chunks = data.split('"');
    if !chunks.next()?.trim().is_empty() {
        return None;
    }
    let mut value = String::new();
    while let Some(chunk) = chunks.next() {
        if chunk.contains('\\') || !chunks.next()?.trim().is_empty() {
            return None;
        }
        value.push_str(chunk);
    }
    let mut fields = value
        .split(';')
        .map(str::trim)
        .filter(|field| !field.is_empty());
    let (key, version) = fields.next()?.split_once('=')?;
    if !key.trim().eq_ignore_ascii_case("v") || !version.trim().eq_ignore_ascii_case("bimi1") {
        return None;
    }
    let mut logo = None;
    for field in fields {
        let (key, url) = field.split_once('=')?;
        if key.trim().eq_ignore_ascii_case("l") {
            if logo.is_some() {
                return None;
            }
            logo = Some(mail_image::remote_url(url.trim())?);
        }
    }
    logo
}

#[derive(Deserialize)]
struct DnsResponse {
    #[serde(rename = "Status")]
    status: u8,
    #[serde(rename = "Answer", default)]
    answers: Vec<DnsAnswer>,
}

#[derive(Deserialize)]
struct DnsAnswer {
    #[serde(rename = "type")]
    kind: u16,
    data: String,
}

fn published_logo(domain: &str) -> Option<Vec<u8>> {
    let mut query = Url::parse("https://cloudflare-dns.com/dns-query").ok()?;
    query
        .query_pairs_mut()
        .append_pair("name", &format!("default._bimi.{domain}"))
        .append_pair("type", "TXT");
    let response =
        mail_image::download_bytes(query.as_str(), 32 * 1024, Some("application/dns-json")).ok()?;
    let dns: DnsResponse = serde_json::from_slice(&response).ok()?;
    if dns.status != 0 {
        return None;
    }
    let mut logos = dns
        .answers
        .iter()
        .filter(|answer| answer.kind == 16)
        .filter_map(|answer| assertion_url(&answer.data));
    let logo = logos.next()?;
    if logos.next().is_some() {
        return None;
    }
    let svg = mail_image::download_bytes(logo.as_str(), 32 * 1024, Some("image/svg+xml")).ok()?;
    avatar::svg_thumbnail(std::str::from_utf8(&svg).ok()?)
}

fn google_favicon(domain: &str) -> Option<Vec<u8>> {
    let mut query = Url::parse("https://www.google.com/s2/favicons").ok()?;
    query
        .query_pairs_mut()
        .append_pair("domain", favicon_domain(domain))
        .append_pair("sz", "64");
    avatar::thumbnail(&mail_image::download_bytes(query.as_str(), MAX_RESPONSE_BYTES, None).ok()?)
}

// A fresh miss is distinct from a domain that has never been checked.
type Cached = HashMap<String, [Option<bool>; 2]>;

fn cached(db: &Connection, account: &str, now: i64) -> store::Result<Cached> {
    let mut statement = db
        .prepare(
            "SELECT domain, source, png IS NOT NULL FROM domain_logo_cache
         WHERE account=?1 AND checked>?2 AND source IN (0, 1)",
        )
        .map_err(store::db_error)?;
    let rows = statement
        .query_map(params![account, now - TTL], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, usize>(1)?,
                row.get::<_, bool>(2)?,
            ))
        })
        .map_err(store::db_error)?;
    let mut result = Cached::new();
    for row in rows {
        let (domain, source, available) = row.map_err(store::db_error)?;
        result.entry(domain).or_default()[source] = Some(available);
    }
    Ok(result)
}

fn cache(
    db: &Connection,
    account: &str,
    domain: &str,
    source: usize,
    now: i64,
    png: Option<&[u8]>,
) -> store::Result<bool> {
    let before: Option<Vec<u8>> = db
        .query_row(
            "SELECT png FROM domain_logo_cache WHERE account=?1 AND domain=?2 AND source=?3",
            params![account, domain, source],
            |row| row.get(0),
        )
        .optional()
        .map_err(store::db_error)?
        .flatten();
    db.execute(
        "INSERT INTO domain_logo_cache VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(account, domain, source) DO UPDATE SET checked=excluded.checked, png=excluded.png",
        params![account, domain, source, now, png],
    ).map_err(store::db_error)?;
    Ok(before.as_deref() != png)
}

pub fn recent_domains(db: &Connection, account: &str) -> store::Result<Vec<String>> {
    let mut statement = db
        .prepare(
            "SELECT json_extract(json, '$.address') FROM messages
         WHERE account=?1 AND folder IN ('inbox', 'archive')
         ORDER BY COALESCE(julianday(json_extract(json, '$.date')),0) DESC, id DESC LIMIT 300",
        )
        .map_err(store::db_error)?;
    let rows = statement
        .query_map([account], |row| row.get::<_, Option<String>>(0))
        .map_err(store::db_error)?;
    let mut seen = HashSet::new();
    let mut domains = Vec::new();
    for row in rows {
        if let Some(domain) = row
            .map_err(store::db_error)?
            .and_then(|address| sender_domain(&address))
        {
            if seen.insert(domain.clone()) {
                domains.push(domain);
            }
        }
    }
    Ok(domains)
}

pub fn refresh(db: &Connection, account: &str, domains: &[String]) -> store::Result<(bool, bool)> {
    let now = chrono::Utc::now().timestamp();
    let entries = cached(db, account, now)?;
    let prefs = preferences(db, account)?;
    let mut changed = false;
    let mut fetched = 0;
    for domain in domains {
        let [published, google] = entries.get(domain).copied().unwrap_or_default();
        let pending = prefs.published && published.is_none()
            || prefs.google && google.is_none() && !(prefs.published && published == Some(true));
        if !pending {
            continue;
        }
        let prefs = preferences(db, account)?;
        if !prefs.published && !prefs.google {
            break;
        }
        let mut published_found = prefs.published && published == Some(true);
        let looked_up = prefs.published && published.is_none();
        if looked_up {
            let png = published_logo(domain);
            published_found = png.is_some();
            changed |= cache(db, account, domain, PUBLISHED, now, png.as_deref())?;
        }
        let google_needed =
            !published_found && google.is_none() && preferences(db, account)?.google;
        if google_needed {
            let png = google_favicon(domain);
            changed |= cache(db, account, domain, GOOGLE, now, png.as_deref())?;
        }
        fetched += usize::from(looked_up || google_needed);
        if fetched == BATCH_SIZE {
            break;
        }
    }
    if fetched > 0 {
        db.execute(
            "DELETE FROM domain_logo_cache WHERE rowid IN (
                 SELECT rowid FROM domain_logo_cache WHERE account=?1
                 ORDER BY checked DESC, rowid DESC LIMIT -1 OFFSET 1200
             )",
            [account],
        )
        .map_err(store::db_error)?;
    }
    Ok((changed, fetched == BATCH_SIZE))
}

#[cfg(test)]
mod tests;
