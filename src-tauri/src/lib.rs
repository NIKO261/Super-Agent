mod pty;
mod workspace;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            workspace::workspace_list,
            workspace::workspace_files,
            workspace::workspace_read,
            workspace::workspace_write,
            workspace::workspace_remove,
            workspace::workspace_rename,
            workspace::workspace_mkdir,
            workspace::workspace_exec,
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
