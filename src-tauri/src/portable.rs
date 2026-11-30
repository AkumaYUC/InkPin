use crate::{backup, data_dir, notes, NotesFileLock};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

const RECORDS: &[&str] = &[
    "notes.json",
    "note.json",
    "templates.json",
    "settings.json",
    "versions.json",
    "activity.json",
];
const PENDING: &str = ".inkpin-restore";
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Serialize, Deserialize)]
struct Manifest {
    format: String,
    version: u32,
    files: BTreeMap<String, String>,
}

#[derive(Serialize)]
pub struct Preview {
    notes: usize,
    assets: usize,
    records: Vec<String>,
    missing: Vec<String>,
    fingerprint: String,
}

fn regular(path: &Path) -> Result<()> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(format!("需要普通文件：{}", path.display()).into());
    }
    Ok(())
}

fn asset_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    name.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        && !name.starts_with('.')
        && backup::asset_mime(name).is_some()
        && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !matches!(
            stem.as_bytes(),
            [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
        )
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut f = fs::File::create_new(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}

// Only application-owned portable data is eligible. Integration credentials and
// machine-specific connection files live alongside it in the data directory.
pub(crate) fn capture(source: &Path, dest: &Path) -> Result<()> {
    let mut names = Vec::new();
    for &name in RECORDS {
        if source.join(name).try_exists()? {
            names.push(name.to_owned());
        }
    }
    let assets = source.join("assets");
    if assets.try_exists()? {
        if !fs::symlink_metadata(&assets)?.is_dir() {
            return Err("附件目录无效".into());
        }
        for entry in fs::read_dir(assets)? {
            let entry = entry?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| "附件名称无效")?;
            if backup::asset_mime(&name).is_some() {
                if !asset_name(&name) {
                    return Err(format!("附件名称无法跨平台迁移：{name}").into());
                }
                names.push(format!("assets/{name}"));
            }
        }
    }
    fs::create_dir(dest.join("assets"))?;
    let mut files = BTreeMap::new();
    for name in names {
        regular(&source.join(&name))?;
        let bytes = if name == "notes.json" {
            notes::snapshot_bytes(source)?.ok_or("便签库在备份过程中消失")?
        } else {
            fs::read(source.join(&name))?
        };
        write_new(&dest.join(&name), &bytes)?;
        files.insert(name, digest(&bytes));
    }
    let manifest = Manifest {
        format: "InkPin".into(),
        version: 1,
        files,
    };
    write_new(
        &dest.join("manifest.json"),
        &serde_json::to_vec_pretty(&manifest)?,
    )
}

// Validate and optionally stage exactly the bytes inspected, before touching live data.
fn inspect(source: &Path, stage: Option<&Path>) -> Result<Preview> {
    regular(&source.join("manifest.json"))?;
    let raw = fs::read(source.join("manifest.json"))?;
    let manifest: Manifest = serde_json::from_slice(&raw)?;
    if manifest.format != "InkPin" || manifest.version != 1 {
        return Err("无法识别此备份格式或版本".into());
    }
    let mut summary = Preview {
        notes: 0,
        assets: 0,
        records: vec![],
        missing: vec![],
        fingerprint: digest(&raw),
    };
    let mut refs = BTreeSet::new();
    let mut asset_keys = BTreeSet::new();
    if let Some(dir) = stage {
        fs::create_dir(dir.join("assets"))?;
    }
    for (name, hash) in &manifest.files {
        let asset = name.strip_prefix("assets/");
        if let Some(file) = asset {
            if !asset_name(file)
                || !asset_keys.insert(file.to_ascii_lowercase())
                || !fs::symlink_metadata(source.join("assets"))?.is_dir()
            {
                return Err("备份附件路径无效或重名".into());
            }
        } else if !RECORDS.contains(&name.as_str()) {
            return Err(format!("未知备份条目：{name}").into());
        }
        let path = source.join(name);
        regular(&path)?;
        let bytes = fs::read(path)?;
        if digest(&bytes) != *hash {
            return Err(format!("校验失败：{name}").into());
        }
        if asset.is_some() {
            summary.assets += 1;
        } else {
            let mut value: serde_json::Value = serde_json::from_slice(&bytes)?;
            if !value.is_object() {
                return Err(format!("数据格式错误：{name}").into());
            }
            if name == "notes.json" {
                notes::normalize(&mut value)?;
                summary.notes = value["notes"].as_object().unwrap().len();
            }
            if name == "templates.json" && !value["templates"].is_object() {
                return Err("模板数据格式错误".into());
            }
            if name == "note.json"
                && !manifest.files.contains_key("notes.json")
                && value["content"].is_string()
            {
                summary.notes = 1;
            }
            refs.extend(backup::extract_asset_names(std::str::from_utf8(&bytes)?));
            summary.records.push(name.clone());
        }
        if let Some(dir) = stage {
            write_new(&dir.join(name), &bytes)?;
        }
    }
    summary.missing = refs
        .into_iter()
        .filter(|n| !manifest.files.contains_key(&format!("assets/{n}")))
        .collect();
    if let Some(dir) = stage {
        write_new(&dir.join("manifest.json"), &raw)?;
    }
    Ok(summary)
}

pub(crate) fn export_to(root: &Path, parent: &Path, prefix: &str) -> Result<PathBuf> {
    let stage = tempfile::tempdir_in(parent)?;
    capture(root, stage.path())?;
    let preview = inspect(stage.path(), None)?;
    if prefix == "InkPin-auto" && !preview.missing.is_empty() {
        return Err(format!("缺少引用的附件：{}", preview.missing.join("、")).into());
    }
    let dest = parent.join(format!(
        "{prefix}-{}-{}",
        notes::now(),
        uuid::Uuid::new_v4()
    ));
    fs::rename(stage.path(), &dest)?;
    Ok(dest)
}

// Apply immutable staged data at startup, before any editor or background writer.
// Each rename is atomic. After an interruption, startup repeats the same transaction.
// Remove only the files written by capture. Leave modified packages and user additions alone.
pub(crate) fn expire_auto(dir: &Path, expected: &str) -> Result<()> {
    if !fs::symlink_metadata(dir)?.is_dir() || inspect(dir, None)?.fingerprint != expected {
        return Err("旧备份已更改，已保留".into());
    }
    let manifest: Manifest = serde_json::from_slice(&fs::read(dir.join("manifest.json"))?)?;
    let expected_names: BTreeSet<_> = manifest
        .files
        .keys()
        .cloned()
        .chain(["assets".into(), "manifest.json".into()])
        .collect();
    if !fs::symlink_metadata(dir.join("assets"))?.is_dir() {
        return Err("附件目录已更改".into());
    }
    for (folder, prefix) in [(dir.to_owned(), ""), (dir.join("assets"), "assets/")] {
        for entry in fs::read_dir(folder)? {
            if !expected_names
                .contains(&format!("{prefix}{}", entry?.file_name().to_string_lossy()))
            {
                return Err("旧备份中有额外文件，已保留".into());
            }
        }
    }
    for name in manifest.files.keys() {
        fs::remove_file(dir.join(name))?;
    }
    fs::remove_file(dir.join("manifest.json"))?;
    fs::remove_dir(dir.join("assets"))?;
    fs::remove_dir(dir)?;
    Ok(())
}

fn apply(source: &Path, root: &Path) -> Result<()> {
    let preview = inspect(source, None)?;
    let manifest: Manifest = serde_json::from_slice(&fs::read(source.join("manifest.json"))?)?;
    let assets = root.join("assets");
    if !assets.try_exists()? {
        fs::create_dir(&assets)?;
    }
    if !fs::symlink_metadata(&assets)?.is_dir() {
        return Err("附件目录无效".into());
    }
    for name in manifest
        .files
        .keys()
        .filter(|name| name.starts_with("assets/"))
    {
        let mut temp = tempfile::NamedTempFile::new_in(&assets)?;
        io::copy(&mut fs::File::open(source.join(name))?, &mut temp)?;
        temp.as_file().sync_all()?;
        temp.persist(root.join(name))?;
    }
    for entry in fs::read_dir(&assets)? {
        let entry = entry?;
        let name = entry.file_name();
        if name
            .to_str()
            .is_some_and(|n| asset_name(n) && !manifest.files.contains_key(&format!("assets/{n}")))
        {
            fs::remove_file(entry.path())?;
        }
    }
    for &name in RECORDS {
        let target = root.join(name);
        if preview.records.iter().any(|s| s == name) {
            let mut temp = tempfile::NamedTempFile::new_in(root)?;
            io::copy(&mut fs::File::open(source.join(name))?, &mut temp)?;
            temp.as_file().sync_all()?;
            temp.persist(target)?;
        } else if target.try_exists()? {
            fs::remove_file(target)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(dir: &Path, label: &str) -> Result<()> {
        fs::create_dir_all(dir.join("assets"))?;
        let file = serde_json::json!({"version":2,"notes":{"a":{"title":label,"content":"![a](assets/img.png) ![b](assets/lost.png)"}}});
        fs::write(dir.join("notes.json"), file.to_string())?;
        fs::write(dir.join("assets/img.png"), label)?;
        for (name, text) in [
            ("templates.json", r#"{"templates":{"one":{}}}"#),
            ("settings.json", r#"{"theme":"dark"}"#),
            ("activity.json", "{}"),
            ("versions.json", "{}"),
        ] {
            fs::write(dir.join(name), text)?;
        }
        Ok(())
    }

    #[test]
    fn portable_geometry_roundtrip() -> Result<()> {
        let source = tempfile::tempdir()?;
        let disk = tempfile::tempdir()?;
        let restored = tempfile::tempdir()?;
        fs::write(
            source.path().join("notes.json"),
            r#"{"version":2,"_geometryGeneration":"g","notes":{"a":{"title":"note","content":"body","window":{"x":1}}}}"#,
        )?;
        fs::write(
            source.path().join("notes-windows.json"),
            r#"{"generation":"g","windows":{"a":{"x":24}}}"#,
        )?;
        let package = export_to(source.path(), disk.path(), "InkPin-auto")?;
        assert!(!package.join("notes-windows.json").exists());
        apply(&package, restored.path())?;
        let file: serde_json::Value =
            serde_json::from_slice(&fs::read(restored.path().join("notes.json"))?)?;
        assert_eq!(file["notes"]["a"]["window"]["x"], 24);
        assert!(file.get("_geometryGeneration").is_none());
        Ok(())
    }

    #[test]
    fn migration_checks_manifest_and_replaces_portable_data_only() -> Result<()> {
        let a = tempfile::tempdir()?;
        let b = tempfile::tempdir()?;
        let bundles = tempfile::tempdir()?;
        sample(a.path(), "new")?;
        sample(b.path(), "old")?;
        fs::write(a.path().join("mcp-connection.json"), "source secret")?;
        fs::write(b.path().join("mcp-connection.json"), "local secret")?;
        fs::write(b.path().join("assets/obsolete.jpg"), "old")?;
        fs::remove_file(a.path().join("settings.json"))?;
        let package = export_to(a.path(), bundles.path(), "InkPin")?;
        let preview = inspect(&package, None)?;
        assert_eq!((preview.notes, preview.assets), (1, 1));
        assert_eq!(preview.missing, ["lost.png"]);
        assert!(!package.join("mcp-connection.json").exists());
        apply(&package, b.path())?;
        for name in [
            "notes.json",
            "assets/img.png",
            "versions.json",
            "activity.json",
            "templates.json",
        ] {
            assert_eq!(
                fs::read(b.path().join(name))?,
                fs::read(a.path().join(name))?
            );
        }
        assert!(!b.path().join("assets/obsolete.jpg").exists());
        assert!(!b.path().join("settings.json").exists());
        assert_eq!(
            fs::read(b.path().join("mcp-connection.json"))?,
            b"local secret"
        );
        fs::write(package.join("assets/img.png"), "damaged")?;
        assert!(apply(&package, b.path()).is_err());
        assert_eq!(fs::read(b.path().join("assets/img.png"))?, b"new");
        Ok(())
    }

    #[test]
    fn interrupted_restore_with_corrupt_stage_rolls_back_at_startup() -> Result<()> {
        let root = tempfile::tempdir()?;
        sample(root.path(), "original")?;
        let backups = root.path().join("backups");
        fs::create_dir(&backups)?;
        let recovery = export_to(root.path(), &backups, "InkPin-before")?;
        let pending = root.path().join(PENDING);
        fs::create_dir(&pending)?;
        fs::write(
            pending.join("recovery"),
            recovery.file_name().unwrap().to_str().unwrap(),
        )?;
        fs::write(root.path().join("assets/img.png"), "partly restored")?;
        finish_restore(root.path())?;
        assert_eq!(fs::read(root.path().join("assets/img.png"))?, b"original");
        assert!(!pending.exists());
        assert!(root.path().join("restore-error.txt").exists());
        Ok(())
    }
}

pub fn finish_restore(root: &Path) -> Result<()> {
    let pending = root.join(PENDING);
    if !pending.try_exists()? {
        return Ok(());
    }
    let recovery = fs::read_to_string(pending.join("recovery"))?;
    if !recovery.starts_with("InkPin-before-")
        || !recovery
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("恢复记录无效".into());
    }
    let old = root.join("backups").join(recovery);
    if let Err(error) = apply(&pending.join("data"), root) {
        apply(&old, root)?;
        eprintln!("备份恢复失败，已回滚：{error}");
        crate::atomic_write(root.join("restore-error.txt"), error.to_string())?;
    } else if root.join("restore-error.txt").try_exists()? {
        fs::remove_file(root.join("restore-error.txt"))?;
    }
    let completed = root.join(format!(".restore-done-{}", uuid::Uuid::new_v4()));
    fs::rename(pending, &completed)?;
    let _ = fs::remove_dir_all(completed);
    Ok(())
}

#[tauri::command]
pub fn bundle_restore_error(app: AppHandle) -> std::result::Result<Option<String>, String> {
    crate::read_optional(data_dir(&app)?.join("restore-error.txt"))
}

#[tauri::command]
pub async fn inspect_bundle(dir: PathBuf) -> std::result::Result<Preview, String> {
    tauri::async_runtime::spawn_blocking(move || inspect(&dir, None).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_bundle(app: AppHandle, dir: PathBuf) -> std::result::Result<PathBuf, String> {
    let attempt = crate::prepare_update(&app).await?;
    let handle = app.clone();
    let captured = tauri::async_runtime::spawn_blocking(move || -> Result<tempfile::TempDir> {
        let root = data_dir(&handle)?;
        let local = tempfile::tempdir_in(&root)?;
        let state = handle.state::<NotesFileLock>();
        let _guard = state.0.lock().map_err(|_| "无法锁定便签库")?;
        capture(&root, local.path())?;
        Ok(local)
    })
    .await;
    crate::resume_after_update(&app, attempt);
    let local = captured.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || export_to(local.path(), &dir, "InkPin"))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn restore_bundle(
    app: AppHandle,
    dir: PathBuf,
    fingerprint: String,
) -> std::result::Result<(), String> {
    let attempt = crate::prepare_update(&app).await?;
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let root = data_dir(&handle)?;
        let stage = tempfile::tempdir_in(&root)?;
        let data = stage.path().join("data");
        fs::create_dir(&data)?;
        if inspect(&dir, Some(&data))?.fingerprint != fingerprint {
            return Err("备份已变更，请重新预览".into());
        }
        let state = handle.state::<NotesFileLock>();
        let _guard = state.0.lock().map_err(|_| "无法锁定便签库")?;
        let backups = root.join("backups");
        fs::create_dir_all(&backups)?;
        let old = export_to(&root, &backups, "InkPin-before")?;
        write_new(
            &stage.path().join("recovery"),
            old.file_name().unwrap().to_str().unwrap().as_bytes(),
        )?;
        fs::rename(stage.path(), root.join(PENDING))?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r.map_err(|e| e.to_string()));
    match result {
        Ok(()) => app.restart(),
        Err(e) => {
            crate::resume_after_update(&app, attempt);
            Err(e)
        }
    }
}
