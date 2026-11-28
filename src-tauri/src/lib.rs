mod proc;
mod pty;
mod workspace;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|_window, event| {
            // The webview may already be gone. Kill anything the close hook did not reach.
            // CloseRequested is too early: the user can still cancel the unsaved-files prompt.
            if matches!(event, tauri::WindowEvent::Destroyed) {
                workspace::shutdown_execs();
                let _ = pty::pty_kill();
            }
        })
        .invoke_handler(tauri::generate_handler![
            workspace::workspace_list,
            workspace::workspace_files,
            workspace::workspace_search_begin,
            workspace::workspace_search_cancel,
            workspace::workspace_search,
            workspace::workspace_read,
            workspace::workspace_exists,
            workspace::workspace_locate,
            workspace::workspace_reveal,
            workspace::workspace_create_file,
            workspace::workspace_write,
            workspace::workspace_remove,
            workspace::workspace_rename,
            workspace::workspace_mkdir,
            workspace::workspace_exec,
            workspace::pytest_addopts,
            workspace::workspace_exec_cancel,
            workspace::workspace_exec_cancel_all,
            workspace::workspace_prepare_sample,
            workspace::workspace_create_project,
            pty::pty_start,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Super Agent");
}
