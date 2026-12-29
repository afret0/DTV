use serde::{Deserialize, Serialize};
use std::time::Duration;

const RELEASES_LATEST_API: &str =
    "https://api.github.com/repos/afret0/DTV/releases/latest";
const RELEASES_PAGE: &str = "https://github.com/afret0/DTV/releases/latest";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteVersionInfo {
    pub version: String,
    pub title: Option<String>,
    pub notes: Option<Vec<String>>,
    pub url: Option<String>,
    pub published_at: Option<String>,
    pub assets: Vec<UpdateAsset>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VersionCheckResponse {
    pub local_version: String,
    pub remote: Option<RemoteVersionInfo>,
    pub has_update: bool,
}

#[derive(Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    html_url: Option<String>,
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

fn parse_semver_parts(v: &str) -> [i32; 3] {
    let cleaned = v.trim().trim_start_matches(['v', 'V']);
    let mut out = [0_i32; 3];
    for (idx, part) in cleaned.split('.').take(3).enumerate() {
        out[idx] = part.parse::<i32>().unwrap_or(0);
    }
    out
}

fn is_remote_newer(remote: &str, local: &str) -> bool {
    let r = parse_semver_parts(remote);
    let l = parse_semver_parts(local);
    r > l
}

fn release_notes(body: &str) -> Vec<String> {
    body.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#') && !l.starts_with("```"))
        .map(|l| {
            l.strip_prefix("- ")
                .or_else(|| l.strip_prefix("* "))
                .unwrap_or(l)
                .trim()
                .to_string()
        })
        .filter(|l| !l.is_empty())
        .take(10)
        .collect()
}

fn map_release(release: GhRelease) -> Option<RemoteVersionInfo> {
    let version = release.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
    if parse_semver_parts(&version) == [0, 0, 0] {
        return None;
    }
    let notes = release.body.as_deref().map(release_notes).unwrap_or_default();
    Some(RemoteVersionInfo {
        version,
        title: release.name.filter(|t| !t.trim().is_empty()),
        notes: if notes.is_empty() { None } else { Some(notes) },
        url: Some(release.html_url.unwrap_or_else(|| RELEASES_PAGE.to_string())),
        published_at: release.published_at.map(|p| p.chars().take(10).collect()),
        assets: release
            .assets
            .into_iter()
            .map(|a| UpdateAsset {
                name: a.name,
                url: a.browser_download_url,
                size: a.size,
            })
            .collect(),
    })
}

#[tauri::command]
pub async fn check_version_cmd(app_handle: tauri::AppHandle) -> Result<VersionCheckResponse, String> {
    let local_version = app_handle.package_info().version.to_string();

    let client = reqwest::Client::builder()
        .user_agent("DTV-update-check")
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let remote: Option<RemoteVersionInfo> = match client
        .get(RELEASES_LATEST_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.json::<GhRelease>().await {
            Ok(release) => map_release(release),
            Err(_) => None,
        },
        _ => None,
    };

    let has_update = remote
        .as_ref()
        .map(|r| is_remote_newer(&r.version, &local_version))
        .unwrap_or(false);

    Ok(VersionCheckResponse {
        local_version,
        remote,
        has_update,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_compare_handles_v_prefix_and_patch() {
        assert!(is_remote_newer("v3.1.104", "3.1.103"));
        assert!(!is_remote_newer("3.1.103", "3.1.103"));
        assert!(!is_remote_newer("3.0.3", "3.1.103"));
        assert!(is_remote_newer("3.2.0", "3.1.999"));
    }

    #[test]
    fn gh_release_maps_to_version_info() {
        let raw = r###"{
            "tag_name": "v3.1.104",
            "name": "DTV v3.1.104",
            "body": "## 更新\n- 更新链对齐 flutter\n\n- 应用内下载安装\n",
            "html_url": "https://github.com/afret0/DTV/releases/tag/v3.1.104",
            "published_at": "2026-12-29T12:00:00Z",
            "assets": [
                {"name": "DTV-3.1.104-universal.apk", "browser_download_url": "https://github.com/afret0/DTV/releases/download/v3.1.104/DTV-3.1.104-universal.apk", "size": 70907807},
                {"name": "DTV-3.1.104-aarch64.dmg", "browser_download_url": "https://github.com/afret0/DTV/releases/download/v3.1.104/DTV-3.1.104-aarch64.dmg", "size": 22515374}
            ]
        }"###;
        let release: GhRelease = serde_json::from_str(raw).unwrap();
        let info = map_release(release).expect("valid release must map");
        assert_eq!(info.version, "3.1.104");
        assert_eq!(info.published_at.as_deref(), Some("2026-12-29"));
        assert_eq!(
            info.notes.unwrap(),
            vec!["更新链对齐 flutter".to_string(), "应用内下载安装".to_string()]
        );
        assert_eq!(info.assets.len(), 2);
        assert!(info.assets[0].url.starts_with("https://github.com/afret0/DTV/releases/download/"));
    }

    #[test]
    fn garbage_tag_is_rejected() {
        let release = GhRelease {
            tag_name: "nightly".into(),
            name: None,
            body: None,
            html_url: None,
            published_at: None,
            assets: vec![],
        };
        assert!(map_release(release).is_none());
    }
}

