use super::*;

fn release(tag: &str, digest: Option<&str>) -> Release {
    serde_json::from_value(serde_json::json!({
        "tag_name": tag,
        "draft": false,
        "prerelease": false,
        "assets": [{
            "name": format!("Sumi-{}-Linux-{}.tar.gz", tag.trim_start_matches('v'), std::env::consts::ARCH),
            "size": 20,
            "state": "uploaded",
            "digest": digest
        }]
    })).unwrap()
}

const DIGEST: &str = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

#[test]
fn selects_a_newer_stable_linux_asset_with_a_digest() {
    let current = Version::parse("0.1.9").unwrap();
    let update = release("v0.1.10", Some(DIGEST))
        .select(&current)
        .unwrap()
        .unwrap();
    assert_eq!(update.version.to_string(), "0.1.10");
    assert!(update
        .url
        .starts_with("https://github.com/ywnzo/sumi-mail/releases/download/v0.1.10/"));
    assert!(release("v0.1.9", Some(DIGEST))
        .select(&current)
        .unwrap()
        .is_none());
    assert!(release("v0.1.8", Some(DIGEST))
        .select(&current)
        .unwrap()
        .is_none());
    assert!(release("v0.2.0-rc.1", Some(DIGEST))
        .select(&current)
        .unwrap()
        .is_none());
    assert!(release("v0.2.0", None).select(&current).unwrap().is_none());
    assert!(release("v0.2.0", Some("sha256:bad"))
        .select(&current)
        .unwrap()
        .is_none());
    let mut draft = release("v0.2.0", Some(DIGEST));
    draft.draft = true;
    assert!(draft.select(&current).unwrap().is_none());
    let mut wrong_platform = release("v0.2.0", Some(DIGEST));
    wrong_platform.assets[0].name = "Sumi-0.2.0-Android-arm64.apk".into();
    assert!(wrong_platform.select(&current).unwrap().is_none());
}

#[test]
fn stages_only_a_verified_portable_binary() {
    let mut executable = vec![0; 64];
    executable[..6].copy_from_slice(b"\x7fELF\x02\x01");
    executable[18..20].copy_from_slice(&ELF_MACHINE.to_le_bytes());
    let compressed = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    let mut archive = tar::Builder::new(compressed);
    let mut header = tar::Header::new_gnu();
    header.set_mode(0o755);
    header.set_size(executable.len() as u64);
    archive
        .append_data(&mut header, "Sumi", executable.as_slice())
        .unwrap();
    let compressed = archive.into_inner().unwrap().finish().unwrap();
    let mut update = release("v0.2.0", Some(DIGEST))
        .select(&Version::new(0, 1, 0))
        .unwrap()
        .unwrap();
    update.size = compressed.len() as u64;
    let directory = tempfile::tempdir().unwrap();
    assert!(stage_update(&update, compressed.as_slice(), directory.path()).is_err());
    update.digest = format!("{:x}", Sha256::digest(&compressed));
    let staged = stage_update(&update, compressed.as_slice(), directory.path()).unwrap();
    assert_eq!(std::fs::read(staged.path()).unwrap(), executable);
    assert_eq!(
        staged.as_file().metadata().unwrap().permissions().mode() & 0o777,
        0o755
    );
}
