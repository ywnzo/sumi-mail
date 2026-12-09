use crate::store::{db_error, Draft, Result, DEMO};
use lettre::message::Mailbox;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Contact {
    pub email: String,
    pub name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    pub auto_save: bool,
    pub contacts: Vec<Contact>,
}

#[derive(Serialize)]
pub struct Suggestion {
    #[serde(flatten)]
    contact: Contact,
    source: &'static str,
}

fn book(account: &str) -> &str {
    if account == DEMO {
        DEMO
    } else {
        "personal"
    }
}

fn email_key(email: &str) -> String {
    email.to_lowercase()
}

fn contact_from_mailbox(mailbox: Mailbox) -> Contact {
    Contact {
        email: mailbox.email.to_string(),
        name: mailbox
            .name
            .unwrap_or_default()
            .trim()
            .chars()
            .take(200)
            .collect(),
    }
}

fn contacts_in(fields: [&str; 3]) -> impl Iterator<Item = Contact> + '_ {
    fields
        .into_iter()
        .flat_map(|field| field.split(','))
        .filter_map(|value| {
            let value = value.trim();
            if value.len() > 600 || value.chars().any(char::is_control) {
                return None;
            }
            let mailbox = value.parse::<Mailbox>().ok()?;
            let contact = contact_from_mailbox(mailbox);
            // Keep values safe to insert into a comma-separated address field.
            (!contact.email.contains(',') && contact.email.len() <= 400).then_some(contact)
        })
}

fn auto_save(db: &Connection, account: &str) -> Result<bool> {
    db.query_row(
        "SELECT enabled FROM contact_preferences WHERE book=?1",
        [book(account)],
        |row| row.get(0),
    )
    .optional()
    .map(|value| value.unwrap_or(false))
    .map_err(db_error)
}

pub fn set_auto_save(db: &Connection, account: &str, enabled: bool) -> Result<()> {
    db.execute(
        "INSERT INTO contact_preferences VALUES (?1, ?2)
         ON CONFLICT(book) DO UPDATE SET enabled=excluded.enabled",
        params![book(account), enabled],
    )
    .map_err(db_error)?;
    Ok(())
}

pub fn list(db: &Connection, account: &str) -> Result<Book> {
    let mut statement = db
        .prepare(
            "SELECT email, name FROM contacts WHERE book=?1
         ORDER BY COALESCE(NULLIF(name, ''), email) COLLATE NOCASE, key",
        )
        .map_err(db_error)?;
    let contacts = statement
        .query_map([book(account)], |row| {
            Ok(Contact {
                email: row.get(0)?,
                name: row.get(1)?,
            })
        })
        .map_err(db_error)?
        .collect::<rusqlite::Result<_>>()
        .map_err(db_error)?;
    Ok(Book {
        auto_save: auto_save(db, account)?,
        contacts,
    })
}

pub fn save(
    db: &mut Connection,
    account: &str,
    contact: Contact,
    original: Option<&str>,
) -> Result<()> {
    let email = contact.email.trim();
    let name = contact.name.trim();
    if email.len() > 400
        || email
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '<' | '>' | ','))
        || email.parse::<lettre::Address>().is_err()
        || name.chars().count() > 200
        || name.chars().any(char::is_control)
    {
        return Err("Enter a valid contact name and email address.".into());
    }
    let key = email_key(email);
    let tx = db.transaction().map_err(db_error)?;
    let book = book(account);
    if let Some(original) = original {
        let old_key = email_key(original);
        if old_key != key {
            tx.execute(
                "DELETE FROM contacts WHERE book=?1 AND key=?2",
                params![book, old_key],
            )
            .map_err(db_error)?;
        }
    }
    let updated = tx
        .execute(
            "INSERT INTO contacts VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(book, key) DO UPDATE SET email=excluded.email, name=excluded.name
         WHERE ?5",
            params![
                book,
                key,
                email,
                name,
                original.is_some_and(|old| email_key(old) == key)
            ],
        )
        .map_err(db_error)?;
    if updated == 0 {
        return Err("That email address is already in your contacts.".into());
    }
    tx.commit().map_err(db_error)
}

pub fn remove(db: &Connection, account: &str, email: &str) -> Result<()> {
    db.execute(
        "DELETE FROM contacts WHERE book=?1 AND key=?2",
        params![book(account), email_key(email)],
    )
    .map_err(db_error)?;
    Ok(())
}

pub fn record_sent(db: &Connection, draft: &Draft) -> Result<()> {
    if !auto_save(db, &draft.account)? {
        return Ok(());
    }
    let mut insert = db
        .prepare("INSERT OR IGNORE INTO contacts VALUES (?1, ?2, ?3, ?4)")
        .map_err(db_error)?;
    for contact in contacts_in([&draft.to, &draft.cc, &draft.bcc]) {
        insert
            .execute(params![
                book(&draft.account),
                email_key(&contact.email),
                contact.email,
                contact.name
            ])
            .map_err(db_error)?;
    }
    Ok(())
}

pub fn suggest(
    db: &Connection,
    account: &str,
    query: &str,
    excluded: Vec<String>,
) -> Result<Vec<Suggestion>> {
    let query = query.trim().to_lowercase();
    if query.is_empty() || query.len() > 400 {
        return Ok(Vec::new());
    }
    let excluded: HashSet<_> = excluded
        .into_iter()
        .map(|value| {
            let value = value.trim();
            value
                .parse::<Mailbox>()
                .map(|mailbox| email_key(mailbox.email.as_ref()))
                .unwrap_or_else(|_| email_key(value))
        })
        .collect();
    let mut candidates = HashMap::new();
    for contact in list(db, account)?.contacts {
        candidates.insert(
            email_key(&contact.email),
            Suggestion {
                contact,
                source: "Contacts",
            },
        );
    }
    // IMAP already maintains a bounded local Sent cache. Project recipient fields only.
    let mut statement = db
        .prepare(
            "SELECT COALESCE(json_extract(json, '$.to'), ''),
                COALESCE(json_extract(json, '$.cc'), ''),
                COALESCE(json_extract(json, '$.bcc'), ''),
                COALESCE(json_extract(json, '$.recipientNames'), '{}')
         FROM messages WHERE account=?1 AND folder='sent'
         ORDER BY json_extract(json, '$.date') DESC",
        )
        .map_err(db_error)?;
    let mut rows = statement.query([account]).map_err(db_error)?;
    while let Some(row) = rows.next().map_err(db_error)? {
        let fields = [row.get_ref(0), row.get_ref(1), row.get_ref(2)];
        let fields = fields.map(|value| {
            value
                .ok()
                .and_then(|value| value.as_str().ok())
                .unwrap_or_default()
        });
        let names = serde_json::from_str::<HashMap<String, String>>(
            row.get_ref(3).map_err(db_error)?.as_str().unwrap_or("{}"),
        )
        .unwrap_or_default();
        for mut contact in contacts_in(fields) {
            let key = email_key(&contact.email);
            if let Some(name) = names.get(&key) {
                contact.name = name.clone();
            }
            candidates
                .entry(key)
                .and_modify(|saved| {
                    if saved.source == "Sent" && saved.contact.name.is_empty() {
                        saved.contact.name.clone_from(&contact.name);
                    }
                })
                .or_insert(Suggestion {
                    contact,
                    source: "Sent",
                });
        }
    }
    let mut matches: Vec<_> = candidates
        .into_iter()
        .filter_map(|(email, suggestion)| {
            if excluded.contains(&email) {
                return None;
            }
            let name = suggestion.contact.name.to_lowercase();
            let rank = if email.starts_with(&query)
                || name.split_whitespace().any(|word| word.starts_with(&query))
            {
                0
            } else if email.contains(&query) || name.contains(&query) {
                1
            } else {
                return None;
            };
            Some((rank, suggestion.source != "Contacts", email, suggestion))
        })
        .collect();
    matches.sort_unstable_by(|a, b| (&a.0, &a.1, &a.2).cmp(&(&b.0, &b.1, &b.2)));
    Ok(matches
        .into_iter()
        .take(8)
        .map(|(_, _, _, suggestion)| suggestion)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    #[test]
    fn sent_history_is_account_scoped_and_auto_save_is_explicit() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&mut db).unwrap();
        let draft: Draft = serde_json::from_value(serde_json::json!({
            "id": "test", "account": "first", "to": "Mika <mika@example.com>",
            "cc": "cc@example.com", "bcc": "private@example.com", "subject": "", "body": "", "files": []
        })).unwrap();
        record_sent(&db, &draft).unwrap();
        assert!(list(&db, "first").unwrap().contacts.is_empty());
        let mut message = store::list(&db, DEMO).unwrap().remove(0);
        message.id = "test".into();
        message.account = "first".into();
        message.folder = "sent".into();
        message.to = draft.to.clone();
        message.cc = draft.cc.clone();
        message.bcc = draft.bcc.clone();
        store::upsert(&db, &message, None, None).unwrap();
        assert_eq!(
            suggest(&db, "first", "mika", vec![]).unwrap()[0].source,
            "Sent"
        );
        assert!(suggest(&db, "second", "private", vec![])
            .unwrap()
            .is_empty());
        assert_eq!(
            suggest(&db, "first", "private", vec![]).unwrap()[0]
                .contact
                .email,
            "private@example.com"
        );
        save(
            &mut db,
            "first",
            Contact {
                email: "MIKA@example.com".into(),
                name: "Mika Mori".into(),
            },
            None,
        )
        .unwrap();
        set_auto_save(&db, "first", true).unwrap();
        record_sent(&db, &draft).unwrap();
        let saved = list(&db, "first").unwrap();
        assert_eq!(saved.contacts.len(), 3);
        assert!(saved
            .contacts
            .iter()
            .any(|contact| contact.name == "Mika Mori"));
        assert_eq!(suggest(&db, "first", "mika", vec![]).unwrap().len(), 1);
        assert!(
            suggest(&db, "first", "mika", vec!["MIKA@example.com".into()])
                .unwrap()
                .is_empty()
        );
        assert!(list(&db, DEMO).unwrap().contacts.is_empty());
    }
}
