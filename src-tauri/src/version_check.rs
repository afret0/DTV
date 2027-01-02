use serde::{Deserialize, Serialize};
use std::time::Duration;

const RELEASES_LATEST_API: &str =
    "https://api.github.com/repos/afret0/DTV/releases/latest";
const RELEASES_PAGE: &str = "https://github.com/afret0/DTV/releases/latest";
pub const MIRROR_BASE: &str = "https://webdav.afreto.top/updates/dtv";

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

#[derive(Deserialize)]
struct MirrorPath {
    name: String,
    path_type: String,
    #[serde(default)]
    size: u64,
}

#[derive(Deserialize)]
struct MirrorListing {
    #[serde(default)]
    paths: Vec<MirrorPath>,
}

fn is_version_dir(name: &str) -> bool {
    let parts: Vec<&str> = name.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.parse::<u32>().is_ok())
}

fn map_mirror_release(root: MirrorListing, dir: MirrorListing) -> Option<RemoteVersionInfo> {
    let best = root
        .paths
        .iter()
        .filter(|p| p.path_type == "Dir" && is_version_dir(&p.name))
        .map(|p| p.name.clone())
        .max_by(|a, b| parse_semver_parts(a).cmp(&parse_semver_parts(b)))?;
    let sidecars: std::collections::HashSet<String> = dir
        .paths
        .iter()
        .filter(|p| p.path_type == "File" && p.name.ends_with(".sha256"))
        .map(|p| p.name.clone())
        .collect();
    let assets: Vec<UpdateAsset> = dir
        .paths
        .iter()
        .filter(|p| {
            p.path_type == "File"
                && p.size > 0
                && sidecars.contains(&format!("{}.sha256", p.name))
        })
        .map(|p| UpdateAsset {
            name: p.name.clone(),
            url: format!(
                "https://github.com/afret0/DTV/releases/download/v{best}/{}",
                p.name
            ),
            size: p.size,
        })
        .collect();
    if assets.is_empty() {
        return None;
    }
    Some(RemoteVersionInfo {
        version: best,
        title: None,
        notes: None,
        url: Some(RELEASES_PAGE.to_string()),
        published_at: None,
        assets,
    })
}

async fn fetch_mirror_release() -> Option<RemoteVersionInfo> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .user_agent("DTV-update-check")
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .build()
        .ok()?;
    let root: MirrorListing = client
        .get(format!("{MIRROR_BASE}/?json"))
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    let best = root
        .paths
        .iter()
        .filter(|p| p.path_type == "Dir" && is_version_dir(&p.name))
        .map(|p| p.name.clone())
        .max_by(|a, b| parse_semver_parts(a).cmp(&parse_semver_parts(b)))?;
    let dir: MirrorListing = client
        .get(format!("{MIRROR_BASE}/{best}/?json"))
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    map_mirror_release(root, dir)
}

#[tauri::command]
pub async fn check_version_cmd(app_handle: tauri::AppHandle) -> Result<VersionCheckResponse, String> {
    let local_version = app_handle.package_info().version.to_string();

    let remote: Option<RemoteVersionInfo> = match fetch_mirror_release().await {
        Some(r) => Some(r),
        None => {
            let client = reqwest::Client::builder()
                .user_agent("DTV-update-check")
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(20))
                .build()
                .map_err(|e| e.to_string())?;
            match client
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
            }
        }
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

    #[test]
    fn version_dir_validation() {
        assert!(is_version_dir("3.1.106"));
        assert!(!is_version_dir("3.1"));
        assert!(!is_version_dir("junk"));
        assert!(!is_version_dir("3.1.x"));
        assert!(!is_version_dir(""));
    }

    #[test]
    fn mirror_listing_picks_newest_with_sidecars() {
        let root: MirrorListing = serde_json::from_str(
            r#"{"paths":[{"name":"3.1.105","path_type":"Dir"},{"name":"3.1.106","path_type":"Dir"},{"name":"junk","path_type":"Dir"}]}"#,
        )
        .unwrap();
        let dir: MirrorListing = serde_json::from_str(
            r#"{"paths":[{"name":"DTV-3.1.106-universal.apk","path_type":"File","size":70000000},{"name":"DTV-3.1.106-universal.apk.sha256","path_type":"File","size":64},{"name":"DTV-3.1.106-aarch64.dmg","path_type":"File","size":21000000}]}"#,
        )
        .unwrap();
        let info = map_mirror_release(root, dir).unwrap();
        assert_eq!(info.version, "3.1.106");
        assert_eq!(info.assets.len(), 1);
        assert!(info.assets[0].url.contains("/v3.1.106/"));
        assert_eq!(info.assets[0].size, 70000000);
    }

    #[test]
    fn mirror_without_complete_assets_is_none() {
        let root: MirrorListing =
            serde_json::from_str(r#"{"paths":[{"name":"3.1.106","path_type":"Dir"}]}"#).unwrap();
        let dir: MirrorListing = serde_json::from_str(
            r#"{"paths":[{"name":"DTV-3.1.106-universal.apk","path_type":"File","size":70000000}]}"#,
        )
        .unwrap();
        assert!(map_mirror_release(root, dir).is_none());
    }
}

