use crate::{
    store::{self, db_error, Result},
    Mailbox,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{
    http::{Request, Response},
    Manager, State,
};

const MAX_PLUGIN_BYTES: usize = 512 * 1024;
const MAX_STATE_BYTES: usize = 64 * 1024;
const MAX_PLUGINS: usize = 50;
const BRIDGE: &str = include_str!("../../src/plugin-bridge.js");

#[tauri::command]
pub(super) fn bundled_agenda() -> &'static str {
    include_str!("../../src/plugins/agenda.html")
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Command {
    id: String,
    title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    id: String,
    name: String,
    #[serde(default)]
    description: String,
    api: u8,
    #[serde(default)]
    commands: Vec<Command>,
    #[serde(default)]
    permissions: Vec<String>,
    #[serde(default)]
    network: Vec<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Package {
    manifest: Manifest,
    html: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    manifest: Manifest,
    enabled: bool,
    bundled_agenda: bool,
}

fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 60
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn label(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= max && !value.chars().any(char::is_control)
}

fn valid_network(value: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    url.scheme() == "https"
        && url.origin().ascii_serialization() == value
        && url.host_str().is_some_and(|host| {
            host.contains('.')
                && !host.ends_with(".localhost")
                && host.parse::<std::net::IpAddr>().is_err()
        })
}

fn validate(package: &Package) -> Result<()> {
    let m = &package.manifest;
    if m.id == "calendar"
        || !identifier(&m.id)
        || !label(&m.name, 60)
        || m.api != 1
        || m.description.chars().count() > 260
        || m.description.chars().any(char::is_control)
        || m.commands.len() > 12
        || m.permissions.len() > 1
        || m.network.len() > 8
        || package.html.trim().is_empty()
        || package.html.len() > MAX_PLUGIN_BYTES
    {
        return Err("Use a valid Sumi v1 plugin package under 512 KB.".into());
    }
    let mut ids = std::collections::HashSet::new();
    if m.commands.iter().any(|command| {
        !identifier(&command.id) || !label(&command.title, 80) || !ids.insert(&command.id)
    }) || m
        .permissions
        .iter()
        .any(|permission| permission != "calendar.read")
        || m.network.iter().any(|origin| !valid_network(origin))
    {
        return Err("The plugin has invalid commands, permissions, or HTTPS origins.".into());
    }
    Ok(())
}

pub fn initialize(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS workspace_plugins(
        id TEXT PRIMARY KEY, manifest TEXT NOT NULL, html TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL DEFAULT 'null'
    )",
    )?;
    let old: Option<String> = db
        .query_row(
            "SELECT html FROM workspace_plugins WHERE id='agenda'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    // Replace known bundled versions without overwriting a third-party Agenda package or its data.
    if old.is_some_and(|html| {
        let hash = format!("{:x}", Sha256::digest(html.as_bytes()));
        matches!(
            hash.as_str(),
            "90b35fe676b3b60b61b5ce0feea3dfeab937c4bbb14583966b09e82d40ed3351"
                | "278ae72862a63e883d7ee5854c3257182c190e2940035bd5cfc21a29cf9c3f32"
                | "8d6137684cdff5c5c469414daa9a402aa93feff7edb7eb3bf23185674004cd12"
                | "b2f66ccc4a1b2c8b3824e70699fadff14d252e0f2f4c41dd90a9b65e71b9fe44"
                | "6c8e1425a4d39054348c8455e9aff47b7ad35c11d55cd07d063d40cc195353ca"
                | "2abbf58cf6b39fc5af749f822290d4535b440a35ee26cd653a04daa2fbe5a8c7"
        )
    }) {
        db.execute(
            "UPDATE workspace_plugins
             SET html=?1, manifest=json_set(manifest, '$.description', ?2)
             WHERE id='agenda'",
            [
                bundled_agenda(),
                "Calendar events and due tasks for the next seven days.",
            ],
        )?;
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn workspace_agenda_week(
    state: State<'_, Mailbox>,
    account: String,
    start: String,
    end: String,
) -> Result<Option<crate::caldav::AgendaWeek>> {
    state
        .dispatch(false, move |db| {
            if agenda_settings(db, &account)?.is_none() {
                return Ok(None);
            }
            crate::caldav::client(db, &account)?
                .agenda_week(&start, &end)
                .map(Some)
        })
        .await
}

#[tauri::command]
pub(super) async fn change_workspace_agenda_task(
    state: State<'_, Mailbox>,
    account: String,
    calendar: String,
    change: crate::caldav::TaskChange,
) -> Result<()> {
    state
        .dispatch(false, move |db| {
            let settings = agenda_settings(db, &account)?
                .ok_or("Connect a CalDAV task list before editing tasks.")?;
            if settings.google {
                return Err(
                    "Google Calendar’s CalDAV connection does not expose Google Tasks.".into(),
                );
            }
            crate::caldav::client(db, &account)?.change_task(&calendar, change)
        })
        .await
}

fn agenda_settings(db: &Connection, account: &str) -> Result<Option<crate::caldav::Settings>> {
    if !load(db, "agenda")?.is_some_and(|package| package.html == bundled_agenda()) {
        return Err("Calendar and task access is available to the bundled Agenda.".into());
    }
    crate::caldav::settings(db, account)
}

fn load(db: &Connection, id: &str) -> Result<Option<Package>> {
    db.query_row(
        "SELECT manifest, html FROM workspace_plugins WHERE id=?1 AND enabled=1",
        [id],
        |row| {
            Ok(Package {
                manifest: store::decode(row.get(0)?)?,
                html: row.get(1)?,
            })
        },
    )
    .optional()
    .map_err(db_error)
}

fn content_policy(network: &[String]) -> String {
    let connect = if network.is_empty() {
        "'none'".into()
    } else {
        network.join(" ")
    };
    format!(
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; \
             img-src data: blob:; media-src data: blob:; font-src data:; connect-src {connect}; \
             form-action 'none'; base-uri 'none'"
    )
}

fn document(html: &str, policy: &str) -> String {
    format!("<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\
        <meta http-equiv=\"Content-Security-Policy\" content=\"{policy}\"><script>{BRIDGE}</script>{html}")
}

pub fn response(db: &Connection, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let id = request.uri().path().trim_start_matches('/');
    if request.method().as_str() == "GET" && identifier(id) {
        if let Ok(Some(package)) = load(db, id) {
            let policy = content_policy(&package.manifest.network);
            return Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .header(
                    "Content-Security-Policy",
                    format!("{policy}; sandbox allow-scripts allow-forms"),
                )
                .header("Cache-Control", "no-store")
                .header("X-Content-Type-Options", "nosniff")
                .header("Referrer-Policy", "no-referrer")
                .body(document(&package.html, &policy).into_bytes())
                .expect("validated response");
        }
    }
    unavailable()
}

pub fn unavailable() -> Response<Vec<u8>> {
    Response::builder()
        .status(404)
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(b"Plugin unavailable".to_vec())
        .expect("static response")
}

#[tauri::command]
pub async fn workspace_plugins(state: State<'_, Mailbox>) -> Result<Vec<Installed>> {
    state
        .dispatch(false, |db| {
            let mut query = db
                .prepare("SELECT manifest, enabled, id='agenda' AND html=?1 FROM workspace_plugins ORDER BY rowid")
                .map_err(db_error)?;
            let rows = query
                .query_map([bundled_agenda()], |row| {
                    Ok(Installed {
                        manifest: store::decode(row.get(0)?)?,
                        enabled: row.get(1)?,
                        bundled_agenda: row.get(2)?,
                    })
                })
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
}

#[tauri::command]
pub async fn install_workspace_plugin(state: State<'_, Mailbox>, package: Package) -> Result<()> {
    validate(&package)?;
    state
        .dispatch(false, move |db| {
            let count = db
                .query_row(
                    "SELECT count(*) FROM workspace_plugins WHERE id<>?1",
                    [&package.manifest.id],
                    |row| row.get::<_, usize>(0),
                )
                .map_err(db_error)?;
            if count >= MAX_PLUGINS {
                return Err("Sumi already has 50 installed plugins.".into());
            }
            db.execute(
                "INSERT INTO workspace_plugins (id, manifest, html) VALUES (?1, ?2, ?3)
            ON CONFLICT(id) DO UPDATE SET manifest=excluded.manifest, html=excluded.html",
                params![
                    package.manifest.id,
                    store::encode(&package.manifest),
                    package.html
                ],
            )
            .map_err(db_error)?;
            Ok(())
        })
        .await
}

#[tauri::command]
pub async fn enable_workspace_plugin(
    state: State<'_, Mailbox>,
    id: String,
    enabled: bool,
) -> Result<()> {
    state
        .dispatch(false, move |db| {
            db.execute(
                "UPDATE workspace_plugins SET enabled=?2 WHERE id=?1",
                params![id, enabled],
            )
            .map_err(db_error)?;
            Ok(())
        })
        .await
}

#[tauri::command]
pub async fn remove_workspace_plugin(state: State<'_, Mailbox>, id: String) -> Result<()> {
    state
        .dispatch(false, move |db| {
            db.execute("DELETE FROM workspace_plugins WHERE id=?1", [&id])
                .map_err(db_error)?;
            Ok(())
        })
        .await
}

#[tauri::command]
pub async fn read_workspace_plugin_state(state: State<'_, Mailbox>, id: String) -> Result<Value> {
    state
        .dispatch(false, move |db| {
            let data = db
                .query_row(
                    "SELECT data FROM workspace_plugins WHERE id=?1 AND enabled=1",
                    [&id],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(db_error)?;
            serde_json::from_str(data.as_deref().ok_or("Plugin unavailable.")?)
                .map_err(|_| "Plugin data could not be read.".into())
        })
        .await
}

#[tauri::command]
pub async fn write_workspace_plugin_state(
    state: State<'_, Mailbox>,
    id: String,
    value: Value,
) -> Result<()> {
    let data = store::encode(&value);
    if data.len() > MAX_STATE_BYTES {
        return Err("Plugin data exceeds 64 KB.".into());
    }
    state
        .dispatch(false, move |db| {
            if db
                .execute(
                    "UPDATE workspace_plugins SET data=?2 WHERE id=?1 AND enabled=1",
                    params![id, data],
                )
                .map_err(db_error)?
                == 0
            {
                return Err("Plugin unavailable.".into());
            }
            Ok(())
        })
        .await
}

pub fn register(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.register_asynchronous_uri_scheme_protocol(
        "sumi-plugin",
        |context, request, responder| {
            let mailbox = context
                .app_handle()
                .try_state::<Mailbox>()
                .map(|state| state.inner().clone());
            tauri::async_runtime::spawn_blocking(move || {
                let response = mailbox
                    .and_then(|mailbox| mailbox.open().ok())
                    .map_or_else(unavailable, |db| response(&db, &request));
                responder.respond(response);
            });
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_enabled_plugins_receive_an_explicitly_sandboxed_document() {
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let package: Package = serde_json::from_value(serde_json::json!({
            "manifest": {"id":"agenda","name":"Agenda","api":1, "network":["https://calendar.example.com"]},
            "html": "<main>Fixture</main>"
        })).unwrap();
        validate(&package).unwrap();
        assert!(!valid_network("https://calendar.example.com/path"));
        assert!(!valid_network("https://127.0.0.1"));
        assert!(!valid_network("https://sumi-plugin.localhost"));
        db.execute(
            "INSERT INTO workspace_plugins (id, manifest, html) VALUES (?1, ?2, ?3)",
            params!["agenda", store::encode(&package.manifest), package.html],
        )
        .unwrap();
        let req = Request::builder().uri("/agenda").body(Vec::new()).unwrap();
        let served = response(&db, &req);
        let csp = served.headers()["Content-Security-Policy"]
            .to_str()
            .unwrap();
        assert!(csp.contains("sandbox allow-scripts"));
        assert!(csp.contains("connect-src https://calendar.example.com"));
        assert!(std::str::from_utf8(served.body())
            .unwrap()
            .contains("<main>Fixture</main>"));
        db.execute(
            "UPDATE workspace_plugins SET enabled=0 WHERE id='agenda'",
            [],
        )
        .unwrap();
        assert_eq!(response(&db, &req).status().as_u16(), 404);
    }
}
