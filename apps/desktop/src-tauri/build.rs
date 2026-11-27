fn main() {
    // Only these application commands exist; each needs an explicit capability permission
    // (src-tauri/capabilities/default.json), so the webview cannot call anything else.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "db_exec",
                "db_run",
                "db_all",
                "secret_get",
                "secret_set",
                "secret_delete",
                "notif_status",
                "notif_list",
                "notif_schedule",
                "notif_cancel",
                "notif_history_count",
                "set_close_to_tray",
                "show_main_window",
                "quit_app",
                "open_external",
                "file_transfer_get_local_ips",
                "file_transfer_start_server",
                "file_transfer_stop_server",
                "file_transfer_send_files",
                "file_transfer_cancel",
                "file_transfer_pick_files",
                "file_transfer_pick_save_dir",
                "file_transfer_start_discovery",
                "file_transfer_stop_discovery",
                "log_from_js",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
