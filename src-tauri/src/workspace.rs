use crate::proc::kill_tree;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tauri::Manager;

/// Keep this list aligned with `SKIP_DIRS` in `src/search/skip.ts`.
const SKIP: &[&str] = &[
    "node_modules", ".git", "dist", "build", "target", ".next", "coverage", "out",
];
/// File search and the command palette share this walk. Past the cap the caller is told
/// the index was cut off, instead of looking like those files were never there.
const MAX_FILES: usize = 20_000;
const HARD_MAX_MATCHES: usize = 2_000;
const HARD_MAX_MILLIS: u64 = 30_000;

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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileList {
    files: Vec<Entry>,
    truncated: bool,
    limit: usize,
    unreadable: u32,
}

struct WalkState {
    files: Vec<Entry>,
    truncated: bool,
    unreadable: u32,
}

#[tauri::command]
pub fn workspace_files(root: String) -> Result<FileList, String> {
    collect_files(&PathBuf::from(root), MAX_FILES)
}

fn collect_files(root: &Path, limit: usize) -> Result<FileList, String> {
    let mut out = WalkState { files: Vec::new(), truncated: false, unreadable: 0 };
    walk(root, root, &mut out, limit, 0)?;
    out.files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(FileList { files: out.files, truncated: out.truncated, limit, unreadable: out.unreadable })
}

fn walk(root: &Path, dir: &Path, out: &mut WalkState, limit: usize, depth: usize) -> Result<(), String> {
    if out.files.len() >= limit {
        out.truncated = true;
        return Ok(());
    }
    if depth > 64 {
        return Ok(());
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) => {
            if dir == root {
                return Err(error.to_string());
            }
            out.unreadable += 1;
            return Ok(());
        }
    };
    for item in entries {
        if out.files.len() >= limit {
            out.truncated = true;
            break;
        }
        let item = match item {
            Ok(item) => item,
            Err(_) => {
                out.unreadable += 1;
                continue;
            }
        };
        let name = item.file_name().to_string_lossy().to_string();
        let path = item.path();
        if path.is_dir() {
            if SKIP.contains(&name.as_str()) {
                continue;
            }
            walk(root, &path, out, limit, depth + 1)?;
        } else {
            out.files.push(Entry {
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

/// True when `path` is already a file or directory. Uses the OS, so Windows treats another case as the same path.
#[tauri::command]
pub fn workspace_exists(root: String, path: String) -> Result<bool, String> {
    let full = resolve(&PathBuf::from(root), &path)?;
    Ok(full.exists())
}

const REVEAL_DESKTOP_ONLY: &str = "在资源管理器中显示只在 Windows 桌面版里可用";

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct LocatedPath {
    absolute: String,
    relative: String,
    kind: String,
    root: String,
}

/// Canonical path of `rel` inside `root`, using the same checks as `resolve`.
/// The target must exist. A missing file is `not found`, not a path Explorer could open.
pub fn locate_workspace(root: &Path, rel: &str) -> Result<LocatedPath, String> {
    let full = resolve(root, rel)?;
    if !full.exists() {
        return Err(format!("not found {rel}"));
    }
    let root_canon = root.canonicalize().map_err(|error| io_locate_error(rel, error))?;
    let canon = full.canonicalize().map_err(|error| io_locate_error(rel, error))?;
    if !canon.starts_with(&root_canon) {
        return Err("escapes workspace".into());
    }
    let relative = canon
        .strip_prefix(&root_canon)
        .unwrap_or(canon.as_path())
        .to_string_lossy()
        .replace('\\', "/");
    if relative.split('/').any(|part| part == ".." || part == ".") {
        return Err("escapes workspace".into());
    }
    let kind = if canon.is_dir() { "dir" } else { "file" };
    Ok(LocatedPath {
        absolute: strip_verbatim(&canon.to_string_lossy()),
        relative,
        kind: kind.to_string(),
        root: strip_verbatim(&root_canon.to_string_lossy()),
    })
}

fn io_locate_error(rel: &str, error: std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::NotFound {
        format!("not found {rel}")
    } else {
        error.to_string()
    }
}

fn strip_verbatim(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        return format!("\\\\{rest}");
    }
    if let Some(rest) = path.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    path.to_string()
}

/// `explorer /select,"<file>"` selects a file. `explorer "<folder>"` opens a folder.
/// `..`, quotes, and newlines are rejected so the command line cannot point somewhere else.
pub fn explorer_command_line(absolute: &str, kind: &str) -> Result<String, String> {
    Ok(format!("explorer {}", explorer_arg(absolute, kind)?))
}

fn explorer_arg(absolute: &str, kind: &str) -> Result<String, String> {
    let path = windows_explorer_path(absolute)?;
    match kind {
        "dir" => Ok(format!("\"{path}\"")),
        "file" => Ok(format!("/select,\"{path}\"")),
        _ => Err("bad path".into()),
    }
}

fn windows_explorer_path(absolute: &str) -> Result<String, String> {
    if absolute.contains('"') || absolute.contains('\n') || absolute.contains('\r') || absolute.contains('\0') {
        return Err("bad path".into());
    }
    // A trailing slash would escape the closing quote in `explorer "path\"`.
    let path = absolute.replace('/', "\\").trim_end_matches('\\').to_string();
    if path.is_empty() || path.split('\\').any(|part| part == ".." || part == ".") {
        return Err("escapes workspace".into());
    }
    Ok(path)
}

/// Build the Explorer command for a path that exists inside the workspace. Does not launch anything.
pub fn prepare_reveal(root: &Path, rel: &str) -> Result<String, String> {
    let located = locate_workspace(root, rel)?;
    explorer_command_line(&located.absolute, &located.kind)
}

#[tauri::command]
pub fn workspace_locate(root: String, path: String) -> Result<LocatedPath, String> {
    locate_workspace(Path::new(&root), &path)
}

/// Open Explorer on a file or folder inside the workspace.
/// A missing path or an escape fails before Explorer starts, so it cannot land on some other folder.
/// Off Windows this returns an error and does not launch a file manager.
#[tauri::command]
pub fn workspace_reveal(root: String, path: String) -> Result<(), String> {
    let command_line = prepare_reveal(Path::new(&root), &path)?;
    let arg = command_line.strip_prefix("explorer ").ok_or_else(|| "bad path".to_string())?;
    open_in_explorer(arg)
}

#[cfg(windows)]
fn open_in_explorer(arg: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    Command::new("explorer.exe")
        .raw_arg(arg)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
fn open_in_explorer(arg: &str) -> Result<(), String> {
    let _ = arg;
    Err(REVEAL_DESKTOP_ONLY.into())
}

/// Create a file that is not already there. `create_new` is atomic, so a path that appears after the
/// exists check is left untouched. Saving an open file still goes through `workspace_write`.
#[tauri::command]
pub fn workspace_create_file(root: String, path: String, content: String) -> Result<(), String> {
    let full = resolve(&PathBuf::from(&root), &path)?;
    if full.exists() {
        return Err("exists".into());
    }
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&full)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "exists".into()
            } else {
                error.to_string()
            }
        })?;
    if let Err(error) = file.write_all(content.as_bytes()) {
        drop(file);
        let _ = fs::remove_file(&full);
        return Err(error.to_string());
    }
    Ok(())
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
    // resolve() canonicalizes a path that is already there. On Windows that makes
    // Foo.js and foo.js the same path, and a direct rename keeps the old casing.
    if source == target {
        if case_only_change(&from, &to)? {
            let desired = relative_parts(&to)?;
            let name = desired.last().ok_or_else(|| "bad path".to_string())?;
            return rename_case_only(&source, name);
        }
        return Ok(());
    }
    // fs::rename replaces an existing file. Creating or renaming must not.
    if target.exists() {
        return Err("exists".into());
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::rename(source, target).map_err(|error| error.to_string())
}

/// Components of a workspace-relative path. `..` and other escapes are already rejected.
fn relative_parts(input: &str) -> Result<Vec<String>, String> {
    Ok(normalize_rel(input)?
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect())
}

/// True when the relative names are not identical but match under case folding.
fn case_only_change(from: &str, to: &str) -> Result<bool, String> {
    let left = relative_parts(from)?;
    let right = relative_parts(to)?;
    if left.is_empty() || left.len() != right.len() {
        return Ok(false);
    }
    let mut differs = false;
    for (left_part, right_part) in left.iter().zip(right.iter()) {
        if left_part == right_part {
            continue;
        }
        if left_part.to_lowercase() != right_part.to_lowercase() {
            return Ok(false);
        }
        differs = true;
    }
    Ok(differs)
}

/// Change the directory-entry casing of `source` to `desired_name`.
///
/// A rename whose source and destination are the same file does not change casing on Windows.
/// Move to a temporary sibling, then to the requested name, and put the temporary name back
/// if the second step fails. The parent is the already-resolved source parent, so this stays
/// inside the workspace. `desired_name` is one normalized component, not a canonical path.
fn rename_case_only(source: &Path, desired_name: &str) -> Result<(), String> {
    if source.file_name().and_then(|name| name.to_str()) == Some(desired_name) {
        return Ok(());
    }
    let parent = source
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or_else(|| "bad path".to_string())?;
    let desired = parent.join(desired_name);
    let temp = temporary_sibling(parent)?;
    fs::rename(source, &temp).map_err(|error| error.to_string())?;
    // The source was this same file. If another entry now holds the desired name, do not replace it.
    if desired.exists() {
        return restore_temp(&temp, source, "exists");
    }
    if let Err(error) = fs::rename(&temp, &desired) {
        return restore_temp(&temp, source, &error.to_string());
    }
    Ok(())
}

fn restore_temp(temp: &Path, source: &Path, error: &str) -> Result<(), String> {
    match fs::rename(temp, source) {
        Ok(()) => Err(error.to_string()),
        Err(rollback) => Err(format!("{error} (temporary name left at {}: {rollback})", temp.display())),
    }
}

fn temporary_sibling(parent: &Path) -> Result<PathBuf, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    for index in 0..1000u32 {
        let candidate = parent.join(format!(".super-agent-case-{stamp}-{index}.tmp"));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err("could not pick a temporary name".into())
}

#[tauri::command]
pub fn workspace_mkdir(root: String, path: String) -> Result<(), String> {
    let full = resolve(&PathBuf::from(root), &path)?;
    if full.exists() {
        return Err("exists".into());
    }
    fs::create_dir_all(full).map_err(|error| error.to_string())
}

#[derive(Debug, Serialize)]
pub struct ExecOut {
    code: i32,
    output: String,
}

#[derive(Debug)]
struct ExecJob {
    cancel: AtomicBool,
    pid: AtomicU32,
}

struct ExecTable {
    running: HashMap<String, Arc<ExecJob>>,
    /// Cancels that arrived before the command registered. The timestamp lets stale ids expire.
    early: HashMap<String, Instant>,
    /// Set once the window is gone, so a command cannot start during process exit.
    closed: bool,
}

fn exec_table() -> &'static Mutex<ExecTable> {
    static TABLE: OnceLock<Mutex<ExecTable>> = OnceLock::new();
    TABLE.get_or_init(|| {
        Mutex::new(ExecTable {
            running: HashMap::new(),
            early: HashMap::new(),
            closed: false,
        })
    })
}

fn lock_table() -> MutexGuard<'static, ExecTable> {
    exec_table()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

fn register_exec(id: &str) -> Result<Arc<ExecJob>, String> {
    let mut table = lock_table();
    if table.closed {
        return Err("aborted".into());
    }
    let now = Instant::now();
    table
        .early
        .retain(|_, at| now.saturating_duration_since(*at) < Duration::from_secs(30));
    if table.early.remove(id).is_some() {
        return Err("aborted".into());
    }
    let job = Arc::new(ExecJob {
        cancel: AtomicBool::new(false),
        pid: AtomicU32::new(0),
    });
    table.running.insert(id.to_string(), Arc::clone(&job));
    Ok(job)
}

fn unregister_exec(id: &str) {
    lock_table().running.remove(id);
}

fn request_cancel(job: &ExecJob) {
    job.cancel.store(true, Ordering::SeqCst);
    let pid = job.pid.load(Ordering::SeqCst);
    if pid != 0 {
        kill_tree(pid);
    }
}

fn cancel_exec(id: &str) {
    let mut table = lock_table();
    if let Some(job) = table.running.get(id).cloned() {
        drop(table);
        request_cancel(&job);
        return;
    }
    let now = Instant::now();
    table
        .early
        .retain(|_, at| now.saturating_duration_since(*at) < Duration::from_secs(30));
    if table.early.len() > 64 {
        table.early.clear();
    }
    table.early.insert(id.to_string(), now);
}

fn cancel_all_execs() {
    let jobs: Vec<Arc<ExecJob>> = lock_table().running.values().cloned().collect();
    for job in jobs {
        request_cancel(&job);
    }
}

/// The window is gone. Refuse new commands and kill the ones still running.
pub fn shutdown_execs() {
    let jobs = {
        let mut table = lock_table();
        table.closed = true;
        table.running.values().cloned().collect::<Vec<_>>()
    };
    for job in jobs {
        request_cancel(&job);
    }
}

/// Runs off the UI thread. A sync command would freeze the webview for the whole PowerShell call.
/// `id` is how the webview aborts this call: Tauri commands cannot observe an AbortSignal.
#[tauri::command]
pub async fn workspace_exec(cwd: String, command: String, id: String) -> Result<ExecOut, String> {
    let job = register_exec(&id)?;
    let job_run = Arc::clone(&job);
    let outcome =
        tauri::async_runtime::spawn_blocking(move || run_exec_job(&cwd, &command, &job_run)).await;
    unregister_exec(&id);
    outcome.map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn workspace_exec_cancel(id: String) {
    cancel_exec(&id);
}

#[tauri::command]
pub fn workspace_exec_cancel_all() {
    cancel_all_execs();
}

/// Wall-clock safety cap for `workspace_exec` (agent ps / desktop exec, not the PTY).
/// Stop aborts a command the user does not want. This only ends a process that never
/// exits. There is no idle timeout: `cargo test` and Maven can be silent for well over
/// 20 seconds while compiling.
const EXEC_SAFETY_CAP: Duration = Duration::from_secs(10 * 60);

#[cfg(test)]
fn run_exec(cwd: &str, command: &str) -> Result<ExecOut, String> {
    run_exec_within(cwd, command, EXEC_SAFETY_CAP)
}

#[cfg(test)]
fn run_exec_within(cwd: &str, command: &str, limit: Duration) -> Result<ExecOut, String> {
    let job = ExecJob {
        cancel: AtomicBool::new(false),
        pid: AtomicU32::new(0),
    };
    run_exec_job_within(cwd, command, &job, limit)
}

fn run_exec_job(cwd: &str, command: &str, job: &ExecJob) -> Result<ExecOut, String> {
    run_exec_job_within(cwd, command, job, EXEC_SAFETY_CAP)
}

fn run_exec_job_within(cwd: &str, command: &str, job: &ExecJob, limit: Duration) -> Result<ExecOut, String> {
    let cwd = PathBuf::from(cwd);
    if !cwd.is_dir() {
        return Err("not a directory".into());
    }
    if job.cancel.load(Ordering::SeqCst) {
        return Err("aborted".into());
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
    // Publish the pid before checking the flag so a cancel that landed mid-spawn still finds it.
    job.pid.store(child.id(), Ordering::SeqCst);
    if job.cancel.load(Ordering::SeqCst) {
        return reap_cancelled(&mut child, out_thread, err_thread);
    }
    let started = Instant::now();
    let status = loop {
        if job.cancel.load(Ordering::SeqCst) {
            return reap_cancelled(&mut child, out_thread, err_thread);
        }
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break status;
        }
        // Stop is checked above. This cap is only for a process that never exits.
        if started.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            let output = combine(
                out_thread.join().unwrap_or_default(),
                err_thread.join().unwrap_or_default(),
            );
            return Err(if output.is_empty() {
                "timeout".into()
            } else {
                format!("timeout\n{output}")
            });
        }
        thread::sleep(Duration::from_millis(30));
    };
    Ok(ExecOut {
        code: status.code().unwrap_or(1),
        output: combine(
            out_thread.join().unwrap_or_default(),
            err_thread.join().unwrap_or_default(),
        ),
    })
}

fn reap_cancelled(
    child: &mut std::process::Child,
    out_thread: thread::JoinHandle<String>,
    err_thread: thread::JoinHandle<String>,
) -> Result<ExecOut, String> {
    kill_tree(child.id());
    let _ = child.kill();
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut exited = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                exited = true;
                break;
            }
            Err(_) => break,
            Ok(None) if Instant::now() >= deadline => break,
            Ok(None) => thread::sleep(Duration::from_millis(20)),
        }
    }
    // A surviving grandchild keeps the pipe open. Don't block the caller on it.
    if !exited {
        return Err("aborted".into());
    }
    let output = combine(
        out_thread.join().unwrap_or_default(),
        err_thread.join().unwrap_or_default(),
    );
    Err(if output.is_empty() {
        "aborted".into()
    } else {
        format!("aborted\n{output}")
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

/// `PYTEST_ADDOPTS` is inherited by the shell that runs pytest. The webview cannot see it.
#[tauri::command]
pub fn pytest_addopts() -> String {
    std::env::var("PYTEST_ADDOPTS").unwrap_or_default()
}

/// Windows PowerShell `-Command` keeps only 0 or 1. A native program's code is `$LASTEXITCODE`.
/// The check is its own statement, so a trailing `#` comment cannot skip it. `exit` in the
/// command ends the process before this line. A cmdlet that never set `$LASTEXITCODE` leaves
/// it `$null`, so a success still ends at 0. Leave `$ErrorActionPreference` alone.
fn powershell_command(command: &str) -> String {
    format!("{command}\nif ($null -ne $LASTEXITCODE) {{ exit $LASTEXITCODE }}")
}

fn shell(cwd: &Path, command: &str) -> Command {
    let mut cmd = if cfg!(windows) {
        let script = powershell_command(command);
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", script.as_str()]);
        cmd
    } else {
        let mut cmd = Command::new("bash");
        cmd.args(["-lc", command]);
        cmd
    };
    cmd.current_dir(cwd);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Own process group, so cancelling this command does not signal the app.
        cmd.process_group(0);
    }
    cmd
}

/// Keep reading after the byte cap so a chatty command can exit. Stopping early fills the pipe
/// and the process blocks until the safety cap, which used to throw away the output we already had.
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

static SEARCH_NEXT: AtomicU64 = AtomicU64::new(1);
static SEARCH_CANCELLED_UP_TO: AtomicU64 = AtomicU64::new(0);

#[tauri::command]
pub fn workspace_search_begin() -> u64 {
    SEARCH_NEXT.fetch_add(1, Ordering::SeqCst)
}

/// Cancels this search and any older one still walking the tree.
#[tauri::command]
pub fn workspace_search_cancel(token: u64) {
    let mut current = SEARCH_CANCELLED_UP_TO.load(Ordering::SeqCst);
    while token > current {
        match SEARCH_CANCELLED_UP_TO.compare_exchange(current, token, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => break,
            Err(observed) => current = observed,
        }
    }
}

fn search_cancelled(token: u64) -> bool {
    token <= SEARCH_CANCELLED_UP_TO.load(Ordering::SeqCst)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentHit {
    path: String,
    line: u32,
    column: u32,
    length: u32,
    line_text: String,
    text_offset: u32,
    clipped_after: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentSearch {
    hits: Vec<ContentHit>,
    scanned: u32,
    truncated_matches: bool,
    truncated_files: bool,
    file_limit: u32,
    timed_out: bool,
    cancelled: bool,
    skipped_large: u32,
    skipped_binary: u32,
    skipped_unreadable: u32,
    bad_regex: bool,
    failed: Option<String>,
}

fn empty_search(file_limit: u32) -> ContentSearch {
    ContentSearch {
        hits: Vec::new(),
        scanned: 0,
        truncated_matches: false,
        truncated_files: false,
        file_limit,
        timed_out: false,
        cancelled: false,
        skipped_large: 0,
        skipped_binary: 0,
        skipped_unreadable: 0,
        bad_regex: false,
        failed: None,
    }
}

#[tauri::command]
pub async fn workspace_search(
    root: String,
    token: u64,
    pattern: String,
    case_sensitive: bool,
    whole_word: bool,
    regex: bool,
    exclude: Vec<String>,
    max_matches: usize,
    max_files: usize,
    max_file_bytes: u64,
    max_millis: u64,
) -> Result<ContentSearch, String> {
    let max_matches = max_matches.clamp(1, HARD_MAX_MATCHES);
    let max_files = max_files.clamp(1, MAX_FILES);
    let max_millis = max_millis.clamp(1, HARD_MAX_MILLIS);
    let exclude: HashSet<String> = exclude.into_iter().collect();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        run_search(
            &PathBuf::from(root),
            &pattern,
            case_sensitive,
            whole_word,
            regex,
            &exclude,
            max_matches,
            max_files,
            max_file_bytes,
            Instant::now() + Duration::from_millis(max_millis),
            &|| search_cancelled(token),
        )
    })
    .await;
    outcome.map_err(|error| error.to_string())
}

/// Disk search. Match rules follow the TypeScript scanner: JavaScript regex, ASCII word
/// boundaries, UTF-16 columns, and the same ignored directory names.
fn run_search(
    root: &Path,
    pattern: &str,
    case_sensitive: bool,
    whole_word: bool,
    regex_mode: bool,
    exclude: &HashSet<String>,
    max_matches: usize,
    max_files: usize,
    max_file_bytes: u64,
    deadline: Instant,
    is_cancelled: &dyn Fn() -> bool,
) -> ContentSearch {
    let mut out = empty_search(max_files as u32);
    if pattern.is_empty() {
        return out;
    }
    let matcher = match build_matcher(pattern, case_sensitive, whole_word, regex_mode) {
        Ok(matcher) => matcher,
        Err(()) => {
            out.bad_regex = true;
            return out;
        }
    };
    search_dir(
        root,
        root,
        0,
        &matcher,
        exclude,
        &mut out,
        max_matches,
        max_files,
        max_file_bytes,
        deadline,
        is_cancelled,
    );
    out
}

fn build_matcher(pattern: &str, case_sensitive: bool, whole_word: bool, regex_mode: bool) -> Result<regex::Regex, ()> {
    let body = if regex_mode { pattern.to_string() } else { regex::escape(pattern) };
    let source = if whole_word { format!(r"\b(?:{body})\b") } else { body };
    regex::RegexBuilder::new(&source)
        .case_insensitive(!case_sensitive)
        .unicode(false)
        .build()
        .map_err(|_| ())
}

fn search_dir(
    root: &Path,
    dir: &Path,
    depth: usize,
    matcher: &regex::Regex,
    exclude: &HashSet<String>,
    out: &mut ContentSearch,
    max_matches: usize,
    max_files: usize,
    max_file_bytes: u64,
    deadline: Instant,
    is_cancelled: &dyn Fn() -> bool,
) {
    if out.cancelled || out.timed_out || out.truncated_matches || out.truncated_files {
        return;
    }
    if is_cancelled() {
        out.cancelled = true;
        return;
    }
    if Instant::now() >= deadline {
        out.timed_out = true;
        return;
    }
    if depth > 64 {
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => {
            if dir != root {
                out.skipped_unreadable += 1;
            }
            return;
        }
    };
    for item in entries {
        if out.hits.len() >= max_matches {
            out.truncated_matches = true;
            return;
        }
        if out.scanned >= max_files as u32 {
            out.truncated_files = true;
            return;
        }
        if is_cancelled() {
            out.cancelled = true;
            return;
        }
        if Instant::now() >= deadline {
            out.timed_out = true;
            return;
        }
        let item = match item {
            Ok(item) => item,
            Err(_) => {
                out.skipped_unreadable += 1;
                continue;
            }
        };
        let name = item.file_name().to_string_lossy().to_string();
        let path = item.path();
        if path.is_dir() {
            if SKIP.contains(&name.as_str()) {
                continue;
            }
            search_dir(root, &path, depth + 1, matcher, exclude, out, max_matches, max_files, max_file_bytes, deadline, is_cancelled);
            if out.cancelled || out.timed_out || out.truncated_matches || out.truncated_files {
                return;
            }
            continue;
        }
        let rel = rel_string(root, &path);
        if exclude.contains(&rel) {
            continue;
        }
        let bytes = item.metadata().map(|meta| meta.len()).unwrap_or(0);
        if bytes > max_file_bytes {
            out.skipped_large += 1;
            out.scanned += 1;
            continue;
        }
        let data = match fs::read(&path) {
            Ok(data) => data,
            Err(_) => {
                out.skipped_unreadable += 1;
                out.scanned += 1;
                continue;
            }
        };
        let text = match String::from_utf8(data) {
            Ok(text) if !text.contains('\0') => text,
            _ => {
                out.skipped_binary += 1;
                out.scanned += 1;
                continue;
            }
        };
        push_hits(&rel, &text, matcher, out, max_matches);
        out.scanned += 1;
        if out.hits.len() >= max_matches {
            out.truncated_matches = true;
            return;
        }
    }
}

fn push_hits(path: &str, text: &str, matcher: &regex::Regex, out: &mut ContentSearch, max_matches: usize) {
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    for (index, raw) in lines.into_iter().enumerate() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        for (column, length) in line_hits(matcher, line) {
            if out.hits.len() >= max_matches {
                out.truncated_matches = true;
                return;
            }
            let (line_text, text_offset, clipped_after) = clip_match_line(line, column, length);
            out.hits.push(ContentHit {
                path: path.to_string(),
                line: (index + 1) as u32,
                column: column as u32,
                length: length as u32,
                line_text,
                text_offset,
                clipped_after,
            });
        }
    }
}

fn line_hits(matcher: &regex::Regex, line: &str) -> Vec<(usize, usize)> {
    let mut hits = Vec::new();
    for found in matcher.find_iter(line) {
        if found.as_str().is_empty() {
            continue;
        }
        let column = utf16_len(&line[..found.start()]) + 1;
        let length = utf16_len(found.as_str());
        hits.push((column, length));
    }
    hits
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn clip_match_line(line: &str, column: usize, length: usize) -> (String, u32, bool) {
    let units: Vec<u16> = line.encode_utf16().collect();
    if units.len() <= 240 {
        return (line.to_string(), 0, false);
    }
    let start = column.saturating_sub(1);
    let from = start.saturating_sub(80);
    let to = (start + length + 120).min(units.len());
    let text = String::from_utf16(&units[from..to]).unwrap_or_default();
    (text, from as u32, to < units.len())
}

#[cfg(test)]
mod tests {
    use super::{
        cancel_all_execs, cancel_exec, case_only_change, explorer_command_line, locate_workspace, normalize_rel,
        powershell_command, prepare_reveal, register_exec, rename_case_only, run_exec, run_exec_job,
        run_exec_within, shell, EXEC_SAFETY_CAP,
        strip_verbatim, unregister_exec,
        workspace_create_file, workspace_create_project, workspace_exists, workspace_list, workspace_locate,
        workspace_mkdir, workspace_read, workspace_rename, workspace_reveal, workspace_write,
    };
    use std::fs;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    #[test]
    fn rejects_parent_escape() {
        assert!(normalize_rel("../secret").is_err());
        assert_eq!(normalize_rel("src/../src/duration.js").unwrap(), std::path::PathBuf::from("src/duration.js"));
    }

    #[test]
    fn verbatim_prefix_is_a_normal_windows_path() {
        assert_eq!(strip_verbatim(r"\\?\C:\work\a.js"), r"C:\work\a.js");
        assert_eq!(strip_verbatim(r"\\?\UNC\server\share\a.js"), r"\\server\share\a.js");
        assert_eq!(strip_verbatim(r"C:\work\a.js"), r"C:\work\a.js");
    }

    #[test]
    fn explorer_selects_a_file_and_opens_a_folder() {
        assert_eq!(
            explorer_command_line(r"C:\work\lumen\src\a.js", "file").unwrap(),
            "explorer /select,\"C:\\work\\lumen\\src\\a.js\""
        );
        assert_eq!(
            explorer_command_line("C:/work/my lumen/src/a.js", "file").unwrap(),
            "explorer /select,\"C:\\work\\my lumen\\src\\a.js\""
        );
        assert_eq!(
            explorer_command_line(r"C:\work\lumen\src", "dir").unwrap(),
            "explorer \"C:\\work\\lumen\\src\""
        );
        assert!(explorer_command_line(r"C:\work\lumen\..\secret", "file").is_err());
        assert!(explorer_command_line("C:\\work\\\"a.js", "file").is_err());
        assert!(explorer_command_line(r"C:\work\a.js", "link").is_err());
    }

    fn path_inside(root: &str, absolute: &str) -> bool {
        let root = root.replace('\\', "/").trim_end_matches('/').to_lowercase();
        let absolute = absolute.replace('\\', "/").trim_end_matches('/').to_lowercase();
        absolute == root || absolute.starts_with(&(root + "/"))
    }

    #[test]
    fn locate_resolves_inside_the_workspace_and_plans_explorer() {
        let dir = std::env::temp_dir().join(format!("super-agent-locate-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src").join("a.js"), "keep").unwrap();
        let root = dir.to_string_lossy().into_owned();

        let located = locate_workspace(&dir, "src/a.js").unwrap();
        assert_eq!(located.relative, "src/a.js");
        assert_eq!(located.kind, "file");
        assert!(located.absolute.ends_with("a.js"), "{}", located.absolute);
        assert!(!located.absolute.starts_with(r"\\?\"), "{}", located.absolute);
        assert!(path_inside(&located.root, &located.absolute), "{} vs {}", located.root, located.absolute);
        let via = workspace_locate(root.clone(), "src/a.js".into()).unwrap();
        assert_eq!(via, located);

        let file_plan = prepare_reveal(&dir, "src/a.js").unwrap();
        assert!(file_plan.starts_with("explorer /select,\""), "{file_plan}");
        assert!(file_plan.contains("a.js"), "{file_plan}");
        assert!(!file_plan.contains(".."), "{file_plan}");
        assert_eq!(located.kind, "file");

        let folder_located = locate_workspace(&dir, "src").unwrap();
        assert_eq!(folder_located.kind, "dir");
        assert_eq!(folder_located.relative, "src");
        let folder = prepare_reveal(&dir, "src").unwrap();
        assert!(folder.starts_with("explorer \""), "{folder}");
        assert!(!folder.contains("/select"), "{folder}");

        let collapsed_located = locate_workspace(&dir, "src/../src/a.js").unwrap();
        assert_eq!(collapsed_located.relative, "src/a.js");
        let collapsed = prepare_reveal(&dir, "src/../src/a.js").unwrap();
        assert!(!collapsed.contains(".."), "{collapsed}");

        assert!(locate_workspace(&dir, "../secret").unwrap_err().contains("escapes"));
        assert!(prepare_reveal(&dir, "src/../../secret").unwrap_err().contains("escapes"));
        let missing = workspace_reveal(root, "no/such.js".into()).unwrap_err();
        assert!(missing.contains("not found"), "{missing}");
        assert!(!missing.contains("explorer"), "{missing}");
        assert!(!missing.contains("桌面版"), "{missing}");
        assert!(!dir.join("no").exists());
        assert_eq!(fs::read_to_string(dir.join("src").join("a.js")).unwrap(), "keep");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn locate_rejects_a_symlink_outside_the_workspace() {
        let dir = std::env::temp_dir().join(format!("super-agent-link-{}", std::process::id()));
        let outside = std::env::temp_dir().join(format!("super-agent-link-out-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&outside);
        fs::create_dir_all(&dir).unwrap();
        fs::write(&outside, "secret").unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("leak.txt")).unwrap();
        let err = locate_workspace(&dir, "leak.txt").unwrap_err();
        assert!(err.contains("escapes"), "{err}");
        let reveal = prepare_reveal(&dir, "leak.txt").unwrap_err();
        assert!(reveal.contains("escapes"), "{reveal}");
        assert!(!reveal.contains("explorer"), "{reveal}");
        assert_eq!(fs::read_to_string(&outside).unwrap(), "secret");
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&outside);
    }

    #[cfg(not(windows))]
    #[test]
    fn reveal_command_on_linux_does_not_launch() {
        let dir = std::env::temp_dir().join(format!("super-agent-reveal-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.js"), "keep").unwrap();
        let err = workspace_reveal(dir.to_string_lossy().into(), "a.js".into()).unwrap_err();
        assert!(err.contains("Windows 桌面版"), "{err}");
        assert_eq!(fs::read_to_string(dir.join("a.js")).unwrap(), "keep");
        let _ = fs::remove_dir_all(&dir);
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
        // A short injected cap: if the pipe is not drained, the writer blocks and this fails
        // here instead of waiting out EXEC_SAFETY_CAP.
        let limit = Duration::from_secs(8);
        let started = Instant::now();
        let result = run_exec_within(&std::env::temp_dir().to_string_lossy(), command, limit).unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(6),
            "output should be drained, not blocked until the safety cap"
        );
        assert_eq!(result.code, 0);
        assert!(result.output.contains('a'));
        assert!(result.output.contains("# +"));
    }

    #[test]
    fn exec_safety_cap_outlasts_a_real_test_run() {
        assert_eq!(EXEC_SAFETY_CAP, Duration::from_secs(10 * 60));
        assert!(EXEC_SAFETY_CAP > Duration::from_secs(20));
    }

    #[test]
    fn a_finished_command_returns_its_exit_code_under_the_production_cap() {
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let command = if cfg!(windows) { "Write-Output 'hi'" } else { "echo hi" };
        let started = Instant::now();
        let result = run_exec(&cwd, command).unwrap();
        assert_eq!(result.code, 0, "{}", result.output);
        assert!(result.output.contains("hi"), "{}", result.output);
        // The production cap is 10 minutes. This only checks that a finished command
        // returns instead of waiting that out. A busy CI runner can spend several
        // seconds just starting the shell.
        assert!(started.elapsed() < Duration::from_secs(30), "{:?}", started.elapsed());
    }

    fn finishes_after(wait: &str, marker: &str) -> String {
        if cfg!(windows) {
            format!("Start-Sleep -Milliseconds {wait}; Write-Output '{marker}'")
        } else {
            format!("sleep {wait}; echo {marker}")
        }
    }

    fn hangs() -> &'static str {
        if cfg!(windows) {
            "Start-Sleep -Seconds 120"
        } else {
            // Replace the shell so kill closes the pipes. A leftover grandchild would hold them open.
            "exec sleep 120"
        }
    }

    fn hangs_after(marker: &str) -> String {
        if cfg!(windows) {
            format!("Write-Output '{marker}'; Start-Sleep -Seconds 120")
        } else {
            format!("echo {marker}; exec sleep 120")
        }
    }

    #[test]
    fn a_command_that_finishes_before_the_cap_returns_its_exit_code() {
        // The old hard kill was 20s. The limit is injected so CI does not wait that long:
        // the same check (`elapsed > limit`) is what production runs with EXEC_SAFETY_CAP.
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let limit = Duration::from_secs(8);
        let wait = if cfg!(windows) { "500" } else { "0.5" };
        let started = Instant::now();
        let result = run_exec_within(&cwd, &finishes_after(wait, "built-ok"), limit).unwrap();
        let elapsed = started.elapsed();
        assert_eq!(result.code, 0, "{}", result.output);
        assert!(result.output.contains("built-ok"), "{}", result.output);
        assert!(!result.output.contains("timeout"), "{}", result.output);
        assert!(elapsed > Duration::from_millis(400), "returned without waiting: {elapsed:?}");
        assert!(elapsed < Duration::from_secs(6), "should finish before the cap, took {elapsed:?}");
    }

    #[test]
    fn a_hung_command_returns_timeout_at_the_safety_cap() {
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let limit = Duration::from_millis(500);
        let started = Instant::now();
        let error = run_exec_within(&cwd, hangs(), limit).expect_err("a hang should time out");
        let elapsed = started.elapsed();
        assert_eq!(error, "timeout");
        assert!(elapsed >= limit, "returned before the cap: {elapsed:?}");
        assert!(elapsed < Duration::from_secs(4), "cap took {elapsed:?}: {error}");
    }

    #[test]
    fn a_hung_command_keeps_output_captured_before_the_cap() {
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let limit = Duration::from_millis(800);
        let started = Instant::now();
        let error = run_exec_within(&cwd, &hangs_after("partial"), limit).expect_err("a hang should time out");
        let elapsed = started.elapsed();
        assert!(error.starts_with("timeout\n"), "{error}");
        assert!(error.contains("partial"), "{error}");
        assert!(!error.contains("aborted"), "{error}");
        assert!(elapsed < Duration::from_secs(4), "cap took {elapsed:?}: {error}");
    }

    #[test]
    fn powershell_command_forwards_last_exit_code_on_the_next_line() {
        let wrapped = powershell_command("cargo test");
        assert_eq!(
            wrapped,
            "cargo test\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }"
        );
        let commented = powershell_command("cmd /c exit 42 # comment");
        assert_eq!(
            commented,
            "cmd /c exit 42 # comment\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }"
        );
        let mut lines = commented.lines();
        assert_eq!(lines.next(), Some("cmd /c exit 42 # comment"));
        assert_eq!(
            lines.next(),
            Some("if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }")
        );
        assert_eq!(lines.next(), None);
        assert!(!commented.contains("ErrorActionPreference"));
    }

    #[cfg(not(windows))]
    #[test]
    fn unix_shell_passes_the_command_to_bash_unchanged() {
        let cmd = shell(std::path::Path::new("."), "echo hi # comment");
        assert_eq!(cmd.get_program().to_string_lossy(), "bash");
        let args: Vec<String> = cmd.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        assert_eq!(args, vec!["-lc".to_string(), "echo hi # comment".to_string()]);
        assert!(!args.iter().any(|arg| arg.contains("LASTEXITCODE")));
    }

    #[cfg(windows)]
    #[test]
    fn powershell_keeps_a_native_exit_code() {
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let result = run_exec(&cwd, "cmd /c exit 42").unwrap();
        assert_eq!(result.code, 42, "output: {}", result.output);
    }

    #[cfg(windows)]
    #[test]
    fn powershell_cmdlet_without_last_exit_code_exits_zero_and_keeps_output() {
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let result = run_exec(&cwd, "Write-Output 'ok'").unwrap();
        assert_eq!(result.code, 0, "output: {}", result.output);
        let text = result.output.replace('\0', "").replace("\r\n", "\n");
        assert_eq!(text.trim(), "ok");
        assert!(!text.contains("LASTEXITCODE"), "{text}");
        assert!(!text.contains("$null"), "{text}");
    }

    #[cfg(windows)]
    #[test]
    fn powershell_explicit_exit_still_wins() {
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let result = run_exec(&cwd, "exit 7").unwrap();
        assert_eq!(result.code, 7, "output: {}", result.output);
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

    #[test]
    fn create_and_rename_refuse_to_replace_an_existing_path() {
        let dir = std::env::temp_dir().join(format!("super-agent-keep-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();

        // Saving still replaces the file a person already has open.
        workspace_write(root.clone(), "untitled.js".into(), "keep".into()).unwrap();
        workspace_write(root.clone(), "untitled.js".into(), "edited".into()).unwrap();
        assert_eq!(workspace_read(root.clone(), "untitled.js".into()).unwrap(), "edited");
        assert!(workspace_create_file(root.clone(), "untitled.js".into(), String::new())
            .unwrap_err()
            .contains("exists"));
        assert_eq!(workspace_read(root.clone(), "untitled.js".into()).unwrap(), "edited");
        workspace_create_file(root.clone(), "fresh.js".into(), String::new()).unwrap();
        assert_eq!(workspace_read(root.clone(), "fresh.js".into()).unwrap(), "");
        assert!(workspace_exists(root.clone(), "untitled.js".into()).unwrap());
        assert!(workspace_exists(root.clone(), "fresh.js".into()).unwrap());

        let file_as_dir = workspace_mkdir(root.clone(), "untitled.js".into());
        assert!(file_as_dir.unwrap_err().contains("exists"));
        assert_eq!(workspace_read(root.clone(), "untitled.js".into()).unwrap(), "edited");

        workspace_mkdir(root.clone(), "folder".into()).unwrap();
        workspace_write(root.clone(), "folder/note.txt".into(), "inside".into()).unwrap();
        assert!(workspace_mkdir(root.clone(), "folder".into()).unwrap_err().contains("exists"));
        assert_eq!(workspace_read(root.clone(), "folder/note.txt".into()).unwrap(), "inside");

        workspace_write(root.clone(), "a.js".into(), "A".into()).unwrap();
        workspace_write(root.clone(), "b.js".into(), "B".into()).unwrap();
        assert!(workspace_rename(root.clone(), "a.js".into(), "b.js".into())
            .unwrap_err()
            .contains("exists"));
        assert_eq!(workspace_read(root.clone(), "a.js".into()).unwrap(), "A");
        assert_eq!(workspace_read(root.clone(), "b.js".into()).unwrap(), "B");

        workspace_rename(root.clone(), "a.js".into(), "c.js".into()).unwrap();
        assert_eq!(workspace_read(root.clone(), "c.js".into()).unwrap(), "A");
        assert!(workspace_read(root.clone(), "a.js".into()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    fn directory_names(dir: &std::path::Path) -> Vec<String> {
        let mut names = fs::read_dir(dir)
            .unwrap()
            .map(|item| item.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    #[test]
    fn case_only_helpers_match_capitalization_and_not_a_different_name() {
        assert!(case_only_change("a.js", "A.js").unwrap());
        assert!(case_only_change("src/a.js", "src/A.js").unwrap());
        assert!(case_only_change("src/a.js", "Src/A.js").unwrap());
        assert!(!case_only_change("a.js", "a.js").unwrap());
        assert!(!case_only_change("a.js", "b.js").unwrap());
        assert!(!case_only_change("src/a.js", "a.js").unwrap());
        assert!(!case_only_change("", "A").unwrap());
    }

    #[test]
    fn rename_to_a_different_case_changes_the_directory_entry() {
        let _guard = test_lock();
        let dir = std::env::temp_dir().join(unique("case"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();

        // On a case-sensitive volume this is an ordinary rename. It must not be a no-op.
        workspace_write(root.clone(), "Foo.js".into(), "body".into()).unwrap();
        workspace_rename(root.clone(), "Foo.js".into(), "foo.js".into()).unwrap();
        let names = directory_names(&dir);
        assert!(names.iter().any(|name| name == "foo.js"), "{names:?}");
        assert!(!names.iter().any(|name| name == "Foo.js"), "{names:?}");
        assert_eq!(fs::read_to_string(dir.join("foo.js")).unwrap(), "body");

        workspace_rename(root.clone(), "foo.js".into(), "foo.js".into()).unwrap();
        assert_eq!(directory_names(&dir), vec!["foo.js".to_string()]);
        assert_eq!(workspace_read(root.clone(), "foo.js".into()).unwrap(), "body");

        workspace_write(root.clone(), "a.js".into(), "A".into()).unwrap();
        workspace_write(root.clone(), "b.js".into(), "B".into()).unwrap();
        assert!(workspace_rename(root.clone(), "a.js".into(), "b.js".into())
            .unwrap_err()
            .contains("exists"));
        assert_eq!(workspace_read(root.clone(), "a.js".into()).unwrap(), "A");
        assert_eq!(workspace_read(root.clone(), "b.js".into()).unwrap(), "B");
        assert!(directory_names(&dir).iter().all(|name| !name.starts_with(".super-agent-case-")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn case_rename_uses_a_temporary_name_and_leaves_no_temp_behind() {
        let _guard = test_lock();
        let dir = std::env::temp_dir().join(unique("case-step"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("app.tsx");
        fs::write(&file, "body").unwrap();
        rename_case_only(&file, "App.tsx").unwrap();
        let names = directory_names(&dir);
        assert!(names.iter().any(|name| name == "App.tsx"), "{names:?}");
        assert!(!names.iter().any(|name| name == "app.tsx"), "{names:?}");
        assert_eq!(fs::read_to_string(dir.join("App.tsx")).unwrap(), "body");

        let folder = dir.join("src");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("a.js"), "child").unwrap();
        rename_case_only(&folder, "Src").unwrap();
        let names = directory_names(&dir);
        assert!(names.iter().any(|name| name == "Src"), "{names:?}");
        assert!(!names.iter().any(|name| name == "src"), "{names:?}");
        assert_eq!(fs::read_to_string(dir.join("Src").join("a.js")).unwrap(), "child");
        assert!(directory_names(&dir).iter().all(|name| !name.starts_with(".super-agent-case-")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn case_rename_restores_the_source_when_the_new_name_is_taken() {
        let _guard = test_lock();
        let dir = std::env::temp_dir().join(unique("case-rollback"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("app.tsx");
        fs::write(&file, "body").unwrap();
        fs::create_dir(dir.join("App.tsx")).unwrap();
        let error = rename_case_only(&file, "App.tsx").unwrap_err();
        assert!(error.contains("exists"), "{error}");
        assert!(file.is_file(), "{error}");
        assert_eq!(fs::read_to_string(&file).unwrap(), "body");
        assert!(dir.join("App.tsx").is_dir());
        assert!(directory_names(&dir).iter().all(|name| !name.starts_with(".super-agent-case-")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_case_only_rename_changes_directory_entry_casing() {
        let _guard = test_lock();
        let dir = std::env::temp_dir().join(unique("win-case"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();

        workspace_write(root.clone(), "app.tsx".into(), "body".into()).unwrap();
        workspace_rename(root.clone(), "app.tsx".into(), "App.tsx".into()).unwrap();
        let names = directory_names(&dir);
        assert!(names.iter().any(|name| name == "App.tsx"), "{names:?}");
        assert!(!names.iter().any(|name| name == "app.tsx"), "{names:?}");
        assert_eq!(fs::read_to_string(dir.join("App.tsx")).unwrap(), "body");

        workspace_mkdir(root.clone(), "src".into()).unwrap();
        workspace_write(root.clone(), "src/a.js".into(), "child".into()).unwrap();
        workspace_rename(root.clone(), "src".into(), "Src".into()).unwrap();
        let names = directory_names(&dir);
        assert!(names.iter().any(|name| name == "Src"), "{names:?}");
        assert!(!names.iter().any(|name| name == "src"), "{names:?}");
        assert_eq!(fs::read_to_string(dir.join("Src").join("a.js")).unwrap(), "child");

        workspace_rename(root.clone(), "App.tsx".into(), "App.tsx".into()).unwrap();
        assert_eq!(fs::read_to_string(dir.join("App.tsx")).unwrap(), "body");

        workspace_write(root.clone(), "a.js".into(), "A".into()).unwrap();
        workspace_write(root.clone(), "b.js".into(), "B".into()).unwrap();
        assert!(workspace_rename(root.clone(), "a.js".into(), "b.js".into())
            .unwrap_err()
            .contains("exists"));
        assert_eq!(workspace_read(root.clone(), "a.js".into()).unwrap(), "A");
        assert_eq!(workspace_read(root.clone(), "b.js".into()).unwrap(), "B");
        assert!(directory_names(&dir).iter().all(|name| !name.starts_with(".super-agent-case-")));
        let _ = fs::remove_dir_all(&dir);
    }

    fn test_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        LOCK.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn unique(label: &str) -> String {
        static NEXT: AtomicU32 = AtomicU32::new(1);
        format!(
            "{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        )
    }

    #[cfg(unix)]
    fn pid_alive(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        // A zombie is not running. kill(pid, 0) still reports it until init reaps it.
        if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
            if let Some(end) = stat.rfind(')') {
                if stat[end + 1..].split_whitespace().next() == Some("Z") {
                    return false;
                }
            }
        }
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }

    #[test]
    fn cancel_before_start_aborts_that_slot_only() {
        let _guard = test_lock();
        let id = unique("pre");
        cancel_exec(&id);
        assert!(register_exec(&id).unwrap_err().contains("aborted"));
        let job = register_exec(&id).unwrap();
        assert!(!job.cancel.load(Ordering::SeqCst));
        unregister_exec(&id);
    }

    #[test]
    fn cancel_marks_a_running_command() {
        let _guard = test_lock();
        let id = unique("live");
        let job = register_exec(&id).unwrap();
        cancel_exec(&id);
        assert!(job.cancel.load(Ordering::SeqCst));
        unregister_exec(&id);
    }

    #[test]
    fn cancel_all_marks_every_running_command() {
        let _guard = test_lock();
        let id = unique("all");
        let job = register_exec(&id).unwrap();
        cancel_all_execs();
        assert!(job.cancel.load(Ordering::SeqCst));
        unregister_exec(&id);
    }

    #[test]
    fn abort_kills_a_running_command_before_the_timeout() {
        let _guard = test_lock();
        let dir = std::env::temp_dir().join(format!("super-agent-abort-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let pid_path = dir.join("sleep.pid");
        let command = if cfg!(windows) {
            "Start-Sleep -Seconds 30".to_string()
        } else {
            format!("sleep 30 & echo $! > '{}'; wait", pid_path.display())
        };
        let id = unique("abort");
        let job = register_exec(&id).unwrap();
        let cwd = dir.to_string_lossy().to_string();
        let job_run = Arc::clone(&job);
        let worker = std::thread::spawn(move || run_exec_job(&cwd, &command, &job_run));
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(5) {
            let published = job.pid.load(Ordering::SeqCst) != 0;
            let file_ready = cfg!(windows) || pid_path.exists();
            if published && file_ready {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_ne!(job.pid.load(Ordering::SeqCst), 0, "pid was not published");
        #[cfg(unix)]
        assert!(pid_path.exists(), "grandchild did not start");
        let marked = Instant::now();
        cancel_exec(&id);
        let error = worker
            .join()
            .expect("exec thread")
            .expect_err("cancel should fail the command");
        let elapsed = marked.elapsed();
        unregister_exec(&id);
        assert!(
            elapsed < Duration::from_secs(5),
            "cancel took {elapsed:?}: {error}"
        );
        assert!(error.contains("aborted"), "{error}");
        assert!(!error.contains("timeout"), "{error}");
        #[cfg(unix)]
        {
            let shell_pid = job.pid.load(Ordering::SeqCst);
            let sleep_pid: u32 = fs::read_to_string(&pid_path)
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(2);
            while (pid_alive(shell_pid) || pid_alive(sleep_pid)) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(!pid_alive(shell_pid), "shell {shell_pid} still running");
            assert!(
                !pid_alive(sleep_pid),
                "grandchild {sleep_pid} still running"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    fn search_at(dir: &std::path::Path, pattern: &str, case_sensitive: bool, whole_word: bool, regex_mode: bool) -> super::ContentSearch {
        let exclude = std::collections::HashSet::new();
        super::run_search(
            dir,
            pattern,
            case_sensitive,
            whole_word,
            regex_mode,
            &exclude,
            50,
            100,
            1_000_000,
            std::time::Instant::now() + std::time::Duration::from_secs(5),
            &|| false,
        )
    }

    #[test]
    fn file_index_says_when_the_cap_is_hit() {
        let dir = std::env::temp_dir().join(unique("index-cap"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for index in 0..4 {
            fs::write(dir.join(format!("f{index}.txt")), "x").unwrap();
        }
        let listed = super::collect_files(&dir, 2).unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert!(listed.truncated);
        assert_eq!(listed.files.len(), 2);
        assert_eq!(listed.limit, 2);
        assert_eq!(listed.unreadable, 0);
    }

    #[test]
    fn content_search_matches_columns_and_skips_heavy_directories() {
        let dir = std::env::temp_dir().join(unique("search-hit"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("node_modules").join("pkg")).unwrap();
        fs::create_dir_all(dir.join("build")).unwrap();
        fs::write(dir.join("src").join("a.js"), "a needle b\nsee 中文\n").unwrap();
        fs::write(dir.join("node_modules").join("pkg").join("a.js"), "needle\n").unwrap();
        fs::write(dir.join("build").join("out.js"), "needle\n").unwrap();
        fs::write(dir.join("src").join("bin.js"), b"needle\0hidden").unwrap();

        let found = search_at(&dir, "needle", false, false, false);
        assert_eq!(found.hits.len(), 1);
        assert_eq!(found.hits[0].path, "src/a.js");
        assert_eq!(found.hits[0].line, 1);
        assert_eq!(found.hits[0].column, 3);
        assert_eq!(found.hits[0].length, 6);
        assert!(found.skipped_binary >= 1);

        let word = search_at(&dir, "needle", false, true, false);
        assert_eq!(word.hits.len(), 1);
        fs::write(dir.join("src").join("a.js"), "needlepoint\n").unwrap();
        let missed = search_at(&dir, "needle", false, true, false);
        assert!(missed.hits.is_empty());

        let cjk = search_at(&dir, "中文", false, false, false);
        assert!(cjk.hits.is_empty() || cjk.hits[0].column > 0);
        fs::write(dir.join("src").join("a.js"), "见中文。\n").unwrap();
        let cjk = search_at(&dir, "中文", false, false, false);
        assert_eq!(cjk.hits.len(), 1);
        assert_eq!(cjk.hits[0].column, 2);
        assert_eq!(cjk.hits[0].length, 2);

        let sensitive = search_at(&dir, "Needle", true, false, false);
        assert!(sensitive.hits.is_empty());
        let insensitive = search_at(&dir, "中文", false, false, false);
        assert_eq!(insensitive.hits.len(), 1);

        let bad = search_at(&dir, "(", false, false, true);
        assert!(bad.bad_regex);
        assert!(bad.hits.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn content_search_reports_a_match_cap_and_a_cancelled_walk() {
        let dir = std::env::temp_dir().join(unique("search-cap"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for index in 0..4 {
            fs::write(dir.join(format!("f{index}.txt")), "needle\n").unwrap();
        }
        let exclude = std::collections::HashSet::new();
        let capped = super::run_search(
            &dir,
            "needle",
            false,
            false,
            false,
            &exclude,
            2,
            100,
            1_000_000,
            std::time::Instant::now() + std::time::Duration::from_secs(5),
            &|| false,
        );
        assert_eq!(capped.hits.len(), 2);
        assert!(capped.truncated_matches);

        let allow = std::cell::Cell::new(2);
        let cancelled = super::run_search(
            &dir,
            "needle",
            false,
            false,
            false,
            &exclude,
            50,
            100,
            1_000_000,
            std::time::Instant::now() + std::time::Duration::from_secs(5),
            &|| {
                let left = allow.get();
                if left == 0 {
                    return true;
                }
                allow.set(left - 1);
                false
            },
        );
        assert!(cancelled.cancelled);
        assert!(cancelled.scanned < 4, "scanned {}", cancelled.scanned);

        let timed = super::run_search(
            &dir,
            "needle",
            false,
            false,
            false,
            &exclude,
            50,
            100,
            1_000_000,
            std::time::Instant::now() - std::time::Duration::from_secs(1),
            &|| false,
        );
        assert!(timed.timed_out);
        assert_eq!(timed.scanned, 0);

        let token = super::workspace_search_begin();
        super::workspace_search_cancel(token);
        assert!(super::search_cancelled(token));
        let later = super::workspace_search_begin();
        assert!(!super::search_cancelled(later));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_directory_does_not_hide_the_rest_of_the_index() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let dir = std::env::temp_dir().join(unique("index-skip"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("secret")).unwrap();
        fs::write(dir.join("secret").join("nope.txt"), "x").unwrap();
        fs::write(dir.join("visible.txt"), "x").unwrap();
        let mut perms = fs::metadata(dir.join("secret")).unwrap().permissions();
        perms.set_mode(0);
        fs::set_permissions(dir.join("secret"), perms).unwrap();
        let listed = super::collect_files(&dir, 100).unwrap();
        let mut restore = fs::metadata(dir.join("secret")).unwrap().permissions();
        restore.set_mode(0o755);
        fs::set_permissions(dir.join("secret"), restore).unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert!(listed.files.iter().any(|file| file.path == "visible.txt"));
        assert!(!listed.files.iter().any(|file| file.path.contains("nope")));
        assert!(listed.unreadable >= 1);
        assert!(!listed.truncated);
    }
}
