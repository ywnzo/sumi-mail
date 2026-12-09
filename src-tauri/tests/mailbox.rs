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
