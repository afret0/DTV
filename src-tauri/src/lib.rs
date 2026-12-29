// App library: shared by desktop binary and mobile entry point.
mod logging;
pub mod telemetry;
mod cast;
mod config_transfer;
mod dlna;
pub mod flv_relay;
mod cloud_sync;
mod lan_sync;
mod sync_transfer;
pub mod platforms;
pub mod proxy;

// 在开发模式下允许控制台窗口
use reqwest;
use std::panic;
use std::env;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;
#[cfg(not(target_os = "android"))]
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
mod update_install;
mod version_check;
use platforms::common::{DouyinDanmakuState, FollowHttpClient, HuyaDanmakuState};
use platforms::douyin::danmu::signature::generate_douyin_ms_token;
use platforms::douyin::fetch_douyin_partition_rooms;
use platforms::douyin::fetch_douyin_room_info;
use platforms::douyin::fetch_douyin_streamer_info;
use platforms::douyin::{start_douyin_danmu_listener, stop_douyin_danmu_listener};
use platforms::douyin::{get_douyin_live_stream_url, get_douyin_live_stream_url_with_quality};
use platforms::douyu::fetch_categories;
use platforms::douyu::fetch_douyu_room_info;
use platforms::douyu::fetch_three_cate;
use platforms::douyu::{fetch_live_list, fetch_live_list_for_cate3};
use platforms::huya::stop_huya_danmaku_listener;
use platforms::huya::{fetch_huya_live_list, start_huya_danmaku_listener};
// use platforms::huya::get_huya_stream_url_with_quality; // removed in favor of unified cmd

#[derive(Default, Clone)]
pub struct StreamUrlStore {
    pub url: Arc<Mutex<String>>,
    pub platform: Arc<Mutex<Option<String>>>,
    pub room_id: Arc<Mutex<Option<String>>>,
    pub quality: Arc<Mutex<Option<String>>>,
    pub line: Arc<Mutex<Option<String>>>,
    pub huya_fallback_line: Arc<Mutex<Option<String>>>,
    pub huya_follow_http: Arc<Mutex<Option<crate::platforms::common::FollowHttpClient>>>,
    pub generation: Arc<std::sync::atomic::AtomicU64>,
}

// State for managing Douyu danmaku listener handles (stop signals)
#[derive(Default, Clone)]
pub struct DouyuDanmakuHandles(Arc<Mutex<Option<oneshot::Sender<()>>>>);

/// Signed CDN URLs are long and full of one-shot secrets; keep the log readable
/// by truncating them (the host + first path segment is what identifies a line).
fn truncate_url(u: &str) -> String {
    if u.len() <= 110 {
        return u.to_string();
    }
    format!("{}…(len={})", &u[..107], u.len())
}

#[tauri::command]
async fn frontend_log(msg: String) -> Result<(), String> {
    crate::telemetry::record("web", &msg);
    Ok(())
}

/// True when UI diagnostics are enabled for this process. Android cannot pass
/// env vars to an app process, so a settable system property is honoured there
/// (`adb shell setprop debug.dtv.diag 1`); everywhere else use DTV_RECT_DEBUG.
fn diagnostics_enabled() -> bool {
    if std::env::var("DTV_RECT_DEBUG").is_ok() {
        return true;
    }
    if cfg!(debug_assertions) {
        return true;
    }
    #[cfg(target_os = "android")]
    {
        if let Ok(out) = std::process::Command::new("getprop")
            .arg("debug.dtv.diag")
            .output()
        {
            return String::from_utf8_lossy(&out.stdout).trim() == "1";
        }
    }
    false
}

/// Diagnostic aid for automated UI testing: report element rects so a synthetic
/// click can drive the real UI.
#[tauri::command]
fn rect_debug_enabled() -> bool {
    diagnostics_enabled()
}

/// Diagnostic aid: open the cast dialog automatically so cast discovery and
/// pushing can be verified end to end without a synthetic click on the
/// auto-hiding player control bar. Kept SEPARATE from `rect_debug_enabled`:
/// the cast dialog is a modal that blocks every other tap, so it must not
/// switch on just because coordinate reporting was requested (that alone once
/// wedged a whole test run behind an invisible-to-the-script modal).
#[tauri::command]
fn cast_auto_open() -> bool {
    if std::env::var("DTV_CAST_AUTO_OPEN").is_ok() {
        return true;
    }
    #[cfg(target_os = "android")]
    {
        if let Ok(out) = std::process::Command::new("getprop")
            .arg("debug.dtv.cast")
            .output()
        {
            return String::from_utf8_lossy(&out.stdout).trim() == "1";
        }
    }
    false
}

#[tauri::command]
async fn get_stream_url_cmd(room_id: String) -> Result<String, String> {
    // Call the actual function to fetch the stream URL from the new location
    platforms::douyu::get_stream_url(&room_id, None)
        .await
        .map_err(|e| {
            eprintln!(
                "[Rust Error] Failed to get stream URL for room {}: {}",
                room_id,
                e.to_string()
            );
            format!("Failed to get stream URL: {}", e.to_string())
        })
}

#[tauri::command]
async fn get_stream_url_with_quality_cmd(
    room_id: String,
    quality: String,
    line: Option<String>,
) -> Result<String, String> {
    eprintln!("[cmd] get_stream_url_with_quality_cmd room={} quality={}", room_id, quality);
    platforms::douyu::get_stream_url_with_quality(&room_id, &quality, line.as_deref())
        .await
        .map_err(|e| {
            eprintln!(
                "[Rust Error] Failed to get stream URL with quality {} for room {}: {}",
                quality,
                room_id,
                e.to_string()
            );
            format!("Failed to get stream URL with quality: {}", e.to_string())
        })
}

// Legacy Huya stream URL command removed in favor of unified command

// This command sets the stream URL and optionally records the source so the
// proxy can refresh expired signed URLs (Douyu) when the CDN drops the stream.
#[tauri::command]
async fn set_stream_url_cmd(
    url: String,
    platform: Option<String>,
    room_id: Option<String>,
    quality: Option<String>,
    line: Option<String>,
    state: tauri::State<'_, StreamUrlStore>,
) -> Result<(), String> {
    crate::tl!(
        "store",
        "set_stream_url_cmd platform={:?} room={:?} quality={:?} line={:?} url={}",
        platform,
        room_id,
        quality,
        line,
        truncate_url(&url)
    );
    *state.url.lock().unwrap() = url;
    // Single entry point for "the source changed": bumps the generation so the
    // pump switches immediately, stamps the sign time and invalidates the primer.
    crate::proxy::commit_new_source(&state);
    if platform.as_deref() == Some("huya") {
        crate::proxy::note_huya_sign_now();
    }
    *state.platform.lock().unwrap() = platform;
    *state.room_id.lock().unwrap() = room_id;
    *state.quality.lock().unwrap() = quality;
    *state.line.lock().unwrap() = line;
    *state.huya_fallback_line.lock().unwrap() = None;
    Ok(())
}

// Command to start Douyu danmaku listener
#[tauri::command]
async fn start_danmaku_listener(
    room_id: String,
    window: tauri::Window,
    danmaku_handles: tauri::State<'_, DouyuDanmakuHandles>,
) -> Result<(), String> {
    // Business rule: only one room at a time. Always stop any previous listener first.
    let previous_sender = {
        let mut lock = danmaku_handles.0.lock().unwrap();
        lock.take()
    };
    if let Some(sender) = previous_sender {
        let _ = sender.send(());
    }

    let (stop_tx, stop_rx) = oneshot::channel();
    {
        let mut lock = danmaku_handles.0.lock().unwrap();
        *lock = Some(stop_tx);
    }

    let window_clone = window.clone();
    let room_id_clone = room_id.clone();
    tokio::spawn(async move {
        let mut client = platforms::douyu::danmu_start::DanmakuClient::new(
            &room_id_clone,
            window_clone,
            stop_rx, // Pass the receiver part of the oneshot channel
        );
        if let Err(e) = client.start().await {
            eprintln!(
                "[Rust Main] Douyu danmaku client for room {} failed: {}",
                room_id_clone, e
            );
        }
    });

    Ok(())
}

// Command to stop Douyu danmaku listener
#[tauri::command]
async fn stop_danmaku_listener(
    room_id: String,
    danmaku_handles: tauri::State<'_, DouyuDanmakuHandles>,
) -> Result<(), String> {
    // The `room_id` parameter is kept for frontend compatibility.
    // This backend is single-instance, so we always stop the current listener (if any).
    let sender = {
        let mut lock = danmaku_handles.0.lock().unwrap();
        lock.take()
    };
    if let Some(sender) = sender {
        match sender.send(()) {
            Ok(_) => Ok(()),
            Err(_) => Err(format!(
                "Failed to stop Douyu danmaku listener (requested room {}): receiver dropped.",
                room_id
            )),
        }
    } else {
        Ok(())
    }
}

// search_anchor seems fine, assuming douyu::search_anchor is correct
#[tauri::command]
async fn search_anchor(keyword: String) -> Result<String, String> {
    platforms::douyu::perform_anchor_search(&keyword)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_in_default_browser(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("URL is empty.".to_string());
    }
    app.opener()
        .open_url(trimmed, None::<String>)
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
fn heal_main_window_geometry(app: &tauri::AppHandle) {
    use std::sync::atomic::{AtomicU32, Ordering};
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let attempts = AtomicU32::new(0);
    let check = move |w: &tauri::WebviewWindow| {
        if attempts.load(Ordering::SeqCst) >= 3 {
            return;
        }
        let (Ok(size), Ok(pos)) = (w.inner_size(), w.outer_position()) else {
            return;
        };
        let degenerate = size.width < 200 || size.height < 150;
        let monitors = w.available_monitors().unwrap_or_default();
        let off_screen = !degenerate
            && !monitors.iter().any(|m| {
                let mp = m.position();
                let ms = m.size();
                let (mx, my) = (mp.x as i64, mp.y as i64);
                let (x, y) = (pos.x as i64, pos.y as i64);
                let (w, h) = (size.width as i64, size.height as i64);
                x < mx + ms.width as i64 && x + w > mx && y < my + ms.height as i64 && y + h > my
            });
        if !degenerate && !off_screen {
            return;
        }
        let n = attempts.fetch_add(1, Ordering::SeqCst) + 1;
        crate::tl!(
            "window",
            "[window] skip, 窗口几何不可用, 重置为默认 1440x810 居中, attempt: {}, size: {}x{}, pos: ({}, {}), degenerate: {}, offScreen: {}, monitors: {}",
            n, size.width, size.height, pos.x, pos.y, degenerate, off_screen, monitors.len()
        );
        if let Ok(Some(m)) = w.primary_monitor() {
            let scale = m.scale_factor();
            let pw = (1440.0 * scale) as u32;
            let ph = (810.0 * scale) as u32;
            let mp = m.position();
            let ms = m.size();
            let x = mp.x + (ms.width as i32 - pw as i32) / 2;
            let y = mp.y + (ms.height as i32 - ph as i32) / 2;
            let _ = w.set_size(tauri::PhysicalSize::new(pw, ph));
            let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
        } else {
            let _ = w.set_size(tauri::LogicalSize::new(1440.0, 810.0));
            let _ = w.center();
        }
    };
    check(&window);
    let event_window = window.clone();
    window.on_window_event(move |e| {
        if matches!(
            e,
            tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_)
        ) {
            check(&event_window);
        }
    });
}

fn build_update_install_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("update-install")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin("com.dtv.app", "UpdateInstallPlugin")?;
            Ok(())
        })
        .build()
}

// Main function corrected
pub fn run_app() {
    logging::init();
    // Always on: the GUI app's stdout is discarded when launched by double
    // click, and field failures ("看着看着就停了") can only be diagnosed from a
    // persisted log the user can send back.
    telemetry::init_session(env!("CARGO_PKG_VERSION"));
    panic::set_hook(Box::new(|info| {
        eprintln!("[panic] {}", info);
    }));
    // Create a new HTTP client instance to be managed by Tauri
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36")
        .http1_only()
        .connect_timeout(Duration::from_secs(15))
        .no_proxy()
        .timeout(Duration::from_secs(45))
        .build()
        .expect("Failed to create reqwest client");
    let follow_http_client = FollowHttpClient::new().expect("Failed to create follow http client");

    let builder = tauri::Builder::default()
            .plugin(tauri_plugin_os::init())
            .plugin(tauri_plugin_opener::init())
            .plugin(build_update_install_plugin());
            #[cfg(not(target_os = "android"))]
            let builder = builder.plugin(tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED
                )
                .build());
            builder.setup(|_app| {
                // Apply macOS vibrancy to the main window when running on macOS
                #[cfg(target_os = "macos")]
                {
                    use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};
                    if let Some(window) = _app.get_webview_window("main") {
                        match apply_vibrancy(&window, NSVisualEffectMaterial::HudWindow, None, None) {
                            Ok(_) => println!("vibrancy applied successfully"),
                            Err(e) => eprintln!("vibrancy error: {:?}", e),
                        }
                    }
                }
                #[cfg(not(target_os = "android"))]
                heal_main_window_geometry(_app.handle());
                Ok(())
            })
            .manage(client) // Manage the reqwest client
            .manage(follow_http_client.clone()) // 专用关注刷新客户端，避免占用默认连接池
            .manage(DouyuDanmakuHandles::default()) // Manage new DouyuDanmakuHandles
            .manage(DouyinDanmakuState::default()) // Manage DouyinDanmakuState
            .manage(HuyaDanmakuState::default()) // Manage HuyaDanmakuState
            .manage(platforms::common::BilibiliDanmakuState::default()) // Manage BilibiliDanmakuState
            .manage({
                let s = StreamUrlStore::default();
                *s.huya_follow_http.lock().unwrap() = Some(follow_http_client);
                s
            })
            .manage(proxy::ProxyServerHandle::default())
            .manage(platforms::bilibili::state::BilibiliState::default())
            .manage(lan_sync::LanSyncServerState::default())
            .invoke_handler(tauri::generate_handler![
                get_stream_url_cmd,
                frontend_log,
                rect_debug_enabled,
                cast_auto_open,
                get_stream_url_with_quality_cmd,
                set_stream_url_cmd,
                search_anchor,
                config_transfer::save_config_export,
                config_transfer::pick_config_import,
                sync_transfer::export_lan_sync_json_to_desktop,
                sync_transfer::pick_lan_sync_json_import,
                sync_transfer::import_latest_lan_sync_json_from_desktop,
                cloud_sync::cloud_sync_push,
                cloud_sync::cloud_sync_pull,
                cloud_sync::cloud_sync_test,
                lan_sync::lan_sync_start_server,
                lan_sync::lan_sync_stop_server,
                lan_sync::lan_sync_status,
                lan_sync::lan_sync_token,
                lan_sync::lan_sync_discover,
                lan_sync::lan_sync_fetch_manifest,
                lan_sync::lan_sync_fetch_payload,
                start_danmaku_listener,      // Douyu danmaku start
                stop_danmaku_listener,       // Douyu danmaku stop
                start_douyin_danmu_listener, // Added Douyin danmaku listener command
                stop_douyin_danmu_listener,  // Added Douyin danmaku stop command
                start_huya_danmaku_listener, // Added Huya danmaku listener command
                stop_huya_danmaku_listener,  // Added Huya danmaku stop command
                platforms::bilibili::danmaku::start_bilibili_danmaku_listener,
                platforms::bilibili::danmaku::stop_bilibili_danmaku_listener,
                proxy::start_proxy,
                proxy::stop_proxy,
                proxy::proxy_renew_upstream,
                proxy::report_client_buffer,
                proxy::start_static_proxy_server,
                cast::get_cast_info,
                dlna::discover_dlna_devices,
                dlna::push_to_dlna,
                fetch_categories,
                fetch_live_list,
                fetch_live_list_for_cate3,
                fetch_douyu_room_info,
                fetch_three_cate,
                generate_douyin_ms_token,
                fetch_douyin_partition_rooms,
                get_douyin_live_stream_url,
                get_douyin_live_stream_url_with_quality,
                fetch_douyin_room_info,
                fetch_douyin_streamer_info,
                fetch_huya_live_list,
                platforms::huya::danmaku::fetch_huya_join_params,
                platforms::huya::stream_url::get_huya_unified_cmd,
                platforms::bilibili::state::generate_bilibili_w_webid,
                platforms::bilibili::live_list::fetch_bilibili_live_list,
                platforms::bilibili::stream_url::get_bilibili_live_stream_url_with_quality,
                platforms::bilibili::streamer_info::fetch_bilibili_streamer_info,
                platforms::bilibili::cookie::get_bilibili_cookie,
                platforms::bilibili::cookie::bootstrap_bilibili_cookie,
                platforms::common::platform_cookie::get_platform_cookie,
                platforms::common::platform_cookie::set_platform_cookie,
                platforms::common::platform_cookie::close_webview_window_by_label,
                platforms::bilibili::search::search_bilibili_rooms,
                platforms::huya::search::search_huya_anchors,
                open_in_default_browser,
                version_check::check_version_cmd,
                update_install::download_update_cmd,
                update_install::install_update_cmd,
            ])
            .run(tauri::generate_context!())
            .expect("error while running tauri application");
}


#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    run_app();
}
