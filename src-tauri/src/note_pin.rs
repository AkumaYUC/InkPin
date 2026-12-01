use objc2_app_kit::{
    NSFloatingWindowLevel, NSNormalWindowLevel, NSWindowCollectionBehavior as Behavior,
    NSWindowStyleMask,
};
use tauri::{Manager, WebviewWindow};
use tauri_nspanel::{tauri_panel, ManagerExt, WebviewWindowExt};

tauri_panel! {
    panel!(InkPinNotePanel {
        config: { can_become_key_window: true, can_become_main_window: false }
    })
    panel!(InkPinPreviewPanel {
        config: { can_become_key_window: false, can_become_main_window: false }
    })
}

fn apply(window: &WebviewWindow, pinned: bool, join: bool) -> Result<(), String> {
    let ptr = window.ns_window().map_err(|e| e.to_string())?;
    let existing = window.get_webview_panel(window.label()).ok();
    if join && existing.is_none() {
        let panel = if window.label() == "preview-shared" {
            window.to_panel::<InkPinPreviewPanel>()
        } else {
            window.to_panel::<InkPinNotePanel>()
        }
        .map_err(|e| e.to_string())?;
        if let Err(error) = panel.add_style_mask(NSWindowStyleMask::NonactivatingPanel) {
            panel.to_window();
            return Err(error.to_string());
        }
        panel.set_hides_on_deactivate(false);
    } else if let Some(panel) = existing.filter(|_| !join) {
        panel
            .set_style_mask(panel.as_panel().styleMask() - NSWindowStyleMask::NonactivatingPanel)
            .map_err(|e| e.to_string())?;
        panel.to_window();
    }

    // Tauri owns the window. Only access its AppKit state on the main thread.
    let ns_window = unsafe { &*ptr.cast::<NSWindow>() };
    let mut behavior = ns_window.collectionBehavior();
    behavior.remove(
        Behavior::FullScreenPrimary | Behavior::FullScreenAuxiliary | Behavior::FullScreenNone,
    );
    if objc2::available!(macos = 13.0) {
        behavior.remove(Behavior::Primary | Behavior::Auxiliary);
        behavior.set(Behavior::CanJoinAllApplications, join);
    }
    if join {
        behavior.remove(Behavior::MoveToActiveSpace);
        behavior.insert(Behavior::CanJoinAllSpaces | Behavior::FullScreenAuxiliary);
    } else {
        // Unlike desktop notes the shared preview normally belongs to just one Space.
        if window.label() == "preview-shared" {
            behavior.remove(Behavior::CanJoinAllSpaces);
        }
        behavior.insert(Behavior::FullScreenNone);
    }
    ns_window.setLevel(if pinned {
        NSFloatingWindowLevel
    } else {
        NSNormalWindowLevel
    });
    ns_window.setCollectionBehavior(behavior);
    Ok(())
}

/// Change the window without ordering it or asking AppKit for keyboard focus.
#[tauri::command]
pub async fn set_note_pin(
    window: WebviewWindow,
    pinned: bool,
    full_screen: bool,
    preview: Option<bool>,
) -> Result<(), String> {
    let target = if preview == Some(true) {
        window
            .get_webview_window("preview-shared")
            .ok_or("Preview window is closed")?
    } else {
        window.clone()
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(apply(&target, pinned, pinned && full_screen));
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}

pub fn release(window: &tauri::Window) {
    if let Ok(panel) = window.get_webview_panel(window.label()) {
        panel.to_window();
    }
}
