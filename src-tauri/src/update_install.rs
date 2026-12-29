use serde::Serialize;
use std::time::{Duration, Instant};

const RELEASE_DOWNLOAD_PREFIX: &str = "https://github.com/afret0/DTV/releases/download/";
const MIN_APK_BYTES: u64 = 1_000_000;
const MIN_DMG_BYTES: u64 = 5_000_000;

#[derive(Clone, Serialize)]
struct DownloadProgress {
    received: u64,
    total: Option<u64>,
}

fn update_http_client(total_timeout: Option<Duration>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .user_agent("DTV-update")
        .connect_timeout(Duration::from_secs(20));
    if let Some(t) = total_timeout {
        builder = builder.timeout(t);
    }
    builder.build().map_err(|e| e.to_string())
}

fn validate_asset(url: &str, file_name: &str) -> Result<u64, String> {
    if !url.starts_with(RELEASE_DOWNLOAD_PREFIX) {
        return Err("update url outside release scope".into());
    }
    if file_name.is_empty()
        || file_name.len() > 128
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains("..")
    {
        return Err("invalid update file name".into());
    }
    if file_name.ends_with(".apk") {
        Ok(MIN_APK_BYTES)
    } else if file_name.ends_with(".dmg") {
        Ok(MIN_DMG_BYTES)
    } else {
        Err("unsupported update file type".into())
    }
}

#[tauri::command]
pub async fn download_update_cmd(
    app: tauri::AppHandle,
    url: String,
    file_name: String,
) -> Result<String, String> {
    let min_bytes = validate_asset(&url, &file_name)?;

    use tauri::Manager;
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("updates");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(&file_name);
    let part = dir.join(format!("{file_name}.part"));

    let client = update_http_client(None)?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("download request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("download http {}", resp.status()));
    }
    let total = resp.content_length();
    if let Some(t) = total {
        if t < min_bytes {
            return Err(format!("update asset too small: {t} bytes"));
        }
    }

    use tauri::Emitter;
    use tokio::io::AsyncWriteExt;
    let mut file = tokio::fs::File::create(&part)
        .await
        .map_err(|e| e.to_string())?;
    let mut received: u64 = 0;
    let mut last_emit = Instant::now();
    let mut stream = resp.bytes_stream();
    use futures_util::StreamExt;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("download stream failed: {e}"))?;
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        received += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(200) {
            last_emit = Instant::now();
            let _ = app.emit(
                "update-download-progress",
                DownloadProgress { received, total },
            );
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);
    if received < min_bytes || total.map(|t| received != t).unwrap_or(false) {
        let _ = std::fs::remove_file(&part);
        return Err(format!("incomplete download: {received} bytes"));
    }
    std::fs::rename(&part, &dest).map_err(|e| e.to_string())?;
    let _ = app.emit(
        "update-download-progress",
        DownloadProgress {
            received,
            total: Some(received),
        },
    );
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn install_update_cmd(app: tauri::AppHandle, path: String) -> Result<(), String> {
    install_desktop(&app, &path)
}

#[cfg(target_os = "macos")]
fn install_desktop(app: &tauri::AppHandle, path: &str) -> Result<(), String> {
    use std::path::{Path, PathBuf};
    use std::process::Command;

    if !path.ends_with(".dmg") || !Path::new(path).is_file() {
        return Err("dmg not found".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let bundle = exe
        .ancestors()
        .find(|p| p.extension().map(|e| e == "app").unwrap_or(false))
        .ok_or("app bundle not found")?
        .to_path_buf();
    let parent = bundle
        .parent()
        .ok_or("app bundle has no parent dir")?
        .to_path_buf();
    if parent.starts_with("/Volumes") || parent.starts_with("/private/var/folders") {
        return Err("请先把应用安装到「应用程序」文件夹，再使用应用内更新".into());
    }
    let app_name = bundle
        .file_name()
        .ok_or("app bundle has no name")?
        .to_string_lossy()
        .into_owned();

    let mount = PathBuf::from(format!("/tmp/dtv-update-{}", std::process::id()));
    let _ = Command::new("hdiutil").args(["detach"]).arg(&mount).output();
    std::fs::create_dir_all(&mount).map_err(|e| e.to_string())?;
    let attach = Command::new("hdiutil")
        .args(["attach", "-nobrowse", "-mountpoint"])
        .arg(&mount)
        .arg(path)
        .output()
        .map_err(|e| e.to_string())?;
    if !attach.status.success() {
        return Err(format!(
            "mount dmg failed: {}",
            String::from_utf8_lossy(&attach.stderr).trim()
        ));
    }
    let result = swap_bundle(&parent, &app_name, &mount);
    let _ = Command::new("hdiutil").args(["detach"]).arg(&mount).output();
    result?;

    let _ = Command::new("sh")
        .arg("-c")
        .arg(format!(
            "sleep 1; open '{}'",
            parent.join(&app_name).display()
        ))
        .spawn();
    app.exit(0);
    Ok(())
}

#[cfg(target_os = "macos")]
fn swap_bundle(
    parent: &std::path::Path,
    app_name: &str,
    mount: &std::path::Path,
) -> Result<(), String> {
    use std::process::Command;

    let src = std::fs::read_dir(mount)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .find(|p| p.extension().map(|e| e == "app").unwrap_or(false))
        .ok_or("no .app inside dmg")?;
    let current = parent.join(app_name);
    let staging = parent.join(format!(".{app_name}.new"));
    let backup = parent.join(format!(".{app_name}.old"));
    let _ = std::fs::remove_dir_all(&staging);
    let _ = std::fs::remove_dir_all(&backup);

    let copy = Command::new("ditto")
        .arg(&src)
        .arg(&staging)
        .output()
        .map_err(|e| e.to_string())?;
    if !copy.status.success() {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(format!(
            "copy app failed: {}",
            String::from_utf8_lossy(&copy.stderr).trim()
        ));
    }
    let _ = Command::new("xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(&staging)
        .output();

    std::fs::rename(&current, &backup).map_err(|e| format!("move old app aside failed: {e}"))?;
    if let Err(e) = std::fs::rename(&staging, &current) {
        let _ = std::fs::rename(&backup, &current);
        return Err(format!("install new app failed: {e}"));
    }
    let _ = std::fs::remove_dir_all(&backup);
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn install_desktop(_app: &tauri::AppHandle, _path: &str) -> Result<(), String> {
    Err("in-app install is only supported on macOS and Android".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asset_validation_guards_scope_name_and_type() {
        let ok = "https://github.com/afret0/DTV/releases/download/v3.1.104/DTV-3.1.104-universal.apk";
        assert_eq!(validate_asset(ok, "DTV-3.1.104-universal.apk").unwrap(), MIN_APK_BYTES);
        assert!(validate_asset("https://evil.com/a.apk", "a.apk").is_err());
        assert!(validate_asset("https://github.com/other/DTV/releases/download/v1/a.apk", "a.apk").is_err());
        assert!(validate_asset(ok, "../escape.apk").is_err());
        assert!(validate_asset(ok, "sub/dir.apk").is_err());
        assert!(validate_asset(ok, "payload.exe").is_err());
        assert!(validate_asset(ok, "").is_err());
        let dmg = "https://github.com/afret0/DTV/releases/download/v3.1.104/DTV-3.1.104-aarch64.dmg";
        assert_eq!(validate_asset(dmg, "DTV-3.1.104-aarch64.dmg").unwrap(), MIN_DMG_BYTES);
    }
}