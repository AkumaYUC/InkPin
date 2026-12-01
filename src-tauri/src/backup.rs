//! Whole-library safety: automatic daily copies of `notes.json`, restore from a copy,
//! export of every note as Markdown files, and hiding windows from screen capture.
use crate::{atomic_write, data_dir, data_file, notes, NotesFileLock};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager};

const KEEP_DAILY: usize = 14;
const KEEP_BEFORE_RESTORE: usize = 3;
const DAILY: u64 = 20 * 3600 * 1000;
const RESTORE_SUFFIX: &str = "-before-restore";

/// A backup file name: `notes-<ms>.json` or `notes-<ms>-before-restore.json`.
pub fn parse_name(name: &str) -> Option<(u64, bool)> {
    let stem = name.strip_prefix("notes-")?.strip_suffix(".json")?;
    let (digits, restore) = match stem.strip_suffix(RESTORE_SUFFIX) {
        Some(digits) => (digits, true),
        None => (stem, false),
    };
    (!digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()))
        .then(|| digits.parse().ok())
        .flatten()
        .map(|at| (at, restore))
}

/// Names to delete so that only the newest copies of each kind remain.
pub fn surplus(mut names: Vec<String>) -> Vec<String> {
    names.sort_by_key(|n| std::cmp::Reverse(parse_name(n).map_or(0, |(at, _)| at)));
    let (mut daily, mut restore) = (0, 0);
    names
        .into_iter()
        .filter(|name| match parse_name(name) {
            Some((_, true)) => {
                restore += 1;
                restore > KEEP_BEFORE_RESTORE
            }
            Some((_, false)) => {
                daily += 1;
                daily > KEEP_DAILY
            }
            None => false,
        })
        .collect()
}

fn folder(app: &AppHandle) -> Result<PathBuf, String> {
    backup_dir(&data_dir(app)?)
}

fn backup_dir(root: &Path) -> Result<PathBuf, String> {
    let dir = root.join("backups");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建备份目录：{e}"))?;
    Ok(dir)
}

fn names(dir: &Path) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| format!("无法读取备份目录：{e}"))? {
        let entry = entry.map_err(|e| format!("无法读取备份目录：{e}"))?;
        if let Ok(name) = entry.file_name().into_string() {
            if parse_name(&name).is_some() { names.push(name); }
        }
    }
    Ok(names)
}

/// Copy `notes.json` unless an unchanged or recent (`force`: identical only) copy exists.
/// Must be called with the notes lock held. Returns the new file name.
fn snapshot(app: &AppHandle, force: bool, suffix: &str) -> Result<Option<String>, String> {
    let root = data_dir(app)?;
    let Some(bytes) = notes::snapshot_bytes(&root)? else {
        return Ok(None);
    };
    save_snapshot(&root, bytes, force, suffix)
}

fn save_snapshot(root: &Path, bytes: Vec<u8>, force: bool, suffix: &str) -> Result<Option<String>, String> {
    let raw = String::from_utf8(bytes).map_err(|e| e.to_string())?;
    let dir = backup_dir(root)?;
    let mut existing = names(&dir)?;
    existing.sort_by_key(|n| parse_name(n).map_or(0, |(at, _)| at));
    let mut now = notes::now();
    if let Some(newest) = existing.last() {
        let at = parse_name(newest).map_or(0, |(at, _)| at);
        if suffix.is_empty() && !force && now.saturating_sub(at) < DAILY {
            return Ok(None);
        }
        let path = dir.join(newest);
        if suffix.is_empty() && fs::symlink_metadata(&path).is_ok_and(|m| m.is_file())
            && fs::read_to_string(&path).is_ok_and(|old| old == raw) {
            if force {
                // Existing files may predate our synced writes.
                fs::OpenOptions::new().read(true).write(cfg!(windows)).open(&path)
                    .and_then(|f| f.sync_all()).map_err(|e| format!("无法确认备份已保存：{e}"))?;
            }
            return Ok(None);
        }
        if now <= at {
            now = at.checked_add(1).ok_or("备份时间无效")?;
        }
    }
    let name = format!("notes-{now}{suffix}.json");
    atomic_write(dir.join(&name), raw)?;
    existing.push(name.clone());
    for old in surplus(existing) {
        let _ = std::fs::remove_file(dir.join(old));
    }
    Ok(Some(name))
}

// The caller still holds the notes lock. Only byte-identical snapshots may
// satisfy a pending purge; the daily time limit does not apply.
pub(crate) fn snapshot_before_purge(root: &Path) -> Result<(), String> {
    let bytes = notes::snapshot_bytes(root)?.ok_or("回收站清理前未找到便签库")?;
    let mut file: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    notes::normalize(&mut file)?;
    save_snapshot(root, bytes, true, "")?;
    #[cfg(unix)]
    for directory in [root.join("backups"), root.to_owned()] {
        fs::File::open(directory).and_then(|dir| dir.sync_all())
            .map_err(|e| format!("无法确认备份目录已保存：{e}"))?;
    }
    Ok(())
}

/// Hourly check; a copy is made at most once every 20 hours and only when something changed.
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        loop {
            {
                let state = app.state::<NotesFileLock>();
                let guard = state.0.lock();
                if guard.is_ok() {
                    if let Err(error) = snapshot(&app, false, "") {
                        eprintln!("自动备份：{error}");
                    }
                }
                drop(guard);
            }
            if let Err(error) = notes::empty_expired_trash(&app) {
                eprintln!("自动清理回收站：{error}");
            }
            if let Err(error) = crate::external_backup::scheduled(app.clone()).await {
                eprintln!("自动完整备份：{error}");
            }
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        }
    });
}

#[tauri::command]
pub fn backup_now(app: AppHandle) -> Result<Option<String>, String> {
    let state = app.state::<NotesFileLock>();
    let _guard = state.0.lock().map_err(|_| "Cannot lock notes")?;
    snapshot(&app, true, "")
}

/// Backups, newest first, with how many notes (not counting the trash) each holds.
#[tauri::command]
pub fn list_backups(app: AppHandle) -> Result<Value, String> {
    let dir = folder(&app)?;
    let mut list: Vec<Value> = names(&dir)?
        .into_iter()
        .filter_map(|name| {
            let (at, restore) = parse_name(&name)?;
            let raw = std::fs::read_to_string(dir.join(&name)).ok()?;
            let file: Value = serde_json::from_str(&raw).ok()?;
            let count = file["notes"]
                .as_object()
                .map_or(0, |n| n.values().filter(|n| n["lifecycle"] != "trash").count());
            Some(json!({"name":name,"at":at,"beforeRestore":restore,"size":raw.len(),"notes":count}))
        })
        .collect();
    list.sort_by_key(|b| std::cmp::Reverse(b["at"].as_u64()));
    Ok(json!(list))
}

/// Replace the library with a backup. Every editor saves first (as before an update); the
/// current library is kept as a "before restore" copy; then the app restarts on the backup.
#[tauri::command]
pub async fn restore_backup(app: AppHandle, name: String) -> Result<(), String> {
    if parse_name(&name).is_none() {
        return Err("备份文件名无效".into());
    }
    let raw = std::fs::read_to_string(folder(&app)?.join(&name)).map_err(|e| format!("无法读取备份：{e}"))?;
    let mut parsed: Value = serde_json::from_str(&raw).map_err(|_| "备份文件已损坏，未恢复")?;
    notes::normalize(&mut parsed)?;
    let attempt = crate::prepare_update(&app)
        .await
        .map_err(|_| "便签尚未全部保存，已取消恢复。请重试".to_string())?;
    let replaced = (|| {
        let state = app.state::<NotesFileLock>();
        let _guard = state.0.lock().map_err(|_| "Cannot lock notes")?;
        snapshot(&app, true, RESTORE_SUFFIX)?;
        atomic_write(data_file(&app, "notes.json")?, raw)?;
        notes::forget();
        Ok::<(), String>(())
    })();
    match replaced {
        Ok(()) => app.restart(),
        Err(error) => {
            crate::resume_after_update(&app, attempt);
            Err(error)
        }
    }
}

/// A path inside the export folder: plain relative components only.
fn safe_relative(path: &str) -> Option<PathBuf> {
    let rel = Path::new(path);
    let ok = !path.is_empty()
        && rel.components().all(|c| matches!(c, Component::Normal(_)))
        && !path.contains('\\')
        && !path.contains(':');
    ok.then(|| rel.to_path_buf())
}

#[derive(serde::Deserialize)]
pub struct MarkdownFile {
    path: String,
    content: String,
    assets: Vec<String>,
}

/// Write the Markdown files the center prepared into a new folder inside `dir`,
/// copying any local `assets/<file>` images referenced by the notes alongside them.
#[tauri::command]
pub fn export_notes(app: AppHandle, dir: String, folder: String, files: Vec<MarkdownFile>) -> Result<Value, String> {
    let (base, missing) = export_markdown_folder(&data_dir(&app)?, Path::new(&dir), &folder, &files)?;
    Ok(json!({"path": base.to_string_lossy(), "missing": missing}))
}

/// The folder and the images the notes refer to but this library no longer has.
fn export_markdown_folder(root: &Path, dir: &Path, folder: &str, files: &[MarkdownFile]) -> Result<(PathBuf, Vec<String>), String> {
    let name = safe_relative(folder)
        .filter(|p| p.components().count() == 1)
        .ok_or("导出文件夹名无效")?;
    let base = dir.join(name);
    if base.try_exists().map_err(|e| e.to_string())? {
        return Err("导出文件夹已存在".into());
    }
    let stage = tempfile::tempdir_in(dir).map_err(|e| format!("无法创建导出文件夹：{e}"))?;
    let mut missing = Vec::new();
    for file in files {
        let rel = safe_relative(&file.path).ok_or("导出文件名无效")?;
        let target = stage.path().join(rel);
        let parent = target.parent().ok_or("导出文件名无效")?;
        fs::create_dir_all(parent).map_err(|e| format!("无法创建文件夹：{e}"))?;
        fs::File::create_new(&target)
            .and_then(|mut f| { f.write_all(file.content.as_bytes())?; f.sync_all() })
            .map_err(|e| format!("无法写入 {}：{e}", target.display()))?;
        for name in copy_referenced_assets(root, &file.assets, parent)? {
            if !missing.contains(&name) { missing.push(name); }
        }
    }
    if base.try_exists().map_err(|e| e.to_string())? {
        return Err("导出文件夹已存在".into());
    }
    fs::rename(stage.path(), &base).map_err(|e| format!("无法保存导出文件夹：{e}"))?;
    Ok((base, missing))
}

pub fn asset_mime(name: &str) -> Option<&'static str> {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

pub fn resolve_asset_file(app: &AppHandle, name: &str) -> Option<(PathBuf, &'static str)> {
    let clean = safe_relative(name).filter(|p| p.components().count() == 1)?;
    let mime = asset_mime(name)?;
    let path = data_dir(app).ok()?.join("assets").join(clean);
    path.is_file().then_some((path, mime))
}

/// Extract safe `assets/<filename>` names referenced in Markdown text.
pub fn extract_asset_names(markdown: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut rest = markdown;
    while let Some(pos) = rest.find("assets/") {
        let after = &rest[pos + "assets/".len()..];
        let end = after
            .find(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '_' | '.'))
            .unwrap_or(after.len());
        let candidate = &after[..end];
        if !candidate.is_empty()
            && safe_relative(candidate).is_some_and(|p| p.components().count() == 1)
            && asset_mime(candidate).is_some()
            && !names.iter().any(|n| n == candidate)
        {
            names.push(candidate.to_string());
        }
        rest = &after[end..];
    }
    names
}

/// Returns the images the note refers to but this library no longer has; the text is exported anyway.
pub fn export_markdown(root: &Path, path: &Path, body: &str, assets: &[String]) -> Result<Vec<String>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() => return Err("导出位置不是普通文件".into()),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("无法检查导出位置：{e}")),
        _ => {}
    }
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut staged = tempfile::NamedTempFile::new_in(parent).map_err(|e| format!("无法创建导出文件：{e}"))?;
    staged.write_all(body.as_bytes()).and_then(|()| staged.as_file().sync_all())
        .map_err(|e| format!("无法写入便签：{e}"))?;
    let missing = copy_referenced_assets(root, assets, parent)?;
    staged.persist(path).map_err(|e| format!("无法保存便签：{e}"))?;
    Ok(missing)
}

fn existing_asset(target: &Path, bytes: &[u8]) -> Result<bool, String> {
    let metadata = match fs::symlink_metadata(target) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("无法检查附件 {}：{e}", target.display())),
    };
    if metadata.is_file() && metadata.len() == bytes.len() as u64
        && fs::read(target).map_err(|e| format!("无法读取已有附件 {}：{e}", target.display()))? == bytes
    {
        return Ok(true);
    }
    Err(format!("导出位置已有不同的附件 {}", target.display()))
}

fn copy_referenced_assets(root: &Path, names: &[String], target_dir: &Path) -> Result<Vec<String>, String> {
    let mut missing = Vec::new();
    if names.is_empty() {
        return Ok(missing);
    }
    let dest_dir = target_dir.join("assets");
    let mut pending = Vec::new();
    for name in names {
        // An image this library does not have is reported, not fatal: the text still exports.
        let Some(clean) = safe_relative(name).filter(|p| p.file_name() == Some(p.as_os_str()) && asset_mime(name).is_some()) else {
            if !missing.contains(name) { missing.push(name.clone()); }
            continue;
        };
        let source = root.join("assets").join(&clean);
        match fs::symlink_metadata(&source) {
            Ok(meta) if meta.is_file() => {}
            Ok(_) => return Err(format!("附件不是普通文件：{name}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if !missing.contains(name) { missing.push(name.clone()); }
                continue;
            }
            Err(e) => return Err(format!("无法读取附件 {name}：{e}")),
        }
        let bytes = fs::read(source).map_err(|e| format!("无法读取附件 {name}：{e}"))?;
        let target = dest_dir.join(clean);
        if existing_asset(&target, &bytes)? { continue; }
        let mut staged = tempfile::NamedTempFile::new_in(target_dir)
            .map_err(|e| format!("无法创建附件 {name}：{e}"))?;
        staged.write_all(&bytes).and_then(|()| staged.as_file().sync_all())
            .map_err(|e| format!("无法复制附件 {name}：{e}"))?;
        pending.push((staged, target));
    }
    if pending.is_empty() {
        return Ok(missing);
    }
    fs::create_dir_all(&dest_dir).map_err(|e| format!("无法创建附件目录：{e}"))?;
    if !fs::symlink_metadata(&dest_dir).is_ok_and(|m| m.is_dir()) {
        return Err("导出位置的附件目录无效".into());
    }
    // Each published file is complete. A retry can reuse it if a later publish fails.
    for (staged, target) in pending {
        if let Err(error) = staged.persist_noclobber(&target) {
            // Another export or a case-insensitive alias may have published it first.
            if error.error.kind() == std::io::ErrorKind::AlreadyExists {
                let bytes = fs::read(error.file.path()).map_err(|e| format!("无法读取暂存附件：{e}"))?;
                if existing_asset(&target, &bytes)? { continue; }
            }
            return Err(format!("无法保存附件 {}：{error}", target.display()));
        }
    }
    Ok(missing)
}

#[tauri::command]
pub fn save_note_image(app: AppHandle, ext: String, bytes: Vec<u8>) -> Result<String, String> {
    let clean_ext = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    let normalized = match clean_ext.as_str() {
        "png" => "png",
        "jpg" | "jpeg" => "jpg",
        "webp" => "webp",
        "gif" => "gif",
        _ => return Err("仅支持 png / jpg / webp / gif 图片".into()),
    };
    if bytes.is_empty() {
        return Err("图片数据为空".into());
    }
    if bytes.len() > 10 * 1024 * 1024 {
        return Err("图片超过 10 MB 上限".into());
    }
    let dir = data_dir(&app)?.join("assets");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建图片目录：{e}"))?;
    let filename = format!("{}.{normalized}", uuid::Uuid::new_v4());
    let path = dir.join(&filename);
    // Publish a complete image so concurrent backup cannot capture a partial file.
    let mut pending = tempfile::NamedTempFile::new_in(&dir).map_err(|e| format!("无法保存图片：{e}"))?;
    pending.write_all(&bytes).and_then(|()| pending.as_file().sync_all()).map_err(|e| format!("无法保存图片：{e}"))?;
    pending.persist_noclobber(&path).map_err(|e| format!("无法保存图片：{e}"))?;
    Ok(format!("assets/{filename}"))
}

#[tauri::command]
pub fn import_image_file(app: AppHandle, path: String) -> Result<String, String> {
    let src = PathBuf::from(&path);
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_string();
    let meta = std::fs::metadata(&src).map_err(|e| format!("无法读取图片：{e}"))?;
    if meta.len() > 10 * 1024 * 1024 {
        return Err("图片超过 10 MB 上限".into());
    }
    let bytes = std::fs::read(&src).map_err(|e| format!("无法读取图片：{e}"))?;
    save_note_image(app, ext, bytes)
}

static HIDE_FROM_CAPTURE: AtomicBool = AtomicBool::new(false);

pub fn is_capture_protected() -> bool {
    HIDE_FROM_CAPTURE.load(Ordering::Relaxed)
}

/// Ask the system to keep PinNote windows out of screenshots and screen sharing. Windows
/// honours this; on macOS some capture tools may still record them.
#[tauri::command]
pub fn set_capture_protection(app: AppHandle, enabled: bool) {
    HIDE_FROM_CAPTURE.store(enabled, Ordering::Relaxed);
    for window in app.webview_windows().values() {
        let _ = window.set_content_protected(enabled);
    }
    crate::refresh_tray_now(&app);
}

/// Windows created later (desktop notes, previews, the handle) follow the setting too.
pub fn protect_new(webview: &tauri::Webview) {
    if HIDE_FROM_CAPTURE.load(Ordering::Relaxed) {
        let _ = webview.window().set_content_protected(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn backup_names_are_strict() {
        assert_eq!(parse_name("notes-12.json"), Some((12, false)));
        assert_eq!(parse_name("notes-12-before-restore.json"), Some((12, true)));
        assert_eq!(parse_name("notes-.json"), None);
        assert_eq!(parse_name("../notes-12.json"), None);
        assert_eq!(parse_name("notes-1a.json"), None);
    }
    #[test]
    fn only_the_newest_copies_of_each_kind_are_kept() {
        let mut names: Vec<String> = (1..=20).map(|i| format!("notes-{i}.json")).collect();
        names.extend((1..=5).map(|i| format!("notes-{i}-before-restore.json")));
        let gone = surplus(names);
        assert_eq!(gone.len(), 6 + 2);
        assert!(gone.contains(&"notes-1.json".to_string()) && !gone.contains(&"notes-20.json".to_string()));
        assert!(gone.contains(&"notes-1-before-restore.json".to_string()));
    }
    #[test]
    fn export_paths_cannot_escape_the_folder() {
        assert!(safe_relative("归档/读书.md").is_some());
        for bad in ["", "../x.md", "/etc/x", "a/../../x", "C:x.md", "a\\b.md"] {
            assert!(safe_relative(bad).is_none(), "{bad}");
        }
    }
    #[test]
    fn extracts_only_safe_image_asset_references() {
        let md = "![图1](assets/abc-123.png) 与 ![重复](assets/abc-123.png) 以及 ![非法](assets/../secret.png) 和 ![非图](assets/doc.txt) 和 ![图2](assets/shot_2.webp)";
        assert_eq!(
            extract_asset_names(md),
            vec!["abc-123.png".to_string(), "shot_2.webp".to_string()]
        );
    }

    #[test]
    fn markdown_export_reports_missing_images_and_preserves_files_on_blocked_assets() {
        use std::fs;
        let source = tempfile::tempdir().unwrap();
        let dest = tempfile::tempdir().unwrap();
        let path = dest.path().join("note.md");
        let body = "![ok](assets/ok.png) ![missing](assets/missing.png)";
        fs::write(&path, "old note").unwrap();
        fs::create_dir(source.path().join("assets")).unwrap();
        fs::write(source.path().join("assets/ok.png"), "ok").unwrap();
        let missing = export_markdown(source.path(), &path, body, &["ok.png".into(), "missing.png".into(), "x.svg".into()]).unwrap();
        assert_eq!(missing, ["missing.png", "x.svg"]);
        assert_eq!(fs::read_to_string(&path).unwrap(), body);
        assert_eq!(fs::read_to_string(dest.path().join("assets/ok.png")).unwrap(), "ok");
        fs::write(&path, "old note").unwrap();
        let assets = dest.path().join("assets");
        fs::remove_dir_all(&assets).unwrap();
        fs::write(&assets, "keep").unwrap();
        assert!(export_markdown(source.path(), &path, "![ok](assets/ok.png)", &["ok.png".into()]).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "old note");
        assert_eq!(fs::read_to_string(&assets).unwrap(), "keep");
        fs::remove_file(&assets).unwrap();
        fs::create_dir(&assets).unwrap();
        fs::write(assets.join("ok.png"), "unrelated").unwrap();
        assert!(export_markdown(source.path(), &path, "![ok](assets/ok.png)", &["ok.png".into()]).is_err());
        assert_eq!(fs::read_to_string(assets.join("ok.png")).unwrap(), "unrelated");
        fs::write(assets.join("ok.png"), "ok").unwrap();
        export_markdown(source.path(), &path, "![ok](assets/ok.png)", &["ok.png".into()]).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "![ok](assets/ok.png)");
        fs::remove_file(assets.join("ok.png")).unwrap();
        export_markdown(source.path(), &path, "两处引用", &["ok.png".into(), "ok.png".into()]).unwrap();
        assert_eq!(fs::read_to_string(assets.join("ok.png")).unwrap(), "ok");
    }

    #[test]
    fn bulk_export_publishes_a_complete_folder_and_can_retry_the_same_name() {
        use std::fs;
        let source = tempfile::tempdir().unwrap();
        let dest = tempfile::tempdir().unwrap();
        let files = [
            MarkdownFile { path: "one.md".into(), content: "![remote](https://example.org/assets/remote.png)".into(), assets: vec![] },
            MarkdownFile { path: "归档/two.md".into(), content: "![local](assets/img.png)".into(), assets: vec!["img.png".into()] },
        ];
        let export = || export_markdown_folder(source.path(), dest.path(), "export", &files);
        let (saved, missing) = export().unwrap();
        assert_eq!(missing, ["img.png"]);
        assert_eq!(fs::read_to_string(saved.join("归档/two.md")).unwrap(), files[1].content);
        assert!(!saved.join("归档/assets").exists());
        assert!(export().is_err());
        fs::remove_dir_all(&saved).unwrap();
        fs::create_dir(source.path().join("assets")).unwrap();
        fs::write(source.path().join("assets/img.png"), "png").unwrap();
        let (saved, missing) = export().unwrap();
        assert!(missing.is_empty());
        assert_eq!(fs::read_to_string(saved.join("归档/assets/img.png")).unwrap(), "png");
        assert_eq!(fs::read_to_string(saved.join("one.md")).unwrap(), files[0].content);
    }

    #[test]
    fn markdown_with_only_image_examples_needs_no_attachments() {
        let source = tempfile::tempdir().unwrap();
        let dest = tempfile::tempdir().unwrap();
        let body = "```markdown\n![example](assets/demo.png)\n```";
        let target = dest.path().join("code.md");
        assert!(export_markdown(source.path(), &target, body, &[]).unwrap().is_empty());
        assert_eq!(fs::read_to_string(target).unwrap(), body);
    }
}
