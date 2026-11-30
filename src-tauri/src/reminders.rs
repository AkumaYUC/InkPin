use crate::{data_file, notes, NotesFileLock};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

// Claim before delivery: at-most-once across restarts, even when a process exits
// between the OS call and writing state. OS delivery itself is not guaranteed.
pub fn claim_due(file: &mut Value, now: u64) -> Vec<Value> {
    let mut due = Vec::new();
    if let Some(notes) = file["notes"].as_object_mut() {
        for note in notes.values_mut() {
            if note["lifecycle"] == "active"
                && note["reminder"]["state"] == "pending"
                && note["reminder"]["at"].as_u64().is_some_and(|at| at <= now)
            {
                note["reminder"]["state"] = json!("due");
                note["reminder"]["claimedAt"] = json!(now);
                // Reminder delivery is metadata: do not invalidate an editor draft.
                due.push(note.clone());
            }
        }
    }
    due
}

fn record_result(file: &mut Value, claim: &Value, error: Option<&str>) -> Option<Value> {
    let note = file["notes"].get_mut(claim["id"].as_str()?)?;
    if note["reminder"] != claim["reminder"] || note["lifecycle"] != "active" {
        return None; // Cleared, paused or snoozed while the OS call was running.
    }
    note["reminder"]["notification"] = match error {
        Some(error) => json!({"state":"failed", "error":error}),
        None => json!({"state":"attempted"}),
    };
    Some(note.clone())
}

fn notify(app: &AppHandle, note: &Value) -> Result<(), String> {
    let notification = app.notification();
    match notification.permission_state() {
        Ok(tauri_plugin_notification::PermissionState::Granted) => (),
        Ok(_) => return Err("未获系统通知权限".into()),
        Err(e) => return Err(format!("无法检查通知权限：{e}")),
    }
    notification
        .builder()
        .title(note["title"].as_str().unwrap_or("InkPin"))
        .body("便签提醒到期 · 在便签中心打开或稍后提醒")
        .show()
        .map_err(|e| e.to_string())
}

fn dispatch(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<NotesFileLock>();
    let guard = state.0.lock().map_err(|_| "Cannot lock notes")?;
    if !data_file(app, "notes.json")?.exists() {
        return Ok(());
    }
    let mut file = notes::load(app)?;
    let due = claim_due(&mut file, notes::now());
    if due.is_empty() {
        return Ok(());
    }
    notes::store(app, &file)?;
    drop(guard);
    let results: Vec<_> = due
        .into_iter()
        .map(|note| {
            let error = notify(app, &note).err();
            (note, error)
        })
        .collect();
    let _guard = state.0.lock().map_err(|_| "Cannot lock notes")?;
    let mut file = notes::load(app)?;
    let updates: Vec<_> = results
        .into_iter()
        .filter_map(|(note, error)| {
            record_result(&mut file, &note, error.as_deref()).map(|note| (note, error))
        })
        .collect();
    if updates.is_empty() {
        return Ok(());
    }
    notes::store(app, &file)?;
    for (note, error) in updates {
        // Keep every window's copy of the note current without a full reload.
        let _ = app.emit(
            "notes-changed",
            json!({"id":note["id"],"note":note,"op":"reminder","layout":false}),
        );
        let _ = app.emit("reminder-due", json!({"note":note,"error":error}));
    }
    Ok(())
}

#[tauri::command]
pub fn reminder_permission(app: AppHandle) -> Result<String, String> {
    let permission = app
        .notification()
        .request_permission()
        .map_err(|e| e.to_string())?;
    Ok(format!("{permission:?}"))
}

pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            if let Err(error) = dispatch(&app) {
                let _ = app.emit("reminder-error", error);
            }
            tokio::time::sleep(std::time::Duration::from_secs(15)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn notification_result_survives_reload_and_late_results_cannot_undo_snooze() {
        for error in [None, Some("permission denied")] {
            let mut file = json!({"notes":{"a":{"id":"a","lifecycle":"active","reminder":{"at":1,"state":"pending"}}}});
            let claim = claim_due(&mut file, 2).pop().unwrap();
            record_result(&mut file, &claim, error).unwrap();
            let mut restarted: Value = serde_json::from_str(&file.to_string()).unwrap();
            let outcome = &restarted["notes"]["a"]["reminder"]["notification"];
            assert_eq!(
                outcome["state"],
                if error.is_some() {
                    "failed"
                } else {
                    "attempted"
                }
            );
            assert_eq!(outcome["error"].as_str(), error);
            assert!(claim_due(&mut restarted, 3).is_empty());
            restarted["notes"]["a"]["reminder"] = json!({"at":10,"state":"pending"});
            assert!(record_result(&mut restarted, &claim, error).is_none());
            assert_eq!(claim_due(&mut restarted, 10).len(), 1);
        }
    }
    #[test]
    fn missed_reminders_are_claimed_once_and_archives_are_paused() {
        let mut file = json!({"notes":{
            "a":{"lifecycle":"active","reminder":{"at":100,"state":"pending"}},
            "b":{"lifecycle":"archived","reminder":{"at":100,"state":"paused"}},
            "c":{"lifecycle":"active","reminder":{"at":900,"state":"pending"}}
        }});
        assert_eq!(claim_due(&mut file, 500).len(), 1);
        assert_eq!(file["notes"]["a"]["reminder"]["state"], "due");
        assert!(file["notes"]["a"]["reminder"]["notification"].is_null());
        let mut restarted: Value = serde_json::from_str(&file.to_string()).unwrap();
        assert!(claim_due(&mut restarted, 500).is_empty());
        assert_eq!(claim_due(&mut restarted, 1000).len(), 1);
    }
}
