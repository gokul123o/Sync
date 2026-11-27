mod db;
mod external;
pub mod file_transfer;
mod secrets;
mod toast;

use std::fs::OpenOptions;
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;

pub fn log_debug(msg: &str) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| format!("{}.{:03}", d.as_secs(), d.subsec_millis()))
        .unwrap_or_else(|_| "0".into());
    let line = format!("[{}] [PID {}] {}\n", now, std::process::id(), msg);
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let _ = OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("lifesync_debug.log"))
                .and_then(|mut f| f.write_all(line.as_bytes()));
        }
    }
    let _ = OpenOptions::new()
        .create(true)
        .append(true)
        .open(std::env::temp_dir().join("lifesync_debug.log"))
        .and_then(|mut f| f.write_all(line.as_bytes()));
}

/// "Close button hides to tray" preference, mirrored from the user's saved setting by the webview.
/// Default false: closing the window quits the app (scheduled toasts are owned by Windows and still fire).
struct CloseToTray(AtomicBool);

fn show_main(app: &AppHandle) {
    log_debug("show_main called");
    if let Some(w) = app.get_webview_window("main") {
        log_debug("show_main: found 'main' window");
        let unmin_res = w.unminimize();
        log_debug(&format!("show_main: unminimize result = {:?}", unmin_res));
        let show_res = w.show();
        log_debug(&format!("show_main: show result = {:?}", show_res));
        let focus_res = w.set_focus();
        log_debug(&format!("show_main: set_focus result = {:?}", focus_res));
        let is_vis = w.is_visible();
        log_debug(&format!("show_main: is_visible = {:?}", is_vis));
    } else {
        log_debug("show_main: 'main' window NOT FOUND!");
    }
}

#[tauri::command]
fn set_close_to_tray(state: tauri::State<'_, CloseToTray>, enabled: bool) {
    state.0.store(enabled, Ordering::SeqCst);
}

#[tauri::command]
fn show_main_window(app: AppHandle) {
    show_main(&app);
}

#[tauri::command]
fn log_from_js(msg: String) {
    log_debug(&format!("[JS] {}", msg));
}

/// Fully exits the process (window, tray and background timers).
#[tauri::command]
fn quit_app(app: AppHandle) {
    log_debug("quit_app invoked from frontend!");
    app.exit(0);
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open LifeSync", true, None::<&str>)?;
    let sync = MenuItem::with_id(app, "sync", "Sync now", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit LifeSync", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &sync, &sep, &quit])?;
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("LifeSync")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "sync" => {
                let _ = app.emit("tray-sync", ());
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

pub fn run() {
    log_debug("run() entered");
    let app = tauri::Builder::default()
        // Second launches (toast clicks/buttons use lifesync:// URLs, or the user double-clicks the
        // shortcut) are forwarded to the running instance instead of starting another one.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            log_debug(&format!("single_instance callback: argv={:?}, cwd={:?}", argv, cwd));
            show_main(app);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--minimized"])))
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_websocket::init())
        .manage(CloseToTray(AtomicBool::new(false)))
        .setup(|app| {
            log_debug("setup() start");
            let dir = app.path().app_data_dir().map_err(|e| {
                log_debug(&format!("setup: app_data_dir error: {}", e));
                e.to_string()
            })?;
            log_debug(&format!("setup: app_data_dir = {:?}", dir));
            let conn = db::open(&dir.join("lifesync.db")).map_err(|e| {
                log_debug(&format!("setup: db::open error: {}", e));
                e
            })?;
            log_debug("setup: db opened successfully");
            app.manage(db::Db(Mutex::new(conn)));
            app.manage(file_transfer::TransferState(std::sync::Arc::new(
                file_transfer::TransferManager::new(),
            )));

            #[cfg(windows)]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let dl_res = app.deep_link().register_all();
                log_debug(&format!("setup: register_all deep link result = {:?}", dl_res));
                let notif_res = toast::notif_status();
                log_debug(&format!("setup: notif_status result = {:?}", notif_res));
            }

            let tray_res = build_tray(app.handle());
            log_debug(&format!("setup: build_tray result = {:?}", tray_res));
            tray_res?;

            // Autostart launches with --minimized: start in the tray instead of showing a window.
            let minimized = std::env::args().any(|a| a == "--minimized");
            log_debug(&format!("setup: minimized = {}", minimized));
            if minimized {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            } else {
                show_main(app.handle());
            }
            log_debug("setup() completed successfully");
            Ok(())
        })
        .on_window_event(|window, event| {
            log_debug(&format!("on_window_event: {:?} on window {}", event, window.label()));
            if let WindowEvent::CloseRequested { api, .. } = event {
                let to_tray = window.app_handle().state::<CloseToTray>().0.load(Ordering::SeqCst);
                log_debug(&format!("CloseRequested: to_tray = {}", to_tray));
                if to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    window.app_handle().exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            db::db_exec,
            db::db_run,
            db::db_all,
            secrets::secret_get,
            secrets::secret_set,
            secrets::secret_delete,
            toast::notif_status,
            toast::notif_list,
            toast::notif_schedule,
            toast::notif_cancel,
            toast::notif_history_count,
            set_close_to_tray,
            show_main_window,
            quit_app,
            external::open_external,
            file_transfer::file_transfer_get_local_ips,
            file_transfer::file_transfer_start_server,
            file_transfer::file_transfer_stop_server,
            file_transfer::file_transfer_send_files,
            file_transfer::file_transfer_cancel,
            file_transfer::file_transfer_pick_files,
            file_transfer::file_transfer_pick_save_dir,
            file_transfer::file_transfer_start_discovery,
            file_transfer::file_transfer_stop_discovery,
            log_from_js,
        ])
        .build(tauri::generate_context!())
        .expect("error while building LifeSync");

    app.run(|_app_handle, event| {
        match &event {
            tauri::RunEvent::ExitRequested { code, .. } => {
                log_debug(&format!("RunEvent::ExitRequested code={:?}", code));
            }
            tauri::RunEvent::Exit => {
                log_debug("RunEvent::Exit");
            }
            tauri::RunEvent::WindowEvent { label, event, .. } => {
                log_debug(&format!("RunEvent::WindowEvent label={} event={:?}", label, event));
            }
            _ => {}
        }
    });
}
