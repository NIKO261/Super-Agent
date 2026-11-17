use crate::proc::kill_tree;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::io::{Read, Write};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    /// Killed explicitly when the session is torn down. Dropping the master is not enough.
    child: Box<dyn Child + Send + Sync>,
}

static PTY: Mutex<Option<Session>> = Mutex::new(None);

#[tauri::command]
pub fn pty_start(app: AppHandle, cwd: String, cols: u16, rows: u16) -> Result<(), String> {
    pty_kill()?;
    let system = native_pty_system();
    let pair = system
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|error| error.to_string())?;
    let mut command = if cfg!(windows) {
        let mut command = CommandBuilder::new("powershell.exe");
        command.arg("-NoLogo");
        command
    } else {
        let mut command = CommandBuilder::new("bash");
        command.arg("-l");
        command
    };
    if !cwd.is_empty() && cwd != "." {
        command.cwd(cwd);
    }
    let child = pair.slave.spawn_command(command).map_err(|error| error.to_string())?;
    let mut reader = pair.master.try_clone_reader().map_err(|error| error.to_string())?;
    let writer = pair.master.take_writer().map_err(|error| error.to_string())?;
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(size) => {
                    let data = String::from_utf8_lossy(&buffer[..size]).to_string();
                    if app.emit("pty-output", data).is_err() {
                        break;
                    }
                }
            }
        }
    });
    *PTY.lock().map_err(|_| "pty busy")? = Some(Session { master: pair.master, writer, child });
    Ok(())
}

impl Drop for Session {
    fn drop(&mut self) {
        // Dropping the pty master does not reliably kill powershell.exe, and on Windows
        // TerminateProcess leaves grandchildren running. Kill the tree, then reap.
        if let Some(pid) = self.child.process_id() {
            kill_tree(pid);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[tauri::command]
pub fn pty_write(data: String) -> Result<(), String> {
    let mut guard = PTY.lock().map_err(|_| "pty busy")?;
    let session = guard.as_mut().ok_or("pty closed")?;
    session.writer.write_all(data.as_bytes()).map_err(|error| error.to_string())?;
    session.writer.flush().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn pty_resize(cols: u16, rows: u16) -> Result<(), String> {
    let guard = PTY.lock().map_err(|_| "pty busy")?;
    let session = guard.as_ref().ok_or("pty closed")?;
    session
        .master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn pty_kill() -> Result<(), String> {
    let mut guard = PTY.lock().map_err(|_| "pty busy")?;
    // Session::drop kills the shell. Clearing the slot is what tears it down.
    *guard = None;
    Ok(())
}
