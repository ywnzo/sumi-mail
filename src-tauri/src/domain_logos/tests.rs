use super::*;

#[test]
fn accepts_single_https_assertion_and_rejects_malformed_records() {
    let record = r#""v=BIMI1; l=https://assets.example.com/" "brand.svg; a=""#;
    assert_eq!(
        assertion_url(record).unwrap().as_str(),
        "https://assets.example.com/brand.svg"
    );
    for record in [
        r#""v=wrong; l=https://assets.example.com/brand.svg""#,
        r#""v=BIMI1; l=http://assets.example.com/brand.svg""#,
        r#""v=BIMI1; l=https://user@assets.example.com/brand.svg""#,
        r#""v=BIMI1; l=https://assets.example.com:8443/brand.svg""#,
        r#""v=BIMI1; l=https://assets.example.com/brand.svg; l=""#,
        r#""v=BIMI1; l=""#,
    ] {
        assert!(assertion_url(record).is_none(), "{record}");
    }
    assert_eq!(
        sender_domain("Jane@EXAMPLE.COM").as_deref(),
        Some("example.com")
    );
    assert!(sender_domain("Jane@127.0.0.1").is_none());
    assert!(sender_domain("Jane@private.local").is_none());
    assert_eq!(favicon_domain("email.cz"), "seznam.cz");
    assert_eq!(favicon_domain("hotmail.com"), "outlook.com");
}

#[test]
fn cache_is_account_scoped_and_respects_both_settings() {
    let mut db = Connection::open_in_memory().unwrap();
    crate::store::initialize(&mut db).unwrap();
    for account in ["one", "two"] {
        db.execute("INSERT INTO accounts VALUES (?1, '{}')", [account])
            .unwrap();
    }
    let png = b"thumbnail";
    let now = 1_000_000;
    cache(&db, "one", "example.com", PUBLISHED, now, Some(png)).unwrap();
    cache(&db, "one", "example.com", GOOGLE, now, Some(b"favicon")).unwrap();
    cache(&db, "one", "other.com", GOOGLE, now, None).unwrap();
    assert!(images(&db, "one").unwrap().is_empty());
    save_preferences(
        &db,
        "one",
        LogoPreferences {
            published: false,
            google: true,
        },
    )
    .unwrap();
    let google = images(&db, "one").unwrap();
    assert_eq!(google["example.com"], "data:image/png;base64,ZmF2aWNvbg==");
    assert!(!google.contains_key("other.com"));
    save_preferences(
        &db,
        "one",
        LogoPreferences {
            published: true,
            google: true,
        },
    )
    .unwrap();
    assert_eq!(
        images(&db, "one").unwrap()["example.com"],
        "data:image/png;base64,dGh1bWJuYWls"
    );
    assert!(images(&db, "two").unwrap().is_empty());

    let entries = cached(&db, "one", now + TTL - 1).unwrap();
    assert_eq!(entries["other.com"][GOOGLE], Some(false));
    assert!(cached(&db, "one", now + TTL).unwrap().is_empty());

    save_preferences(&db, "one", LogoPreferences::default()).unwrap();
    save_preferences(
        &db,
        "one",
        LogoPreferences {
            published: false,
            google: true,
        },
    )
    .unwrap();
    let entries = cached(&db, "one", now).unwrap();
    assert!(!entries.contains_key("other.com"));
    assert_eq!(entries["example.com"][GOOGLE], Some(true));
}

#[test]
#[ignore = "uses public Cloudflare DNS, a BIMI host and Google Favicons"]
fn public_logo_providers_return_pngs() {
    let mut db = Connection::open_in_memory().unwrap();
    store::initialize(&mut db).unwrap();
    db.execute("INSERT INTO accounts VALUES ('one', '{}')", [])
        .unwrap();
    for (id, address) in ["a@email.cz", "b@paypal.com", "c@EMAIL.CZ"]
        .iter()
        .enumerate()
    {
        db.execute("INSERT INTO messages(id,account,folder,json) VALUES (?1,'one','inbox',json_object('address',?2))",params![id, address]).unwrap();
    }
    let domains = recent_domains(&db, "one").unwrap();
    assert_eq!(domains.len(), 2);
    save_preferences(
        &db,
        "one",
        LogoPreferences {
            published: true,
            google: true,
        },
    )
    .unwrap();
    assert_eq!(refresh(&db, "one", &domains).unwrap(), (true, false));
    let logos = serde_json::to_value(store::avatars(&mut db, "one").unwrap()).unwrap();
    for domain in domains {
        assert!(logos["domains"][&domain]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,iVBOR"));
    }
    let entries = cached(&db, "one", chrono::Utc::now().timestamp()).unwrap();
    assert_eq!(entries["paypal.com"][PUBLISHED], Some(true));
    assert_eq!(entries["email.cz"][GOOGLE], Some(true));
}
