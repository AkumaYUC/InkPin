use crate::{atomic_write, data_dir, notes, portable, NotesFileLock};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const FILE: &str = "external-backup.json";
const DAY: u64 = 24 * 3600 * 1000;
const KEEP: usize = 7;
static OPERATION: Mutex<()> = Mutex::new(());

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    destination: Option<PathBuf>,
    last_success: Option<u64>,
    last_attempt: Option<u64>,
    last_error: Option<String>,
    // Only expire bundles this installation actually published at this destination.
    owned: Vec<(String, String)>,
}

fn load(root: &Path) -> Result<Status> {
    match fs::read(root.join(FILE)) {
        Ok(raw) => Ok(serde_json::from_slice(&raw)?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Status::default()),
        Err(e) => Err(e.into()),
    }
}

fn save(root: &Path, state: &Status) -> Result<()> {
    Ok(atomic_write(
        root.join(FILE),
        serde_json::to_string(state)?,
    )?)
}

fn configure(root: &Path, dir: Option<PathBuf>) -> Result<Status> {
    let state = load(root)?;
    let destination = if let Some(dir) = dir {
        let parent = dir.canonicalize()?;
        if parent.starts_with(root.canonicalize()?) {
            return Err("请选择应用数据目录以外的位置".into());
        }
        if state.destination.as_ref().and_then(|p| p.parent()) == Some(parent.as_path())
            && state.destination.as_ref().is_some_and(|p| p.is_dir())
        {
            return Ok(state);
        }
        // Require this unique directory to exist on each run, even when a mount point is reused.
        let folder = parent.join(format!("InkPin-backups-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&folder)?;
        Some(folder)
    } else {
        None
    };
    let state = Status {
        destination,
        ..Default::default()
    };
    save(root, &state)?;
    Ok(state)
}

fn run(
    root: &Path,
    force: bool,
    now: u64,
    publish: impl FnOnce(&Path) -> Result<PathBuf>,
) -> Result<Status> {
    let mut state = load(root)?;
    let Some(dir) = state.destination.as_ref() else {
        return Ok(state);
    };
    if !force
        && state
            .last_success
            .is_some_and(|at| now >= at && now - at < DAY)
    {
        return Ok(state);
    }
    let result = (|| -> Result<()> {
        if !fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()) || dir.canonicalize()? != *dir {
            return Err("找不到已配置的备份目录，请重新连接原来的磁盘".into());
        }
        let path = publish(dir)?;
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("无效备份名称")?
            .to_owned();
        let hash = format!(
            "{:x}",
            Sha256::digest(fs::read(path.join("manifest.json"))?)
        );
        state.owned.push((name, hash));
        state.last_success = Some(now);
        while state.owned.len() > KEEP {
            let (name, hash) = state.owned.remove(0);
            if !name.starts_with("InkPin-auto-")
                || Path::new(&name).file_name().and_then(|s| s.to_str()) != Some(name.as_str())
            {
                return Err("旧备份名称无效".into());
            }
            let old = dir.join(name);
            if old.try_exists()? {
                portable::expire_auto(&old, &hash)?;
            }
        }
        Ok(())
    })();
    state.last_attempt = Some(now);
    state.last_error = result.err().map(|e| e.to_string());
    save(root, &state)?;
    Ok(state)
}

async fn execute(app: AppHandle, force: bool) -> std::result::Result<Status, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Status> {
        let _operation = OPERATION.lock().map_err(|_| "无法锁定备份任务")?;
        let root = data_dir(&app)?;
        run(&root, force, notes::now(), |dir| {
            let local = tempfile::tempdir_in(&root)?;
            {
                let state = app.state::<NotesFileLock>();
                let _guard = state.0.lock().map_err(|_| "无法锁定便签库")?;
                portable::capture(&root, local.path())?;
            }
            portable::export_to(local.path(), dir, "InkPin-auto")
        })
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

pub async fn scheduled(app: AppHandle) -> std::result::Result<(), String> {
    execute(app, false).await.map(|_| ())
}

#[tauri::command]
pub async fn run_external_backup(app: AppHandle) -> std::result::Result<Status, String> {
    execute(app, true).await
}

#[tauri::command]
pub async fn external_backup_status(app: AppHandle) -> std::result::Result<Status, String> {
    load(&data_dir(&app)?).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_external_backup(
    app: AppHandle,
    dir: Option<PathBuf>,
) -> std::result::Result<Status, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Status> {
        let _operation = OPERATION.lock().map_err(|_| "无法锁定备份任务")?;
        configure(&data_dir(&app)?, dir)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disconnected_drive_and_invalid_source_preserve_last_good_copy() -> Result<()> {
        let root = tempfile::tempdir()?;
        let disk = tempfile::tempdir()?;
        let dest = configure(root.path(), Some(disk.path().into()))?
            .destination
            .unwrap();
        let publish = |dir: &Path| portable::export_to(root.path(), dir, "InkPin-auto");
        fs::write(root.path().join("settings.json"), "{}")?;
        let first = run(root.path(), false, 1, publish)?;
        let copy = dest.join(&first.owned[0].0);
        run(root.path(), false, DAY, |_| panic!("daily throttle"))?;
        let offline = disk.path().join("offline");
        fs::rename(&dest, &offline)?;
        run(root.path(), false, DAY + 1, |_| panic!("drive missing"))?;
        let persisted = load(root.path())?;
        assert_eq!(persisted.last_success, Some(1));
        assert_eq!(persisted.last_attempt, Some(DAY + 1));
        assert!(persisted.last_error.is_some());
        assert!(!dest.exists());
        fs::rename(offline, &dest)?;
        fs::write(root.path().join("settings.json"), "invalid")?;
        assert!(run(root.path(), false, DAY + 2, publish)?
            .last_error
            .is_some());
        assert_eq!(fs::read(copy.join("settings.json"))?, b"{}");
        assert_eq!(fs::read_dir(&dest)?.count(), 1);
        fs::write(root.path().join("settings.json"), "{}")?;
        assert_eq!(
            run(root.path(), false, DAY + 3, publish)?.last_success,
            Some(DAY + 3)
        );
        assert!(load(root.path())?.last_error.is_none());
        Ok(())
    }

    #[test]
    fn retention_preserves_modified_bundles_and_untracked_folders() -> Result<()> {
        let root = tempfile::tempdir()?;
        let disk = tempfile::tempdir()?;
        let dest = configure(root.path(), Some(disk.path().into()))?
            .destination
            .unwrap();
        let publish = |dir: &Path| portable::export_to(root.path(), dir, "InkPin-auto");
        let first = run(root.path(), true, 1, publish)?;
        let custom = dest.join(&first.owned[0].0).join("assets/personal.txt");
        fs::write(&custom, "keep me")?;
        let second = run(root.path(), true, 2, publish)?;
        let expires = dest.join(&second.owned[1].0);
        let other = dest.join("InkPin-auto-unknown");
        fs::create_dir(&other)?;
        for i in 3..=9 {
            run(root.path(), true, i, publish)?;
        }
        assert!(other.exists());
        assert_eq!(fs::read(custom)?, b"keep me");
        assert!(!expires.exists());
        assert_eq!(fs::read_dir(&dest)?.count(), KEEP + 2);
        configure(root.path(), None)?;
        run(root.path(), true, 10, |_| panic!("disabled"))?;
        assert_eq!(fs::read_dir(dest)?.count(), KEEP + 2);
        Ok(())
    }
}
