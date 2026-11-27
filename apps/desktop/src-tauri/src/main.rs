// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// Forwards activation to the running instance via Tauri's single-instance window.
/// This triggers Tauri's single_instance plugin callback in the primary process,
/// which properly calls `show_main()` (unminimize, show, set_focus) on the actual webview.
#[cfg(windows)]
fn forward_to_existing_instance() -> bool {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows::Win32::System::DataExchange::COPYDATASTRUCT;
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, FindWindowW, GetWindowThreadProcessId, SendMessageTimeoutW,
        SMTO_NORMAL, WM_COPYDATA,
    };

    let class_name = HSTRING::from("app.lifesync.desktop-sic");
    let window_name = HSTRING::from("app.lifesync.desktop-siw");

    let hwnd = unsafe { FindWindowW(&class_name, &window_name).unwrap_or_default() };
    if hwnd == HWND::default() {
        return false;
    }

    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid != 0 {
            let _ = AllowSetForegroundWindow(pid);
        }

        // Build cwd and args separated by NUL, without trailing terminator (Tauri single-instance protocol)
        let mut data = std::env::current_dir()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        for arg in std::env::args() {
            data.push('\0');
            data.push_str(&arg);
        }
        let bytes = data.as_bytes();
        let cds = COPYDATASTRUCT {
            dwData: 1543, // WMCOPYDATA_SINGLE_INSTANCE_DATA_NUL
            cbData: bytes.len() as u32,
            lpData: bytes.as_ptr() as *mut _,
        };

        let mut result = 0usize;
        let sent = SendMessageTimeoutW(
            hwnd,
            WM_COPYDATA,
            WPARAM(0),
            LPARAM(&cds as *const _ as _),
            SMTO_NORMAL,
            5000,
            Some(&mut result),
        );
        sent.0 != 0
    }
}

/// Enforces a single running instance using a Windows named mutex.
///
/// Uses `CreateMutexW` with `bInitialOwner = false`.
///   - GetLastError() == ERROR_ALREADY_EXISTS  →  another live process holds the mutex.
///     We attempt to forward focus to its single-instance window.
///     If forwarding succeeds, we exit cleanly.
///     If forwarding fails (e.g. stale/zombie lock without window), we continue as primary.
///   - Otherwise we are the primary instance; the returned HANDLE must stay alive
///     for the whole process lifetime.
#[cfg(windows)]
fn ensure_single_instance() -> Option<windows::Win32::Foundation::HANDLE> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;

    let mutex_name = HSTRING::from("Local\\LifeSync_SingleInstance_v1");
    let handle = unsafe { CreateMutexW(None, false, &mutex_name) };

    match handle {
        Err(e) => {
            lifesync_desktop_lib::log_debug(&format!(
                "Single-instance: CreateMutexW error ({:?}); running anyway.",
                e
            ));
            None
        }
        Ok(h) => {
            if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
                lifesync_desktop_lib::log_debug(
                    "Single-instance: existing instance detected; attempting to forward focus...",
                );
                if forward_to_existing_instance() {
                    lifesync_desktop_lib::log_debug(
                        "Single-instance: successfully forwarded to running window; exiting.",
                    );
                    unsafe {
                        let _ = CloseHandle(h);
                    }
                    return None;
                } else {
                    lifesync_desktop_lib::log_debug(
                        "Single-instance: could not find active window (stale process); continuing as primary.",
                    );
                }
            }
            lifesync_desktop_lib::log_debug("Single-instance: acquired mutex → primary instance.");
            Some(h)
        }
    }
}

fn main() {
    lifesync_desktop_lib::log_debug("=== main() starting ===");

    // Keep the mutex guard alive for the whole process lifetime.
    // If another live instance is running with an active window, we yield to it and exit.
    #[cfg(windows)]
    let _mutex_guard = match ensure_single_instance() {
        Some(h) => Some(h),
        None => return,
    };

    std::panic::set_hook(Box::new(|info| {
        let backtrace = std::backtrace::Backtrace::capture();
        let msg = format!("PANIC: {}\nBacktrace:\n{}", info, backtrace);
        lifesync_desktop_lib::log_debug(&msg);
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let _ = std::fs::write(dir.join("lifesync_crash.log"), &msg);
            }
        }
        let _ = std::fs::write(std::env::temp_dir().join("lifesync_crash.log"), &msg);
    }));

    lifesync_desktop_lib::run();
    lifesync_desktop_lib::log_debug("=== main() finished ===");
}
