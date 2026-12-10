use crate::store::Result;
use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Seek, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tempfile::NamedTempFile;

const RELEASES: &str = "https://api.github.com/repos/ywnzo/sumi-mail/releases/latest";
const DOWNLOADS: &str = "https://github.com/ywnzo/sumi-mail/releases/download";
const MAX_DOWNLOAD: u64 = 64 * 1024 * 1024;
const MAX_EXECUTABLE: u64 = 128 * 1024 * 1024;
const ELF_MACHINE: u16 = 62;

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    size: u64,
    state: String,
    digest: Option<String>,
}

struct Update {
    version: Version,
    url: String,
    size: u64,
    digest: String,
}

impl Release {
    fn select(self, current: &Version) -> Result<Option<Update>> {
        if self.draft || self.prerelease {
            return Ok(None);
        }
        let Some(tag) = self.tag_name.strip_prefix('v') else {
            return Ok(None);
        };
        let version =
            Version::parse(tag).map_err(|_| "GitHub returned an invalid release version.")?;
        if !version.pre.is_empty() || version.cmp_precedence(current).is_le() {
            return Ok(None);
        }

        let name = format!("Sumi-{version}-Linux-{}.tar.gz", std::env::consts::ARCH);
        let Some(asset) = self.assets.into_iter().find(|asset| {
            asset.name == name
                && asset.state == "uploaded"
                && (1..=MAX_DOWNLOAD).contains(&asset.size)
        }) else {
            return Ok(None);
        };
        let Some(digest) = asset
            .digest
            .as_deref()
            .and_then(|value| value.strip_prefix("sha256:"))
            .filter(|value| {
                value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        else {
            return Ok(None);
        };
        Ok(Some(Update {
            version,
            url: format!("{DOWNLOADS}/{}/{name}", self.tag_name),
            size: asset.size,
            digest: digest.to_ascii_lowercase(),
        }))
    }
}

fn client() -> Result<Client> {
    Client::builder()
        .user_agent(concat!("Sumi/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(90))
        .redirect(Policy::custom(|attempt| {
            if attempt.previous().len() < 4
                && attempt
                    .previous()
                    .first()
                    .is_some_and(|url| url.as_str().starts_with(DOWNLOADS))
                && attempt.url().scheme() == "https"
                && attempt.url().port().is_none()
                && matches!(
                    attempt.url().host_str(),
                    Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
                )
            {
                attempt.follow()
            } else {
                attempt.error("Unexpected GitHub redirect")
            }
        }))
        .build()
        .map_err(|_| "Couldn’t initialize the GitHub connection.".into())
}

fn latest(client: &Client, current: &Version) -> Result<Option<Update>> {
    let response = client
        .get(RELEASES)
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(12))
        .send()
        .and_then(|response| response.error_for_status())
        .map_err(|_| "Couldn’t check GitHub for a Sumi update. Try again later.")?;
    let release: Release = serde_json::from_reader(response.take(1024 * 1024))
        .map_err(|_| "Couldn’t read the latest GitHub release.")?;
    release.select(current)
}

// Only the portable release uses this filename. Cargo builds and distro packages
// use the separate lowercase binary name and are maintained by their installer.
fn portable_executable() -> Option<PathBuf> {
    let path = std::env::current_exe().ok()?;
    if path.file_name()? != "Sumi" {
        return None;
    }
    let file = path.symlink_metadata().ok()?;
    let running = fs::metadata("/proc/self/exe").ok()?;
    let directory = path.parent()?.metadata().ok()?;
    // The updater never elevates privileges or writes into shared directories.
    let uid = unsafe { libc::geteuid() };
    (uid != 0
        && file.is_file()
        && file.nlink() == 1
        && file.uid() == uid
        && (file.dev(), file.ino()) == (running.dev(), running.ino())
        && directory.uid() == uid
        && directory.mode() & 0o322 == 0o300)
        .then_some(path)
}

fn stage_update(update: &Update, payload: impl Read, directory: &Path) -> Result<NamedTempFile> {
    let mut compressed = Vec::new();
    payload
        .take(update.size + 1)
        .read_to_end(&mut compressed)
        .map_err(|_| "The update download was interrupted. Try again.")?;
    if compressed.len() as u64 != update.size
        || format!("{:x}", Sha256::digest(&compressed)) != update.digest
    {
        return Err("The download doesn’t match GitHub’s checksum.".into());
    }
    extract(&compressed, directory)
        .map_err(|_| "Couldn’t prepare the update. Check that the release is valid and the install folder is writable.".into())
}

fn extract(compressed: &[u8], directory: &Path) -> io::Result<NamedTempFile> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "Invalid Sumi release archive");
    let mut archive = tar::Archive::new(
        flate2::read::GzDecoder::new(compressed).take(MAX_EXECUTABLE + 1024 * 1024),
    );
    let mut entries = archive.entries()?.raw(true);
    let mut entry = entries.next().ok_or_else(invalid)??;
    if entry.path_bytes() != b"Sumi".as_slice()
        || !entry.header().entry_type().is_file()
        || !(64..=MAX_EXECUTABLE).contains(&entry.size())
    {
        return Err(invalid());
    }

    let mut header = [0; 64];
    entry.read_exact(&mut header)?;
    if &header[..6] != b"\x7fELF\x02\x01"
        || u16::from_le_bytes([header[18], header[19]]) != ELF_MACHINE
    {
        return Err(invalid());
    }
    let mut staged = NamedTempFile::new_in(directory)?;
    staged.write_all(&header)?;
    let size = entry.size();
    if io::copy(&mut entry, &mut staged)? + header.len() as u64 != size || entries.next().is_some()
    {
        return Err(invalid());
    }
    staged.rewind()?;
    staged
        .as_file()
        .set_permissions(fs::Permissions::from_mode(0o755))?;
    staged.as_file().sync_all()?;
    Ok(staged)
}

#[tauri::command]
pub async fn check_linux_update(app: tauri::AppHandle) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        if portable_executable().is_none() {
            return Ok(None);
        }
        let update = latest(&client()?, &app.package_info().version)?;
        Ok(update.map(|update| update.version.to_string()))
    })
    .await
    .map_err(|_| "The update check was interrupted.")?
}

#[tauri::command]
pub async fn install_linux_update(app: tauri::AppHandle, version: String) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let path =
            portable_executable().ok_or("This Sumi installation can’t be updated in place.")?;
        let running =
            File::open("/proc/self/exe").map_err(|_| "Couldn’t locate Sumi’s executable.")?;
        running
            .try_lock()
            .map_err(|_| "Sumi is already installing an update.")?;
        let client = client()?;
        let update = latest(&client, &app.package_info().version)?
            .filter(|update| update.version.to_string() == version)
            .ok_or("The available release changed. Check for updates again.")?;
        let download = client
            .get(&update.url)
            .send()
            .and_then(|response| response.error_for_status())
            .map_err(|_| "Couldn’t download the Sumi update from GitHub.")?;
        let directory = path
            .parent()
            .ok_or("Couldn’t locate Sumi’s installation folder.")?;
        let staged = stage_update(&update, download, directory)?;
        if portable_executable().as_deref() != Some(&path) {
            return Err("Sumi’s executable changed while the update was downloading.".into());
        }
        staged
            .persist(&path)
            .map_err(|_| "Couldn’t replace Sumi’s executable.")?;
        Ok(())
    })
    .await
    .map_err(|_| "The update was interrupted.")?
}

#[tauri::command]
pub fn linux_updates_supported() -> bool {
    portable_executable().is_some()
}

#[cfg(test)]
mod tests;
