//! 配置云同步：把 LAN sync 的同一份 payload JSON 存到阿里云 OSS 或任意 WebDAV。
//! 放在 Rust 侧是因为 WKWebView 的 fetch 带 tauri:// Origin，OSS/WebDAV 服务端
//! 基本都不回 CORS 头，浏览器侧请求必失败；reqwest 没有这个限制。

use base64::Engine;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use url::Url;

const SYNC_FILE_NAME: &str = "config-sync.json";
const SYNC_DIR: &str = "dtv/";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct OssSettings {
    pub endpoint: String,
    pub bucket: String,
    pub access_key_id: String,
    pub access_key_secret: String,
    pub object_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WebDavSettings {
    pub url: String,
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CloudSyncSettings {
    /// "oss" | "webdav" | ""(未配置)
    pub provider: String,
    pub oss: OssSettings,
    pub webdav: WebDavSettings,
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .expect("cloud sync client")
}

fn oss_sync_key(cfg: &OssSettings) -> String {
    let dir = cfg.object_key.trim().trim_start_matches('/');
    let dir = dir.strip_suffix(SYNC_FILE_NAME).unwrap_or(dir);
    if dir.chars().all(|c| c == '/') {
        return format!("{SYNC_DIR}{SYNC_FILE_NAME}");
    }
    format!("{}/{SYNC_FILE_NAME}", dir.trim_end_matches('/'))
}

fn oss_object_url(cfg: &OssSettings) -> Result<String, String> {
    let endpoint = cfg.endpoint.trim();
    let bucket = cfg.bucket.trim();
    let key = oss_sync_key(cfg);
    if endpoint.is_empty() || bucket.is_empty() {
        return Err("OSS 配置不完整：endpoint / bucket 都要填".into());
    }
    let endpoint = if endpoint.contains("://") {
        endpoint.to_string()
    } else {
        format!("https://{endpoint}")
    };
    let mut url =
        Url::parse(&endpoint).map_err(|_| format!("OSS endpoint 无法解析: {endpoint}"))?;
    let host = url
        .host_str()
        .ok_or_else(|| format!("OSS endpoint 缺少域名: {endpoint}"))?
        .to_string();
    let host_lower = host.to_ascii_lowercase();
    let bucket_lower = bucket.to_ascii_lowercase();
    let is_oss_domain =
        host_lower.ends_with(".aliyuncs.com") || host_lower.ends_with(".aliyun-inc.com");
    if is_oss_domain && !host_lower.starts_with(&format!("{bucket_lower}.")) {
        url.set_host(Some(&format!("{bucket}.{host}")))
            .map_err(|_| format!("OSS endpoint 无法解析: {endpoint}"))?;
    } else {
        log::info!("skip, 不再拼 bucket 前缀, 判定: host 已以 {bucket_lower}. 开头, 或不是 aliyuncs 域名按 CNAME 处理, host: {host_lower}");
    }
    let path_prefix = url.path().trim_end_matches('/');
    url.set_path(&format!("{path_prefix}/{key}"));
    let object_url = url.to_string();
    log::info!("done, 拼出 OSS 对象地址, url: {object_url}");
    Ok(object_url)
}

/// OSS V1 签名的签名体：base64(hmac-sha1(secret, stringToSign))。
fn oss_signature(secret: &str, verb: &str, date: &str, content_type: &str, resource: &str) -> String {
    let string_to_sign = format!("{verb}\n\n{content_type}\n{date}\n{resource}");
    let mut mac =
        Hmac::<Sha1>::new_from_slice(secret.as_bytes()).expect("hmac accepts any key length");
    mac.update(string_to_sign.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes())
}

/// OSS V1 签名：Authorization: OSS <id>:<base64(hmac-sha1(secret, stringToSign))>
fn oss_authorization(cfg: &OssSettings, verb: &str, date: &str, content_type: &str) -> String {
    let key = oss_sync_key(cfg);
    let resource = format!("/{}/{}", cfg.bucket.trim(), key);
    let sig = oss_signature(&cfg.access_key_secret, verb, date, content_type, &resource);
    format!("OSS {}:{}", cfg.access_key_id.trim(), sig)
}

fn rfc1123_now() -> String {
    chrono::Utc::now().format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

async fn oss_put(cfg: &OssSettings, body: String) -> Result<String, String> {
    let url = oss_object_url(cfg)?;
    let date = rfc1123_now();
    let auth = oss_authorization(cfg, "PUT", &date, "application/json");
    let resp = client()
        .put(&url)
        .header("Date", &date)
        .header("Authorization", auth)
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("OSS 上传失败: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("OSS 上传返回 {}: {}", status.as_u16(), oss_err_msg(&text)));
    }
    Ok(format!("OSS 上传成功 ({})", status.as_u16()))
}

async fn oss_get(cfg: &OssSettings) -> Result<Option<String>, String> {
    let url = oss_object_url(cfg)?;
    let date = rfc1123_now();
    let auth = oss_authorization(cfg, "GET", &date, "");
    let resp = client()
        .get(&url)
        .header("Date", &date)
        .header("Authorization", auth)
        .send()
        .await
        .map_err(|e| format!("OSS 下载失败: {e}"))?;
    let status = resp.status();
    if status.as_u16() == 404 {
        let text = resp.text().await.unwrap_or_default();
        // 对象不存在才是「云端还没有配置」；bucket 不存在/无权是配置错误，不能被当成空云端，否则每轮都会白传一次。
        if text.contains("<Code>NoSuchKey</Code>") || text.trim().is_empty() {
            return Ok(None);
        }
        return Err(format!("OSS 下载返回 404: {}", oss_err_msg(&text)));
    }
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("OSS 下载返回 {}: {}", status.as_u16(), oss_err_msg(&text)));
    }
    let text = resp.text().await.map_err(|e| format!("OSS 响应读取失败: {e}"))?;
    Ok(Some(text))
}

fn oss_err_msg(text: &str) -> String {
    // <Code>NoSuchKey</Code><Message>...</Message>
    if let (Some(a), Some(b)) = (text.find("<Message>"), text.find("</Message>")) {
        if b > a {
            return text[a + 9..b].to_string();
        }
    }
    text.chars().take(200).collect()
}

fn webdav_file_url(cfg: &WebDavSettings) -> Result<String, String> {
    let raw = cfg.url.trim();
    if raw.is_empty() {
        return Err("WebDAV 地址不能为空".into());
    }
    if !raw.starts_with("http://") && !raw.starts_with("https://") {
        return Err("WebDAV 地址要以 http(s):// 开头".into());
    }
    let mut url = Url::parse(raw).map_err(|_| format!("WebDAV 地址无法解析: {raw}"))?;
    let path = url.path().to_string();
    let dir = path.strip_suffix(&format!("/{SYNC_FILE_NAME}")).unwrap_or(&path);
    let dir = if dir.chars().all(|c| c == '/') {
        format!("/{SYNC_DIR}")
    } else if dir.ends_with('/') {
        dir.to_string()
    } else {
        format!("{dir}/")
    };
    url.set_path(&format!("{dir}{SYNC_FILE_NAME}"));
    let file_url = url.to_string();
    if file_url != raw {
        log::info!("done, WebDAV 目录归一化并拼固定同步文件, {raw} -> {file_url}");
    }
    Ok(file_url)
}

async fn webdav_put(cfg: &WebDavSettings, body: String) -> Result<String, String> {
    let url = webdav_file_url(cfg)?;
    let resp = webdav_put_request(cfg, &url, body.clone()).await?;
    let status = resp.status();
    if matches!(status.as_u16(), 404 | 409 | 500) {
        let detail = resp.text().await.unwrap_or_default();
        log::info!(
            "skip, WebDAV PUT 被拒, 尝试 MKCOL 补建父目录后重试一次, status: {}, url: {url}, body: {}",
            status.as_u16(),
            detail.chars().take(200).collect::<String>()
        );
        webdav_ensure_parents(cfg, &url).await?;
        let retry = webdav_put_request(cfg, &url, body).await?;
        let retry_status = retry.status();
        if !retry_status.is_success() {
            let text = retry.text().await.unwrap_or_default();
            return Err(format!(
                "WebDAV 上传返回 {}: {}",
                retry_status.as_u16(),
                text.chars().take(200).collect::<String>()
            ));
        }
        return Ok(format!("WebDAV 上传成功 ({})", retry_status.as_u16()));
    }
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!(
            "WebDAV 上传返回 {}: {}",
            status.as_u16(),
            text.chars().take(200).collect::<String>()
        ));
    }
    // 部分服务器对 PUT 新建返回 201，覆盖返回 204/200，都算成功
    Ok(format!("WebDAV 上传成功 ({})", status.as_u16()))
}

async fn webdav_put_request(cfg: &WebDavSettings, url: &str, body: String) -> Result<reqwest::Response, String> {
    let mut req = client()
        .put(url)
        .header("Content-Type", "application/json")
        .body(body);
    if !cfg.username.trim().is_empty() {
        req = req.basic_auth(cfg.username.trim(), Some(cfg.password.as_str()));
    }
    req.send().await.map_err(|e| format!("WebDAV 上传失败: {e}"))
}

/// 父目录缺失的 WebDAV（Cloudreve/AList 这类）PUT 会 409/500：逐级 MKCOL 补建。
/// 已存在返回 405 属正常；401/403 直接报错，其余状态继续往下建（最后由重试 PUT 判定）。
async fn webdav_ensure_parents(cfg: &WebDavSettings, file_url: &str) -> Result<(), String> {
    let url = Url::parse(file_url).map_err(|_| format!("WebDAV 地址无法解析: {file_url}"))?;
    let segments: Vec<&str> = url.path().trim_start_matches('/').split('/').collect();
    let mut dir = url.clone();
    let mut accum = String::new();
    for seg in &segments[..segments.len() - 1] {
        accum.push_str(seg);
        accum.push('/');
        dir.set_path(&format!("/{accum}"));
        let mut req = client().request(reqwest::Method::from_bytes(b"MKCOL").unwrap(), dir.as_str());
        if !cfg.username.trim().is_empty() {
            req = req.basic_auth(cfg.username.trim(), Some(cfg.password.as_str()));
        }
        let resp = req.send().await.map_err(|e| format!("WebDAV 建目录失败: {e}"))?;
        let status = resp.status().as_u16();
        if status == 401 || status == 403 {
            return Err(format!("WebDAV 建目录返回 {status}: {}", dir.path()));
        }
        log::info!("done, WebDAV MKCOL 父目录, status: {status}, dir: {}", dir.path());
    }
    Ok(())
}

async fn webdav_get(cfg: &WebDavSettings) -> Result<Option<String>, String> {
    let url = webdav_file_url(cfg)?;
    let mut req = client().get(&url);
    if !cfg.username.trim().is_empty() {
        req = req.basic_auth(cfg.username.trim(), Some(cfg.password.as_str()));
    }
    let resp = req.send().await.map_err(|e| format!("WebDAV 下载失败: {e}"))?;
    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!(
            "WebDAV 下载返回 {}: {}",
            status.as_u16(),
            text.chars().take(200).collect::<String>()
        ));
    }
    let text = resp.text().await.map_err(|e| format!("WebDAV 响应读取失败: {e}"))?;
    Ok(Some(text))
}

#[tauri::command]
pub async fn cloud_sync_push(settings: CloudSyncSettings, payload_json: String) -> Result<String, String> {
    serde_json::from_str::<serde_json::Value>(&payload_json)
        .map_err(|e| format!("payload 不是合法 JSON: {e}"))?;
    match settings.provider.as_str() {
        "oss" => oss_put(&settings.oss, payload_json).await,
        "webdav" => webdav_put(&settings.webdav, payload_json).await,
        _ => Err("未选择同步方式（OSS 或 WebDAV）".into()),
    }
}

#[tauri::command]
pub async fn cloud_sync_pull(settings: CloudSyncSettings) -> Result<Option<String>, String> {
    match settings.provider.as_str() {
        "oss" => oss_get(&settings.oss).await,
        "webdav" => webdav_get(&settings.webdav).await,
        _ => Err("未选择同步方式（OSS 或 WebDAV）".into()),
    }
}

/// 连通性自检：做一次 GET（对象不存在也算连通成功）。
#[tauri::command]
pub async fn cloud_sync_test(settings: CloudSyncSettings) -> Result<String, String> {
    match settings.provider.as_str() {
        "oss" => {
            oss_object_url(&settings.oss)?;
            match oss_get(&settings.oss).await {
                Ok(Some(t)) => Ok(format!("OSS 连接正常，远端已有配置 ({} 字节)", t.len())),
                Ok(None) => Ok("OSS 连接正常，远端还没有配置文件（首次点「上传」即可创建）".into()),
                Err(e) => Err(e),
            }
        }
        "webdav" => {
            webdav_file_url(&settings.webdav)?;
            match webdav_get(&settings.webdav).await {
                Ok(Some(t)) => Ok(format!("WebDAV 连接正常，远端已有配置 ({} 字节)", t.len())),
                Ok(None) => Ok("WebDAV 连接正常，远端还没有配置文件（首次点「上传」即可创建）".into()),
                Err(e) => Err(e),
            }
        }
        _ => Err("未选择同步方式（OSS 或 WebDAV）".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 与独立实现（python hmac-sha1/base64）对拍的已知向量。
    #[test]
    fn oss_signature_matches_known_vector() {
        let sig = oss_signature(
            "testsecret",
            "PUT",
            "Wed, 22 Oct 2026 12:00:00 GMT",
            "application/json",
            "/my-bucket/dtv/config-sync.json",
        );
        assert_eq!(sig, "56tsDW6+Vz1WXzt9DXHJ+r+elW0=");
    }

    #[test]
    fn oss_authorization_uses_bucket_and_key() {
        let cfg = OssSettings {
            endpoint: "https://oss-cn-hangzhou.aliyuncs.com".into(),
            bucket: "my-bucket".into(),
            access_key_id: "AKID".into(),
            access_key_secret: "testsecret".into(),
            object_key: "/dtv/config-sync.json".into(),
        };
        let auth = oss_authorization(&cfg, "PUT", "Wed, 22 Oct 2026 12:00:00 GMT", "application/json");
        assert_eq!(auth, "OSS AKID:56tsDW6+Vz1WXzt9DXHJ+r+elW0=");
    }

    #[test]
    fn oss_object_url_normalizes() {
        let cfg = OssSettings {
            endpoint: "oss-cn-hangzhou.aliyuncs.com/".into(),
            bucket: "b".into(),
            access_key_id: "i".into(),
            access_key_secret: "s".into(),
            object_key: "/backup/".into(),
        };
        assert_eq!(
            oss_object_url(&cfg).unwrap(),
            "https://b.oss-cn-hangzhou.aliyuncs.com/backup/config-sync.json"
        );
        let bad = OssSettings { endpoint: "".into(), ..cfg.clone() };
        assert!(oss_object_url(&bad).is_err());
    }

    #[test]
    fn oss_root_object_key_gets_dtv_dir() {
        for key in ["", "/", "///", "config-sync.json", "/config-sync.json"] {
            let cfg = OssSettings {
                endpoint: "https://oss-cn-hangzhou.aliyuncs.com".into(),
                bucket: "b".into(),
                object_key: key.into(),
                ..Default::default()
            };
            assert_eq!(oss_sync_key(&cfg), "dtv/config-sync.json", "key: {key}");
        }
        let legacy = OssSettings { object_key: "dtv/config-sync.json".into(), ..Default::default() };
        assert_eq!(oss_sync_key(&legacy), "dtv/config-sync.json");
        let custom = OssSettings { object_key: "backup".into(), ..Default::default() };
        assert_eq!(oss_sync_key(&custom), "backup/config-sync.json");
    }

    #[test]
    fn oss_object_url_keeps_existing_bucket_prefix() {
        let cfg = OssSettings {
            endpoint: "https://b.oss-cn-hangzhou.aliyuncs.com".into(),
            bucket: "b".into(),
            object_key: "dtv/".into(),
            ..Default::default()
        };
        assert_eq!(
            oss_object_url(&cfg).unwrap(),
            "https://b.oss-cn-hangzhou.aliyuncs.com/dtv/config-sync.json"
        );
    }

    #[test]
    fn oss_object_url_keeps_cname_host() {
        let cfg = OssSettings {
            endpoint: "https://sync.example.com/dav/".into(),
            bucket: "b".into(),
            object_key: "dtv".into(),
            ..Default::default()
        };
        assert_eq!(
            oss_object_url(&cfg).unwrap(),
            "https://sync.example.com/dav/dtv/config-sync.json"
        );
    }

    #[test]
    fn webdav_root_url_gets_dtv_dir() {
        for raw in ["https://d/", "https://d", "https://d///"] {
            let cfg = WebDavSettings { url: raw.into(), ..Default::default() };
            assert_eq!(webdav_file_url(&cfg).unwrap(), "https://d/dtv/config-sync.json", "url: {raw}");
        }
    }

    #[test]
    fn webdav_dir_url_appends_fixed_file() {
        let legacy = WebDavSettings { url: "https://d/dtv/config-sync.json".into(), ..Default::default() };
        assert_eq!(webdav_file_url(&legacy).unwrap(), "https://d/dtv/config-sync.json");
        let root_legacy = WebDavSettings { url: "https://d/config-sync.json".into(), ..Default::default() };
        assert_eq!(webdav_file_url(&root_legacy).unwrap(), "https://d/dtv/config-sync.json");
        let dir = WebDavSettings { url: "https://d/backup".into(), ..Default::default() };
        assert_eq!(webdav_file_url(&dir).unwrap(), "https://d/backup/config-sync.json");
        let dir_slash = WebDavSettings { url: "https://d/backup/".into(), ..Default::default() };
        assert_eq!(webdav_file_url(&dir_slash).unwrap(), "https://d/backup/config-sync.json");
        assert!(webdav_file_url(&WebDavSettings { url: "ftp://d/x/".into(), ..Default::default() }).is_err());
        assert!(webdav_file_url(&WebDavSettings { url: "".into(), ..Default::default() }).is_err());
    }
}
