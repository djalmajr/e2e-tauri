#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{collections::BTreeMap, fs, io::ErrorKind, path::PathBuf, sync::Mutex};

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, State};

/// Notes of every workspace, as stored in `notes.json`.
type Notes = BTreeMap<String, Vec<String>>;

/// Name of the open workspace.
#[derive(Default)]
struct Workspace(Mutex<Option<String>>);

fn notes_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = match std::env::var_os("NOTES_DATA_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => app.path().app_data_dir().map_err(|e| e.to_string())?,
    };
    Ok(dir.join("notes.json"))
}

fn read_notes(app: &AppHandle) -> Result<Notes, String> {
    match fs::read(notes_file(app)?) {
        Ok(json) => serde_json::from_slice(&json).map_err(|e| e.to_string()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Notes::new()),
        Err(e) => Err(e.to_string()),
    }
}

fn write_notes(app: &AppHandle, notes: &Notes) -> Result<(), String> {
    let file = notes_file(app)?;
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_vec_pretty(notes).map_err(|e| e.to_string())?;
    fs::write(file, json).map_err(|e| e.to_string())
}

/// The page follows this event, so it also shows a workspace it did not open.
fn announce(app: &AppHandle, name: Option<&str>, notes: &[String]) -> Result<(), String> {
    app.emit("workspace-changed", json!({ "name": name, "notes": notes }))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_workspace(
    app: AppHandle,
    workspace: State<'_, Workspace>,
    name: String,
) -> Result<(), String> {
    let mut open = workspace.0.lock().unwrap();
    let notes = read_notes(&app)?.remove(&name).unwrap_or_default();
    announce(&app, Some(&name), &notes)?;
    *open = Some(name);
    Ok(())
}

/// Lets a test see the app without a workspace. Not in release builds.
#[cfg(debug_assertions)]
#[tauri::command]
fn close_workspace(app: AppHandle, workspace: State<'_, Workspace>) -> Result<(), String> {
    *workspace.0.lock().unwrap() = None;
    announce(&app, None, &[])
}

#[tauri::command]
fn add_note(
    app: AppHandle,
    workspace: State<'_, Workspace>,
    text: String,
) -> Result<Vec<String>, String> {
    let open = workspace.0.lock().unwrap();
    let name = open.as_ref().ok_or("no workspace is open")?;
    let text = text.trim();
    if text.is_empty() {
        return Err("a note needs some text".into());
    }
    let mut all = read_notes(&app)?;
    let notes = all.entry(name.clone()).or_default();
    notes.push(text.to_owned());
    let result = notes.clone();
    write_notes(&app, &all)?;
    Ok(result)
}

#[tauri::command]
fn list_notes(app: AppHandle, workspace: State<'_, Workspace>) -> Result<Vec<String>, String> {
    let open = workspace.0.lock().unwrap();
    let name = open.as_ref().ok_or("no workspace is open")?;
    Ok(read_notes(&app)?.remove(name).unwrap_or_default())
}

/// The bridge runs JavaScript for whoever connects to it: debug builds only,
/// and only for this machine. The e2e run gives it a port of its own.
#[cfg(debug_assertions)]
fn mcp_bridge() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    let port = match std::env::var("TAURI_MCP_BRIDGE_PORT") {
        Ok(port) => port
            .parse()
            .expect("TAURI_MCP_BRIDGE_PORT must be a port number"),
        Err(_) => 9223,
    };
    tauri_plugin_mcp_bridge::Builder::new()
        .bind_address("127.0.0.1")
        .base_port(port)
        .build()
}

/// The engine sets this port for the app it opens.
#[cfg(all(debug_assertions, target_os = "macos"))]
fn in_e2e_run() -> bool {
    std::env::var_os("TAURI_MCP_BRIDGE_PORT").is_some()
}

fn main() {
    let builder = tauri::Builder::default()
        .manage(Workspace::default())
        .invoke_handler(tauri::generate_handler![
            open_workspace,
            #[cfg(debug_assertions)]
            close_workspace,
            add_note,
            list_notes,
        ]);
    #[cfg(debug_assertions)]
    let builder = builder.plugin(mcp_bridge());
    // Behind every other window. `alwaysOnBottom` in the configuration has no
    // effect on a window that macOS is just opening.
    #[cfg(all(debug_assertions, target_os = "macos"))]
    let builder = builder.setup(|app| {
        if in_e2e_run() {
            if let Some(window) = app.get_webview_window("main") {
                window.set_always_on_bottom(true)?;
            }
        }
        Ok(())
    });
    #[allow(unused_mut)]
    let mut app = builder
        .build(tauri::generate_context!())
        .expect("error while building the app");
    // macOS activates every app it opens, whatever `focus` says. This keeps a
    // test run from taking the keyboard from whoever is using the computer.
    #[cfg(all(debug_assertions, target_os = "macos"))]
    if in_e2e_run() {
        app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
    }
    app.run(|_, _| {});
}
