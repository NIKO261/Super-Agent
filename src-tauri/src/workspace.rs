use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tauri::Manager;

const SKIP: &[&str] = &["node_modules", ".git", "dist", "target", ".next"];

#[derive(Serialize)]
pub struct Entry {
    path: String,
    name: String,
    kind: String,
    bytes: u64,
}

pub fn normalize_rel(input: &str) -> Result<PathBuf, String> {
    let mut out = PathBuf::new();
    for part in input.replace('\\', "/").split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            if !out.pop() {
                return Err("escapes workspace".into());
            }
            continue;
        }
        if part.contains(':') || part.contains('\0') {
            return Err("bad path".into());
        }
        out.push(part);
    }
    Ok(out)
}

fn resolve(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let full = root.join(normalize_rel(rel)?);
    if full.exists() {
        let root_canon = root.canonicalize().map_err(|error| error.to_string())?;
        let canon = full.canonicalize().map_err(|error| error.to_string())?;
        if !canon.starts_with(&root_canon) {
            return Err("escapes workspace".into());
        }
        return Ok(canon);
    }
    if let Some(parent) = full.parent() {
        if parent.exists() {
            let root_canon = root.canonicalize().map_err(|error| error.to_string())?;
            let parent_canon = parent.canonicalize().map_err(|error| error.to_string())?;
            if !parent_canon.starts_with(&root_canon) {
                return Err("escapes workspace".into());
            }
        }
    }
    Ok(full)
}

fn rel_string(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

#[tauri::command]
pub fn workspace_list(root: String, dir: String) -> Result<Vec<Entry>, String> {
    let root = PathBuf::from(root);
    let folder = resolve(&root, &dir)?;
    let mut entries = Vec::new();
    for item in fs::read_dir(&folder).map_err(|error| error.to_string())? {
        let item = item.map_err(|error| error.to_string())?;
        let name = item.file_name().to_string_lossy().to_string();
        let is_dir = item.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        let bytes = if is_dir { 0 } else { item.metadata().map(|meta| meta.len()).unwrap_or(0) };
        entries.push(Entry {
            path: if dir.is_empty() { name.clone() } else { format!("{dir}/{name}") },
            name,
            kind: if is_dir { "dir" } else { "file" }.into(),
            bytes,
        });
    }
    entries.sort_by(|a, b| a.kind.cmp(&b.kind).then(a.name.cmp(&b.name)));
    if entries.len() > 200 {
        entries.truncate(200);
    }
    Ok(entries)
}

#[tauri::command]
pub fn workspace_files(root: String) -> Result<Vec<Entry>, String> {
    let root = PathBuf::from(root);
    let mut entries = Vec::new();
    walk(&root, &root, &mut entries)?;
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<Entry>) -> Result<(), String> {
    if out.len() >= 2000 {
        return Ok(());
    }
    for item in fs::read_dir(dir).map_err(|error| error.to_string())? {
        if out.len() >= 2000 {
            break;
        }
        let item = item.map_err(|error| error.to_string())?;
        let name = item.file_name().to_string_lossy().to_string();
        if SKIP.contains(&name.as_str()) {
            continue;
        }
        let path = item.path();
        if path.is_dir() {
            walk(root, &path, out)?;
        } else {
            out.push(Entry {
                path: rel_string(root, &path),
                name,
                kind: "file".into(),
                bytes: item.metadata().map(|meta| meta.len()).unwrap_or(0),
            });
        }
    }
    Ok(())
}

#[tauri::command]
pub fn workspace_read(root: String, path: String) -> Result<String, String> {
    let full = resolve(&PathBuf::from(root), &path)?;
    fs::read_to_string(full).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn workspace_write(root: String, path: String, content: String) -> Result<(), String> {
    let full = resolve(&PathBuf::from(root), &path)?;
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(full, content).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn workspace_remove(root: String, path: String) -> Result<(), String> {
    let full = resolve(&PathBuf::from(root), &path)?;
    if full.is_dir() {
        fs::remove_dir_all(full).map_err(|error| error.to_string())
    } else {
        fs::remove_file(full).map_err(|error| error.to_string())
    }
}

#[tauri::command]
pub fn workspace_rename(root: String, from: String, to: String) -> Result<(), String> {
    let root = PathBuf::from(root);
    let source = resolve(&root, &from)?;
    let target = resolve(&root, &to)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::rename(source, target).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn workspace_mkdir(root: String, path: String) -> Result<(), String> {
    let full = resolve(&PathBuf::from(root), &path)?;
    fs::create_dir_all(full).map_err(|error| error.to_string())
}

#[derive(Serialize)]
pub struct ExecOut {
    code: i32,
    output: String,
}

#[tauri::command]
pub fn workspace_exec(cwd: String, command: String) -> Result<ExecOut, String> {
    let cwd = PathBuf::from(&cwd);
    if !cwd.is_dir() {
        return Err("not a directory".into());
    }
    let mut child = shell(&cwd, &command)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| error.to_string())?;
    let mut stdout = child.stdout.take().ok_or("no stdout")?;
    let mut stderr = child.stderr.take().ok_or("no stderr")?;
    let out_thread = thread::spawn(move || read_limited(&mut stdout, 120_000));
    let err_thread = thread::spawn(move || read_limited(&mut stderr, 40_000));
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break status;
        }
        if started.elapsed() > Duration::from_secs(20) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("timeout".into());
        }
        thread::sleep(Duration::from_millis(30));
    };
    let mut output = out_thread.join().unwrap_or_default();
    let err = err_thread.join().unwrap_or_default();
    if !err.is_empty() {
        if !output.is_empty() {
            output.push('\n');
        }
        output.push_str(&err);
    }
    Ok(ExecOut {
        code: status.code().unwrap_or(1),
        output,
    })
}

fn shell(cwd: &Path, command: &str) -> Command {
    let mut cmd = if cfg!(windows) {
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        cmd
    } else {
        let mut cmd = Command::new("bash");
        cmd.args(["-lc", command]);
        cmd
    };
    cmd.current_dir(cwd);
    cmd
}

fn read_limited(reader: &mut dyn Read, max: usize) -> String {
    let mut buffer = [0u8; 4096];
    let mut out = Vec::new();
    while out.len() < max {
        match reader.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(size) => {
                let take = size.min(max - out.len());
                out.extend_from_slice(&buffer[..take]);
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[tauri::command]
pub fn workspace_prepare_sample(app: AppHandle, files: std::collections::HashMap<String, String>, force: bool) -> Result<String, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("lumen");
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    for (rel, content) in files {
        let path = resolve(&dir, &rel)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        if force || !path.exists() {
            fs::write(path, content).map_err(|error| error.to_string())?;
        }
    }
    Ok(dir.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::normalize_rel;

    #[test]
    fn rejects_parent_escape() {
        assert!(normalize_rel("../secret").is_err());
        assert_eq!(normalize_rel("src/../src/duration.js").unwrap(), std::path::PathBuf::from("src/duration.js"));
    }
}
