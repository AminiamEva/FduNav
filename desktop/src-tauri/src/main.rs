#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod native;

use bridge::Bridge;
use serde_json::{json, Value};
use tauri::{Manager, RunEvent, State, WebviewWindow};

fn check_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" && window.url().as_ref().is_ok_and(native::local) {
        Ok(())
    } else {
        Err("桌面服务仅对本地界面开放。".to_owned())
    }
}

#[tauri::command]
async fn service_call(
    window: WebviewWindow,
    bridge: State<'_, Bridge>,
    channel: String,
    args: Vec<Value>,
) -> Result<Value, String> {
    check_main(&window)?;
    bridge.call(channel, args).await
}

#[tauri::command]
async fn drag_main_window(window: WebviewWindow) -> Result<(), String> {
    check_main(&window)?;
    window.start_dragging().map_err(|error| error.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            bridge::event(app, json!({"event": "activate"}));
        }))
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| bridge::start(app.handle()))
        .invoke_handler(tauri::generate_handler![service_call, drag_main_window])
        .build(tauri::generate_context!())
        .expect("failed to initialize FduNav")
        .run(|app, event| match event {
            RunEvent::Exit => {
                if let Some(bridge) = app.try_state::<Bridge>() {
                    bridge.stop();
                }
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => bridge::event(app, json!({"event": "activate"})),
            _ => {}
        });
}
