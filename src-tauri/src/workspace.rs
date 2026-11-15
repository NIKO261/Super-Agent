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
/// File search and the command palette share this walk. The cap is high enough for a real repo
/// and still bounded so a giant tree cannot be read into the webview all at once.
const MAX_FILES: usize = 20_000;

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
    if out.len() >= MAX_FILES {
        return Ok(());
    }
    for item in fs::read_dir(dir).map_err(|error| error.to_string())? {
        if out.len() >= MAX_FILES {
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

/// Runs off the UI thread. A sync command would freeze the webview for the whole PowerShell call.
#[tauri::command]
pub async fn workspace_exec(cwd: String, command: String) -> Result<ExecOut, String> {
    tauri::async_runtime::spawn_blocking(move || run_exec(&cwd, &command))
        .await
        .map_err(|error| error.to_string())?
}

fn run_exec(cwd: &str, command: &str) -> Result<ExecOut, String> {
    let cwd = PathBuf::from(cwd);
    if !cwd.is_dir() {
        return Err("not a directory".into());
    }
    let mut child = shell(&cwd, command)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| error.to_string())?;
    let mut stdout = child.stdout.take().ok_or("no stdout")?;
    let mut stderr = child.stderr.take().ok_or("no stderr")?;
    let out_thread = thread::spawn(move || read_capped(&mut stdout, 120_000));
    let err_thread = thread::spawn(move || read_capped(&mut stderr, 40_000));
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break status;
        }
        if started.elapsed() > Duration::from_secs(20) {
            let _ = child.kill();
            let _ = child.wait();
            let output = combine(out_thread.join().unwrap_or_default(), err_thread.join().unwrap_or_default());
            return Err(if output.is_empty() { "timeout".into() } else { format!("timeout\n{output}") });
        }
        thread::sleep(Duration::from_millis(30));
    };
    Ok(ExecOut {
        code: status.code().unwrap_or(1),
        output: combine(out_thread.join().unwrap_or_default(), err_thread.join().unwrap_or_default()),
    })
}

fn combine(mut output: String, err: String) -> String {
    if !err.is_empty() {
        if !output.is_empty() {
            output.push('\n');
        }
        output.push_str(&err);
    }
    output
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

/// Keep reading after the cap so a chatty command can exit. Stopping early fills the pipe and the
/// process blocks until the 20s timeout, which used to throw away the output we already had.
fn read_capped(reader: &mut dyn Read, max: usize) -> String {
    let mut buffer = [0u8; 8192];
    let mut out = Vec::new();
    let mut extra = 0usize;
    loop {
        match reader.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(size) => {
                if out.len() < max {
                    let take = size.min(max - out.len());
                    out.extend_from_slice(&buffer[..take]);
                    extra += size - take;
                } else {
                    extra += size;
                }
            }
        }
    }
    let mut text = String::from_utf8_lossy(&out).into_owned();
    if extra > 0 {
        text.push_str(&format!("\n# +{extra}b"));
    }
    text
}

/// Create an empty project directory. Refuses an existing destination and writes no sample files.
#[tauri::command]
pub fn workspace_create_project(parent: String, name: String) -> Result<String, String> {
    let name = validate_project_name(&name)?;
    let parent = PathBuf::from(&parent);
    if !parent.is_dir() {
        return Err("parent missing".into());
    }
    let dest = parent.join(&name);
    if dest.exists() {
        return Err("exists".into());
    }
    fs::create_dir(&dest).map_err(|error| {
        if error.kind() == std::io::ErrorKind::PermissionDenied {
            "permission".into()
        } else {
            error.to_string()
        }
    })?;
    Ok(dest.to_string_lossy().into_owned())
}

fn validate_project_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("empty".into());
    }
    if trimmed.len() > 80 || trimmed == "." || trimmed == ".." || trimmed.ends_with('.') || trimmed.ends_with(' ') {
        return Err("invalid".into());
    }
    if trimmed.chars().any(|ch| {
        ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
    }) {
        return Err("invalid".into());
    }
    let stem = trimmed.split('.').next().unwrap_or(trimmed).to_ascii_lowercase();
    const RESERVED: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    if RESERVED.contains(&stem.as_str()) {
        return Err("invalid".into());
    }
    Ok(trimmed.to_string())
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
    use super::{normalize_rel, run_exec, workspace_create_project, workspace_list};
    use std::fs;
    use std::time::{Duration, Instant};

    #[test]
    fn rejects_parent_escape() {
        assert!(normalize_rel("../secret").is_err());
        assert_eq!(normalize_rel("src/../src/duration.js").unwrap(), std::path::PathBuf::from("src/duration.js"));
    }

    #[test]
    fn lists_every_file_in_a_large_directory() {
        let dir = std::env::temp_dir().join(format!("super-agent-list-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for index in 0..250 {
            fs::write(dir.join(format!("f{index:03}.txt")), "x").unwrap();
        }
        let entries = workspace_list(dir.to_string_lossy().into(), String::new()).unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(entries.len(), 250);
    }

    #[test]
    fn large_command_output_is_clipped_instead_of_timing_out() {
        let command = if cfg!(windows) {
            "'a' * 200000"
        } else {
            "dd if=/dev/zero bs=200000 count=1 status=none | tr '\\0' a"
        };
        let started = Instant::now();
        let result = run_exec(&std::env::temp_dir().to_string_lossy(), command).unwrap();
        assert!(started.elapsed() < Duration::from_secs(15), "output should be drained, not blocked until timeout");
        assert_eq!(result.code, 0);
        assert!(result.output.contains('a'));
        assert!(result.output.contains("# +"));
    }

    #[test]
    fn creates_an_empty_project_and_refuses_to_overwrite() {
        let parent = std::env::temp_dir().join(format!("super-agent-new-{}", std::process::id()));
        let _ = fs::remove_dir_all(&parent);
        fs::create_dir_all(&parent).unwrap();
        let created = workspace_create_project(parent.to_string_lossy().into(), "notes".into()).unwrap();
        let dest = parent.join("notes");
        assert_eq!(created, dest.to_string_lossy());
        assert!(dest.is_dir());
        assert_eq!(fs::read_dir(&dest).unwrap().count(), 0);
        let again = workspace_create_project(parent.to_string_lossy().into(), "notes".into());
        assert!(again.unwrap_err().contains("exists"));
        assert!(workspace_create_project(parent.to_string_lossy().into(), "../outside".into()).is_err());
        assert!(workspace_create_project(parent.to_string_lossy().into(), "con".into()).is_err());
        assert!(workspace_create_project(parent.join("missing").to_string_lossy().into(), "notes".into())
            .unwrap_err()
            .contains("parent missing"));
        let _ = fs::remove_dir_all(&parent);
    }
}
