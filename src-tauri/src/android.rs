use crate::store::Result;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::{path::Path, sync::OnceLock};
use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    Wry,
};

static SERVICES: OnceLock<PluginHandle<Wry>> = OnceLock::new();

pub fn init() -> TauriPlugin<Wry> {
    Builder::new("sumi-android")
        .setup(|_, api| {
            let services = api.register_android_plugin("app.sumi.mail", "AndroidServices")?;
            SERVICES.get_or_init(|| services);
            Ok(())
        })
        .build()
}

fn invoke<T: DeserializeOwned>(command: &str, data: Value, failure: &str) -> Result<T> {
    SERVICES
        .get()
        .ok_or("Android services are unavailable.")?
        .run_mobile_plugin(command, data)
        .map_err(|_| failure.into())
}

pub fn open_attachment(path: &Path) -> Result<()> {
    invoke(
        "openAttachment",
        json!({ "path": path }),
        "Couldn’t open this attachment. Install a compatible app or use Download.",
    )
}

pub fn save_attachment(path: &Path) -> Result<String> {
    invoke(
        "saveAttachment",
        json!({ "path": path }),
        "Couldn’t save the attachment to Downloads.",
    )
}

pub fn notify(title: &str, body: &str) -> Result<()> {
    invoke(
        "notify",
        json!({ "title": title, "body": body }),
        "Allow notifications for Sumi in Android settings.",
    )
}

pub fn request_notifications() -> Result<()> {
    invoke(
        "requestNotifications",
        Value::Null,
        "Couldn’t request notification permission.",
    )
}

pub fn background_sync(active: bool) -> Result<()> {
    invoke(
        "backgroundSync",
        json!({ "active": active }),
        "Couldn’t change Android background sync.",
    )
}

#[tauri::command]
pub async fn background_android() -> Result<()> {
    invoke(
        "background",
        Value::Null,
        "Couldn’t return to the Android home screen.",
    )
}

#[tauri::command]
pub async fn check_android_update() -> Result<String> {
    tauri::async_runtime::spawn_blocking(|| {
        invoke(
            "checkUpdate",
            json!({}),
            "Couldn’t download or verify the Android update. Try again.",
        )
    })
    .await
    .map_err(|_| "The update check was interrupted.")?
}

#[tauri::command]
pub async fn install_android_update(version: String) -> Result<String> {
    tauri::async_runtime::spawn_blocking(move || {
        invoke(
            "installUpdate",
            json!({ "version": version }),
            "Couldn’t verify or open the APK. Check for updates again.",
        )
    })
    .await
    .map_err(|_| "The update was interrupted.")?
}
