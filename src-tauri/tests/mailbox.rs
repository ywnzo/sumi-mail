use mailo::store::initialize;
use rusqlite::Connection;

#[test]
fn initializing_twice_keeps_a_single_copy_of_demo_mail() {
    let mut db = Connection::open_in_memory().unwrap();
    initialize(&mut db).unwrap();
    let count = |db: &Connection| {
        db.query_row(
            "SELECT count(*) FROM messages WHERE account = 'demo'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap()
    };
    let original = count(&db);
    assert!(original >= 6);
    initialize(&mut db).unwrap();
    assert_eq!(count(&db), original);
}

#[test]
fn existing_accounts_can_be_opened_without_a_separate_outgoing_username() {
    let account: mailo::store::Account = serde_json::from_str(
        r#"{
            "id":"fixture",
            "name":"Hana",
            "email":"hana@example.com",
            "username":"hana@example.com",
            "imapHost":"imap.example.com",
            "imapPort":993,
            "smtpHost":"smtp.example.com",
            "smtpPort":465,
            "smtpSecurity":"tls"
        }"#,
    )
    .unwrap();
    assert_eq!(account.username, "hana@example.com");
    assert!(account.smtp_username.is_empty());
}

#[test]
fn the_sample_mailbox_expires_after_the_first_account_even_if_it_is_disconnected() {
    use mailo::store::{has_connected_account, insert_account, Account};

    let mut db = Connection::open_in_memory().unwrap();
    initialize(&mut db).unwrap();
    assert!(!has_connected_account(&db).unwrap());

    let account = Account {
        id: "fixture".into(),
        name: "Fixture".into(),
        email: "fixture@example.com".into(),
        username: "fixture@example.com".into(),
        smtp_username: String::new(),
        imap_host: "imap.example.com".into(),
        imap_port: 993,
        smtp_host: "smtp.example.com".into(),
        smtp_port: 465,
        smtp_security: "tls".into(),
    };
    insert_account(&mut db, &account).unwrap();
    assert!(has_connected_account(&db).unwrap());

    db.execute(
        "DELETE FROM metadata WHERE key='real_account_connected'",
        [],
    )
    .unwrap();
    initialize(&mut db).unwrap();
    assert!(has_connected_account(&db).unwrap());

    db.execute("DELETE FROM accounts WHERE id='fixture'", [])
        .unwrap();
    assert!(has_connected_account(&db).unwrap());
}

#[test]
fn automatic_images_are_scoped_to_the_sender_and_receiving_account() {
    use mailo::store::{
        image_sender, insert_account, list, sender_images_allowed, set_sender_images, upsert,
        Account,
    };

    let mut db = Connection::open_in_memory().unwrap();
    initialize(&mut db).unwrap();
    let mut account: Account = serde_json::from_str(
        r#"{"id":"first","name":"Fixture","email":"fixture@example.com","username":"fixture@example.com",
            "imapHost":"imap.example.com","imapPort":993,"smtpHost":"smtp.example.com","smtpPort":465,
            "smtpSecurity":"tls"}"#,
    ).unwrap();
    insert_account(&mut db, &account).unwrap();
    account.id = "second".into();
    insert_account(&mut db, &account).unwrap();

    let mut message = list(&db, "demo").unwrap().remove(0);
    message.id = "sender-fixture".into();
    message.account = "first".into();
    message.address = "notices@EXAMPLE.COM".into();
    upsert(&db, &message, None, None).unwrap();

    let (account, sender) = image_sender(&db, &message.id).unwrap().unwrap();
    assert_eq!(sender, "notices@example.com");
    assert!(!sender_images_allowed(&db, &account, &sender).unwrap());

    set_sender_images(&db, &account, &sender, true).unwrap();
    initialize(&mut db).unwrap();
    assert!(sender_images_allowed(&db, &account, &sender).unwrap());
    assert!(!sender_images_allowed(&db, "second", &sender).unwrap());
    assert!(!sender_images_allowed(&db, &account, "someone@example.com").unwrap());
    assert!(image_sender(&db, "garden").unwrap().is_none());

    set_sender_images(&db, &account, &sender, false).unwrap();
    assert!(!sender_images_allowed(&db, &account, &sender).unwrap());
}

#[test]
fn older_history_is_indexed_beyond_the_first_mail_page() {
    let mut db = rusqlite::Connection::open_in_memory().unwrap();
    mailo::store::initialize(&mut db).unwrap();
    let mut item = mailo::store::list(&db, mailo::store::DEMO)
        .unwrap()
        .remove(0);
    item.account = "history-fixture".into();
    item.folder = "inbox".into();
    for index in 0..75 {
        item.id = format!("fixture-{index:03}");
        item.date = (chrono::DateTime::from_timestamp(1_750_000_000 + i64::from(index), 0)
            .unwrap())
        .to_rfc3339();
        item.body = if index == 0 {
            "Příliš žluťoučký kůň".into()
        } else {
            "Recent note".into()
        };
        mailo::store::upsert(&db, &item, None, None).unwrap();
    }
    let recent = mailo::store::recent(&db, "history-fixture", &[]).unwrap();
    assert_eq!(recent.len(), 50);
    assert_eq!(recent.last().unwrap().id, "fixture-025");
    let older = mailo::store::older_cached(&db, "history-fixture", "inbox", "fixture-025").unwrap();
    assert_eq!(older.len(), 25);
    assert_eq!(older.last().unwrap().id, "fixture-000");
    let found = mailo::store::search_cached(&db, "history-fixture", "prilis kun").unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].id, "fixture-000");
    db.execute("DELETE FROM messages WHERE id='fixture-000'", [])
        .unwrap();
    assert!(
        mailo::store::search_cached(&db, "history-fixture", "prilis kun")
            .unwrap()
            .is_empty()
    );
}
