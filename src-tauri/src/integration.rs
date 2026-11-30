use crate::{atomic_write, data_file, notes, read_optional, NotesFileLock};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

pub struct Integration(pub Mutex<Value>);

fn config(app: &AppHandle) -> Result<Value, String> {
    let raw = read_optional(data_file(app, "integration.json")?)?;
    match raw {
        Some(raw) => serde_json::from_str(&raw).map_err(|e| e.to_string()),
        None => Ok(json!({"enabled":false,"write":false,"scope":"selected"})),
    }
}

pub(crate) fn in_scope(settings: &Value, note: &Value) -> bool {
    match settings["scope"].as_str() {
        Some("all") => true,
        Some("active") => note["lifecycle"] == "active",
        Some("selected") if note["lifecycle"] == "active" => {
            settings["noteIds"].as_array().is_some_and(|ids| ids.contains(&note["id"])) ||
            settings["tags"].as_array().zip(note["tags"].as_array()).is_some_and(|(allowed, tags)| tags.iter().any(|t| allowed.contains(t)))
        }
        _ => false,
    }
}

fn tool(app: &AppHandle, request: &Value, settings: &Value, live: &mut Value) -> Result<Value, String> {
    if settings["enabled"] != true {
        return Err("INTEGRATION_DISABLED: 请在 InkPin 设置中启用集成".into());
    }
    let name = request["name"].as_str().ok_or("Missing tool name")?;
    let args = &request["arguments"];
    let state = app.state::<NotesFileLock>();
    let guard = state.0.lock().map_err(|_| "Cannot lock notes")?;
    let file = notes::load(app)?;
    let allowed = |n: &Value| in_scope(settings,n);
    let client = live["lastClient"].clone();
    if name == "search_notes" {
        let query = args["query"].as_str().unwrap_or("").to_lowercase();
        let results: Vec<_> = file["notes"]
            .as_object()
            .unwrap()
            .values()
            .filter(|n| {
                if !allowed(n) {
                    return false;
                }
                let tags = n["tags"]
                    .as_array()
                    .map(|list| {
                        list.iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(" ")
                    })
                    .unwrap_or_default();
                format!(
                    "{}\n{}\n{}",
                    n["title"].as_str().unwrap_or(""),
                    n["content"].as_str().unwrap_or(""),
                    tags
                )
                .to_lowercase()
                .contains(&query)
            })
            .take(100)
            .map(|n| {
                json!({
                    "id": n["id"],
                    "title": n["title"],
                    "revision": n["revision"],
                    "lifecycle": n["lifecycle"],
                    "placement": n["placement"],
                    "tags": n["tags"],
                    "starredAt": n["starredAt"]
                })
            })
            .collect();
        return Ok(json!(results));
    }
    if name == "create_note" {
        drop(guard);
        if settings["write"] != true {
            return Err("READ_ONLY: 未启用写入权限".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        if !matches!(settings["scope"].as_str(), Some("active" | "all")) {
            return Err("OUT_OF_SCOPE: 仅可操作已授权的便签".into());
        }
        let placement = match args.get("placement").and_then(Value::as_str) {
            Some("desktop") => "desktop",
            Some("center") | None => "center",
            Some(_) => return Err("placement must be 'center' or 'desktop'".into()),
        };
        let theme = match args.get("theme").and_then(Value::as_str) {
            Some(t)
                if matches!(
                    t,
                    "paper" | "cream" | "mint" | "rose" | "sky" | "grape" | "ink" | "custom"
                ) =>
            {
                t
            }
            None => "paper",
            Some(_) => return Err("Unsupported theme".into()),
        };
        let tags: Vec<String> = args
            .get("tags")
            .and_then(Value::as_array)
            .map(|list| {
                let mut seen = Vec::<String>::new();
                for item in list {
                    if let Some(raw) = item.as_str() {
                        let cleaned: String = raw.trim().trim_start_matches('#').trim().chars().take(20).collect();
                        if !cleaned.is_empty() && !seen.iter().any(|s| s.eq_ignore_ascii_case(&cleaned)) {
                            seen.push(cleaned);
                            if seen.len() >= 8 {
                                break;
                            }
                        }
                    }
                }
                seen
            })
            .unwrap_or_default();
        let mut note_payload = json!({
            "title": args["title"].as_str().unwrap_or(""),
            "content": args["content"].as_str().unwrap_or(""),
            "placement": placement,
            "theme": theme,
            "customColor": "#2563eb",
            "opacity": 0.96,
            "alwaysOnTop": true,
            "window": {"width": 420, "height": 560},
            "lastFocusedAt": 0
        });
        if !tags.is_empty() {
            note_payload["tags"] = json!(tags);
        }
        let created = notes::operation(
            app,
            json!({"id": id, "op": "create", "source": "agent", "client":client, "note": note_payload}),
        )?;
        if placement == "desktop" {
            let _ = app.emit("agent-open-note", json!({"id": id}));
        }
        return Ok(created);
    }
    let id = args["id"].as_str().ok_or("Missing note id")?;
    let note = file["notes"]
        .get(id)
        .filter(|n| allowed(n))
        .ok_or("NOT_FOUND_OR_OUT_OF_SCOPE")?
        .clone();
    if name == "read_note" {
        return Ok(note);
    }
    if settings["write"] != true {
        return Err("READ_ONLY: 未启用写入权限".into());
    }
    if name == "open_note" {
        if note["lifecycle"] != "active" {
            return Err("请先恢复便签".into());
        }
        app.emit("agent-open-note", json!({"id":id}))
            .map_err(|e| e.to_string())?;
        return Ok(json!({"id":id,"requested":true}));
    }
    let op = match name {
        "update_note" | "append_note" => "save",
        "archive_note" => "archive",
        "trash_note" => "trash",
        "restore_note" => "restore",
        "set_reminder" | "cancel_reminder" => "reminder",
        _ => return Err("Unknown tool".into()),
    };
    let mut mutation =
        json!({"id":id,"op":op,"source":"agent","client":client,"access":settings,"expectedRevision":args["expectedRevision"]});
    if op == "save" {
        let mut patch = json!({});
        if name == "append_note" {
            patch["content"] = json!(format!(
                "{}{}",
                note["content"].as_str().unwrap_or(""),
                args["content"].as_str().ok_or("content must be a string")?
            ));
        } else {
            for key in ["title", "content"] {
                if let Some(value) = args.get(key) {
                    if !value.is_string() {
                        return Err("title/content must be strings".into());
                    }
                    patch[key] = value.clone();
                }
            }
        }
        mutation["patch"] = patch;
        if name == "update_note" {
            if !args["expectedRevision"].is_u64() || args["expectedRevision"] != note["revision"] {
                return Err("VERSION_CONFLICT: 请重新读取版本".into());
            }
            if mutation["patch"].as_object().is_none_or(|p| p.is_empty()) { return Err("Missing title/content".into()); }
            if app.state::<notes::Drafts>().0.lock().map_err(|_| "Cannot lock drafts")?.contains_key(id) { return Err("EDITOR_BUSY: 有未保存草稿".into()); }
            if !live["pending"].is_null() { return Err("REVIEW_PENDING: 已有待审核的覆盖请求".into()); }
            mutation["reviewId"] = json!(uuid::Uuid::new_v4().to_string());
            live["pending"] = mutation;
            let _ = app.emit("integration-pending", ());
            return Ok(json!({"pending":true,"message":"请在设置 → 集成中预览并确认覆盖"}));
        }
    }
    if op == "reminder" {
        mutation["at"] = if name == "cancel_reminder" {
            Value::Null
        } else {
            args["at"].clone()
        };
    }
    drop(guard);
    notes::operation(app, mutation)
}

#[tauri::command]
pub fn integration_status(app: AppHandle) -> Result<Value, String> {
    let mut settings = config(&app)?;
    let live = app
        .state::<Integration>()
        .0
        .lock()
        .map_err(|_| "Cannot lock integration")?
        .clone();
    settings["connectionFile"] = json!(data_file(&app, "mcp-connection.json")?.to_string_lossy());
    settings["lastConnectedAt"] = live["lastConnectedAt"].clone();
    settings["lastClient"] = live["lastClient"].clone();
    settings["pending"] = live["pending"].clone();
    settings["listening"] = live["listening"].clone();
    Ok(settings)
}

/// What the "connect an agent" panel needs: where the adapter and Node live, and which
/// clients are present. Async so the one-time shell lookup never blocks the UI thread.
#[tauri::command]
pub async fn integration_setup(app: AppHandle) -> Result<Value, String> {
    let mut settings = json!({});
    settings["connectionFile"] = json!(data_file(&app, "mcp-connection.json")?.to_string_lossy());
    let script = script_file(&app);
    settings["scriptFile"] = json!(script.as_ref().map(|p| p.to_string_lossy().to_string()));
    // A quarantined app launched from Downloads or a disk image runs from a random,
    // read-only copy whose path disappears; a config pointing there breaks later.
    settings["translocated"] = json!(script
        .as_ref()
        .is_some_and(|p| p.to_string_lossy().contains("/AppTranslocation/")));
    settings["nodePath"] = json!(node_path());
    settings["clients"] = clients(&app);
    Ok(settings)
}

/// The stdio adapter shipped inside the app bundle (falls back to the repo copy in dev).
fn script_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    let bundled = app
        .path()
        .resolve("mcp/pinnote-mcp.mjs", tauri::path::BaseDirectory::Resource)
        .ok()
        .filter(|p| p.is_file());
    #[cfg(debug_assertions)]
    let bundled = bundled.or_else(|| {
        Some(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/pinnote-mcp.mjs"))
            .filter(|p| p.is_file())
            .and_then(|p| p.canonicalize().ok())
    });
    bundled
}

/// Absolute Node.js path, so clients started from the Dock (with a bare PATH) still find it.
/// Looked up once; falls back to plain `node`.
fn node_path() -> String {
    static NODE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    NODE.get_or_init(|| {
        #[cfg(unix)]
        {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
            let found = std::process::Command::new(shell)
                .args(["-lc", "command -v node"])
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
                .ok()
                .and_then(|out| String::from_utf8(out.stdout).ok())
                .and_then(|out| out.lines().last().map(|l| l.trim().to_string()))
                .filter(|p| p.starts_with('/') && std::path::Path::new(p).is_file());
            if let Some(path) = found {
                return path;
            }
            for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
                if std::path::Path::new(candidate).is_file() {
                    return candidate.into();
                }
            }
        }
        "node".into()
    })
    .clone()
}

/// Which agent clients look installed (their home folder exists) and which already
/// mention the adapter in a user-level config file.
fn clients(app: &AppHandle) -> Value {
    let Ok(home) = app.path().home_dir() else { return json!([]) };
    let pi_dir = std::env::var_os("PI_CODING_AGENT_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| home.join(".pi/agent"));
    let list: [(&str, Vec<std::path::PathBuf>, Vec<std::path::PathBuf>); 6] = [
        ("claude", vec![home.join(".claude"), home.join(".claude.json")], vec![home.join(".claude.json")]),
        ("codex", vec![home.join(".codex")], vec![home.join(".codex/config.toml")]),
        (
            "opencode",
            vec![home.join(".config/opencode"), home.join(".opencode")],
            vec![home.join(".config/opencode/opencode.json"), home.join(".config/opencode/opencode.jsonc")],
        ),
        (
            "antigravity",
            vec![home.join(".gemini/antigravity"), home.join(".gemini/config")],
            vec![home.join(".gemini/config/mcp_config.json"), home.join(".gemini/antigravity/mcp_config.json")],
        ),
        ("workbuddy", vec![home.join(".workbuddy")], vec![home.join(".workbuddy/mcp.json")]),
        ("pi", vec![pi_dir.clone()], vec![pi_dir.join("mcp.json")]),
    ];
    json!(list
        .iter()
        .map(|(id, homes, configs)| {
            let configured = configs.iter().any(|file| {
                std::fs::read_to_string(file).is_ok_and(|text| text.contains("pinnote-mcp"))
            });
            json!({"id": id, "installed": configured || homes.iter().any(|p| p.exists()), "configured": configured})
        })
        .collect::<Vec<_>>())
}

#[tauri::command]
pub fn integration_configure(
    app: AppHandle,
    enabled: bool,
    write: bool,
    scope: String,
    note_ids: Option<Vec<String>>,
    tags: Option<Vec<String>>,
) -> Result<(), String> {
    if !matches!(scope.as_str(), "active" | "all" | "selected") {
        return Err("Invalid scope".into());
    }
    let state = app.state::<Integration>();
    let mut live = state.0.lock().map_err(|_| "Cannot lock integration")?;
    atomic_write(
        data_file(&app, "integration.json")?,
        json!({"enabled":enabled,"write":enabled && write,"scope":scope,"noteIds":note_ids.unwrap_or_default(),"tags":tags.unwrap_or_default()}).to_string(),
    )?;
    live["pending"] = Value::Null;
    Ok(())
}

#[tauri::command]
pub fn integration_review(app: AppHandle, review_id: String, accept: bool) -> Result<(), String> {
    let state = app.state::<Integration>();
    let mut live = state.0.lock().map_err(|_| "Cannot lock integration")?;
    if live["pending"]["reviewId"] != review_id { return Err("覆盖请求已失效".into()); }
    if accept {
        let mutation = &live["pending"];
        let settings = config(&app)?;
        let lock = app.state::<NotesFileLock>();
        let guard = lock.0.lock().map_err(|_| "Cannot lock notes")?;
        let file = notes::load(&app)?;
        let note = &file["notes"][mutation["id"].as_str().ok_or("Missing id")?];
        if settings["enabled"] != true || settings["write"] != true || note.is_null() || !in_scope(&settings,note) { return Err("NOT_FOUND_OR_OUT_OF_SCOPE".into()); }
        drop(guard);
        notes::operation(&app, mutation.clone())?;
    }
    live["pending"] = Value::Null;
    Ok(())
}

pub fn start(app: AppHandle) -> Result<(), String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let token = uuid::Uuid::new_v4().to_string();
    let path = data_file(&app, "mcp-connection.json")?;
    atomic_write(
        path.clone(),
        json!({"port":listener.local_addr().map_err(|e|e.to_string())?.port(),"token":token})
            .to_string(),
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    app.manage(Integration(Mutex::new(
        json!({"listening":true,"lastConnectedAt":null}),
    )));
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
            let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(5)));
            let result = (|| {
                use std::io::Read;
                let mut line = String::new();
                BufReader::new((&stream).take(2_000_001))
                    .read_line(&mut line)
                    .map_err(|e| e.to_string())?;
                if line.len() > 2_000_000 {
                    return Err("Request too large".into());
                }
                let request: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
                if request["token"] != token {
                    return Err("UNAUTHORIZED".into());
                }
                let state = app.state::<Integration>();
                let mut live = state.0.lock().map_err(|_| "Cannot lock integration")?;
                live["lastConnectedAt"] = json!(notes::now());
                live["lastClient"] = json!(request["client"].as_str().unwrap_or("").trim().chars().filter(|c| !c.is_control()).take(80).collect::<String>());
                tool(&app, &request, &config(&app)?, &mut live)
            })();
            let reply = match result {
                Ok(value) => json!({"result":value}),
                Err(error) => json!({"error":error}),
            };
            let _ = writeln!(stream, "{reply}");
        }
    });
    Ok(())
}
