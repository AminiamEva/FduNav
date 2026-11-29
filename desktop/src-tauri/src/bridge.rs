use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_autostart::ManagerExt;
use tokio::sync::oneshot;

type Pending = std::collections::HashMap<u64, oneshot::Sender<Result<Value, String>>>;

pub struct Bridge {
    child: Mutex<Child>,
    input: Mutex<ChildStdin>,
    pending: Mutex<Pending>,
    next: AtomicU64,
}

pub fn start(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let current = std::env::current_exe()?;
    let filename = if cfg!(windows) {
        "fdunav-services.exe"
    } else {
        "fdunav-services"
    };
    let resources = app.path().resource_dir()?.join("runtime");
    let target = env!("FDUNAV_BUILD_TARGET");
    let development = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let packaged = current.with_file_name(filename);
    let (binary, resources) = if packaged.is_file() {
        (packaged, resources)
    } else {
        let suffix = if cfg!(windows) { ".exe" } else { "" };
        (
            development.join(format!("binaries/fdunav-services-{target}{suffix}")),
            development.join("runtime"),
        )
    };
    let mut command = Command::new(binary);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .env_remove("NODE_OPTIONS")
        .env("FDUNAV_DATA", app.path().app_data_dir()?)
        .env("FDUNAV_RUNTIME", resources)
        .env(
            "FDUNAV_AUTOSTART",
            app.autolaunch().is_enabled().unwrap_or(false).to_string(),
        );
    if std::env::args().any(|arg| arg == "--safe-mode") {
        command.arg("--safe-mode");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command.spawn()?;
    let input = child.stdin.take().ok_or("missing services stdin")?;
    let output = child.stdout.take().ok_or("missing services stdout")?;
    app.manage(Bridge {
        child: Mutex::new(child),
        input: Mutex::new(input),
        pending: Mutex::new(Pending::new()),
        next: AtomicU64::new(0),
    });
    let app = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(output).lines().map_while(Result::ok) {
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(id) = message["reply"].as_u64() {
                if let Some(sender) = app.state::<Bridge>().pending.lock().unwrap().remove(&id) {
                    let result = match message["error"].as_str() {
                        Some(error) => Err(error.to_owned()),
                        None => Ok(message["value"].clone()),
                    };
                    let _ = sender.send(result);
                }
            } else if let (Some(id), Some(method)) =
                (message["id"].as_u64(), message["method"].as_str())
            {
                let app = app.clone();
                let method = method.to_owned();
                tauri::async_runtime::spawn_blocking(move || {
                    let result = super::native::handle(&app, &method, &message["params"]);
                    let response = match result {
                        Ok(value) => json!({"reply": id, "value": value}),
                        Err(error) => json!({"reply": id, "error": error}),
                    };
                    let _ = app.state::<Bridge>().send(response);
                });
            }
        }
        let bridge = app.state::<Bridge>();
        bridge.pending.lock().unwrap().clear();
        let _ = bridge.child.lock().unwrap().wait();
        app.exit(0);
    });
    Ok(())
}

impl Bridge {
    pub fn send(&self, message: Value) -> Result<(), String> {
        writeln!(self.input.lock().unwrap(), "{message}").map_err(|error| error.to_string())
    }

    pub async fn call(&self, channel: String, args: Vec<Value>) -> Result<Value, String> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, sender);
        let result = async {
            self.send(json!({"id": id, "channel": channel, "args": args}))?;
            tokio::time::timeout(Duration::from_secs(900), receiver)
                .await
                .map_err(|_| "桌面服务等待超时。".to_owned())?
                .map_err(|_| "桌面服务已退出。".to_owned())?
        }
        .await;
        self.pending.lock().unwrap().remove(&id);
        result
    }

    pub fn stop(&self) {
        let _ = self.send(json!({"event": "shutdown"}));
        let _ = self.child.lock().unwrap().kill();
    }
}

pub fn event(app: &AppHandle, message: Value) {
    if let Some(bridge) = app.try_state::<Bridge>() {
        let _ = bridge.send(message);
    }
}
