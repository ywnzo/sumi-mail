use crate::{
    store::{db_error, Result},
    Mailbox,
};
use rusqlite::{params, Connection, OptionalExtension};
use tauri::State;

pub fn initialize(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS notification_inbox (
            account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
            mailbox TEXT NOT NULL, validity INTEGER NOT NULL, uid INTEGER NOT NULL
        )",
    )
}

fn enabled(db: &Connection) -> Result<bool> {
    db.query_row(
        "SELECT value FROM metadata WHERE key='new_mail_notifications'",
        [],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map(|value| value.map_or(cfg!(target_os = "linux"), |value| value != "0"))
    .map_err(db_error)
}

pub fn count_arrivals(
    db: &Connection,
    account: &str,
    mailbox: &str,
    validity: u32,
    messages: &[(u32, bool)],
) -> Result<usize> {
    let previous = db
        .query_row(
            "SELECT uid FROM notification_inbox WHERE account=?1 AND mailbox=?2 AND validity=?3",
            params![account, mailbox, validity],
            |row| row.get::<_, u32>(0),
        )
        .optional()
        .map_err(db_error)?;
    let high = messages.iter().map(|(uid, _)| *uid).max().unwrap_or(0);
    let count = previous.map_or(0, |uid| {
        messages
            .iter()
            .filter(|(candidate, unread)| *unread && *candidate > uid)
            .count()
    });
    db.execute(
        "INSERT INTO notification_inbox (account, mailbox, validity, uid) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(account) DO UPDATE SET mailbox=excluded.mailbox, validity=excluded.validity, uid=excluded.uid",
        params![account, mailbox, validity, high.max(previous.unwrap_or(0))],
    ).map_err(db_error)?;
    Ok(count)
}

/// Restores the Android foreground service after a restart when notifications are on.
#[cfg(target_os = "android")]
pub fn resume_background_sync(db: &Connection) {
    if enabled(db).unwrap_or(false) {
        let _ = crate::android::background_sync(true);
    }
}

pub fn new_mail(db: &Connection, count: usize) {
    if cfg!(any(target_os = "linux", target_os = "android"))
        && count > 0
        && enabled(db).unwrap_or(false)
    {
        let detail = if count == 1 {
            "1 new message".to_owned()
        } else {
            format!("{count} new messages")
        };
        if let Err(error) = send("New mail", &detail) {
            eprintln!("{error}");
        }
    }
}

#[cfg(target_os = "linux")]
fn send(summary: &str, body: &str) -> Result<()> {
    use std::collections::HashMap;
    use zbus::{
        blocking::{Connection, Proxy},
        zvariant::Value,
    };
    let connection =
        Connection::session().map_err(|_| "Couldn’t open the system notification service.")?;
    let system = Proxy::new(
        &connection,
        "org.freedesktop.Notifications",
        "/org/freedesktop/Notifications",
        "org.freedesktop.Notifications",
    )
    .map_err(|_| "The system notification service is unavailable.")?;
    let hints = HashMap::from([("desktop-entry", Value::from("app.mailo.desktop"))]);
    let _: u32 = system
        .call(
            "Notify",
            &(
                "Sumi",
                0u32,
                "",
                summary,
                body,
                Vec::<&str>::new(),
                hints,
                5000i32,
            ),
        )
        .map_err(|_| "The system could not display Sumi’s notification.")?;
    Ok(())
}

#[cfg(target_os = "android")]
fn send(summary: &str, body: &str) -> Result<()> {
    crate::android::notify(summary, body)
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
fn send(_: &str, _: &str) -> Result<()> {
    Err("System notifications are available on Linux and Android.".into())
}

#[tauri::command]
pub(super) async fn notification_settings(state: State<'_, Mailbox>) -> Result<Option<bool>> {
    if cfg!(any(target_os = "linux", target_os = "android")) {
        state.dispatch(false, |db| enabled(db).map(Some)).await
    } else {
        Ok(None)
    }
}

#[tauri::command]
pub(super) async fn set_mail_notifications(state: State<'_, Mailbox>, active: bool) -> Result<()> {
    state
        .dispatch(false, move |db| {
            #[cfg(target_os = "android")]
            if active {
                crate::android::request_notifications()?;
            }
            #[cfg(target_os = "android")]
            crate::android::background_sync(active)?;
            db.execute(
                "INSERT INTO metadata VALUES ('new_mail_notifications', ?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                [if active { "1" } else { "0" }],
            )
            .map_err(db_error)?;
            Ok(())
        })
        .await
}

#[tauri::command]
pub(super) async fn test_system_notification() -> Result<()> {
    tauri::async_runtime::spawn_blocking(|| {
        send("Sumi notifications", "System notifications are working.")
    })
    .await
    .map_err(|_| "The notification worker is unavailable.")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_new_unread_inbox_uids_count_after_a_baseline() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::store::initialize(&mut db).unwrap();
        db.execute("INSERT INTO accounts VALUES ('a', '{}')", [])
            .unwrap();
        assert_eq!(
            count_arrivals(&db, "a", "INBOX", 1, &[(64, true), (65, true)]).unwrap(),
            0
        );
        assert_eq!(
            count_arrivals(&db, "a", "INBOX", 1, &[(9, true), (66, false), (67, true)]).unwrap(),
            1
        );
        assert_eq!(
            count_arrivals(&db, "a", "INBOX", 1, &[(67, true)]).unwrap(),
            0
        );
        assert_eq!(
            count_arrivals(&db, "a", "INBOX", 2, &[(110, true)]).unwrap(),
            0
        );
    }
}
