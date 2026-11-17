/// Kill `pid` and the commands it started.
/// A shell is the process we spawned; `sleep` or a nested `powershell.exe` is not.
pub fn kill_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "linux")]
    kill_descendants(pid);
    #[cfg(unix)]
    unsafe {
        // The child is started in its own process group, so a negative pid
        // reaches grandchildren that forked after the /proc snapshot.
        let _ = libc::kill(-(pid as i32), libc::SIGKILL);
        let _ = libc::kill(pid as i32, libc::SIGKILL);
    }
    #[cfg(windows)]
    kill_windows_tree(pid);
}

#[cfg(target_os = "linux")]
fn kill_descendants(pid: u32) {
    fn walk(pid: u32, depth: u32) {
        if depth > 32 {
            return;
        }
        for child in direct_children(pid) {
            walk(child, depth + 1);
            unsafe {
                let _ = libc::kill(child as i32, libc::SIGKILL);
            }
        }
    }
    walk(pid, 0);
}

#[cfg(target_os = "linux")]
fn direct_children(parent: u32) -> Vec<u32> {
    let mut kids = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return kids;
    };
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if ppid(pid) == Some(parent) {
            kids.push(pid);
        }
    }
    kids
}

#[cfg(target_os = "linux")]
fn ppid(pid: u32) -> Option<u32> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    for line in text.lines() {
        let Some(rest) = line.strip_prefix("PPid:") else {
            continue;
        };
        return rest.trim().parse().ok();
    }
    None
}

#[cfg(windows)]
fn kill_windows_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    // CREATE_NO_WINDOW. taskkill /T ends powershell.exe and the commands it started.
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let _ = Command::new("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}
