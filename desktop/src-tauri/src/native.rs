use crate::bridge;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{sync::mpsc, time::Duration};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{Cookie, NewWindowResponse, PageLoadEvent, WebviewWindowBuilder},
    AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

type Reply = Result<Value, String>;

fn error(err: impl std::fmt::Display) -> String {
    err.to_string()
}

fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .ok_or_else(|| format!("缺少参数 {key}。"))
}

fn label(params: &Value) -> Result<&str, String> {
    let label = string(params, "label")?;
    if label == "main"
        || label
            .strip_prefix("school-")
            .is_some_and(|name| !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_digit()))
    {
        Ok(label)
    } else {
        Err("窗口标识无效。".to_owned())
    }
}

fn school(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url
            .host_str()
            .is_some_and(|host| host == "fudan.edu.cn" || host.ends_with(".fudan.edu.cn"))
}

pub fn local(url: &Url) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
    ) && matches!(url.path(), "/" | "/index.html")
}

fn create(app: &AppHandle, label: &str, params: &Value) -> Result<WebviewWindow, String> {
    let main = label == "main";
    let initial = if main {
        WebviewUrl::App("index.html".into())
    } else {
        WebviewUrl::External(Url::parse("about:blank").map_err(error)?)
    };
    let nav_app = app.clone();
    let nav_label = label.to_owned();
    let mut builder = WebviewWindowBuilder::new(app, label, initial)
        .title(params["title"].as_str().unwrap_or("FduNav"))
        .inner_size(
            params["width"].as_f64().unwrap_or(1000.0),
            params["height"].as_f64().unwrap_or(700.0),
        )
        .min_inner_size(
            params["minWidth"].as_f64().unwrap_or(360.0),
            params["minHeight"].as_f64().unwrap_or(420.0),
        )
        .visible(params["show"].as_bool().unwrap_or(true))
        .decorations(!main)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .on_navigation(move |url| {
            if if main {
                local(url)
            } else {
                school(url) || url.as_str() == "about:blank"
            } {
                return true;
            }
            bridge::event(
                &nav_app,
                json!({"event": "blocked", "label": nav_label, "url": url.as_str()}),
            );
            false
        })
        .on_page_load(|window, payload| {
            if payload.url().as_str() == "about:blank" {
                return;
            }
            let event = match payload.event() {
                PageLoadEvent::Started => "started",
                PageLoadEvent::Finished => "loaded",
            };
            bridge::event(
                window.app_handle(),
                json!({"event": event, "label": window.label(), "url": payload.url().as_str()}),
            );
        });
    if !main {
        builder = builder.incognito(true);
        #[cfg(windows)]
        {
            let partition = app
                .path()
                .app_cache_dir()
                .map_err(error)?
                .join(format!("webview-{}", std::process::id()))
                .join(label);
            builder = builder.data_directory(partition);
        }
        if let Some(parent) = params["parent"]
            .as_str()
            .and_then(|label| app.get_webview_window(label))
        {
            builder = builder.parent(&parent).map_err(error)?;
        }
    }
    let window = builder.build().map_err(error)?;
    let target = window.clone();
    window.on_window_event(move |event| {
        let label = target.label();
        let message = match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                json!({"event": "close", "label": label})
            }
            WindowEvent::Destroyed => json!({"event": "destroyed", "label": label}),
            WindowEvent::Resized(_) | WindowEvent::Focused(_) => json!({
                "event": "window_state", "label": label,
                "maximized": target.is_maximized().unwrap_or(false),
                "minimized": target.is_minimized().unwrap_or(false)
            }),
            _ => return,
        };
        bridge::event(target.app_handle(), message);
    });
    Ok(window)
}

fn tray(app: &AppHandle, params: &Value) -> Reply {
    if app.tray_by_id("fdunav").is_some() {
        return Ok(Value::Null);
    }
    let menu = Menu::new(app).map_err(error)?;
    for (index, item) in params["items"].as_array().into_iter().flatten().enumerate() {
        if item["type"] == "separator" {
            menu.append(&PredefinedMenuItem::separator(app).map_err(error)?)
                .map_err(error)?;
        } else if let Some(label) = item["label"].as_str() {
            let item = MenuItem::with_id(app, format!("fdunav-{index}"), label, true, None::<&str>)
                .map_err(error)?;
            menu.append(&item).map_err(error)?;
        }
    }
    let mut builder = TrayIconBuilder::with_id("fdunav")
        .menu(&menu)
        .tooltip("FduNav")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            if let Some(index) = event
                .id()
                .as_ref()
                .strip_prefix("fdunav-")
                .and_then(|value| value.parse::<u64>().ok())
            {
                bridge::event(app, json!({"event": "tray", "index": index}));
            }
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                bridge::event(tray.app_handle(), json!({"event": "tray_open"}));
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app).map_err(error)?;
    Ok(Value::Null)
}

fn dialog(app: &AppHandle, params: &Value) -> Reply {
    let mut picker = app.dialog().file();
    if let Some(title) = params["title"].as_str() {
        picker = picker.set_title(title);
    }
    if let Some(name) = params["defaultPath"].as_str() {
        picker = picker.set_file_name(name);
    }
    for filter in params["filters"].as_array().into_iter().flatten() {
        let extensions: Vec<_> = filter["extensions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        if let Some(name) = filter["name"].as_str() {
            picker = picker.add_filter(name, &extensions);
        }
    }
    let selected = match string(params, "mode")? {
        "directory" => picker.blocking_pick_folder(),
        "open" => picker.blocking_pick_file(),
        "save" => picker.blocking_save_file(),
        _ => return Err("文件对话框类型无效。".to_owned()),
    };
    Ok(selected
        .and_then(|path| path.into_path().ok())
        .map_or(Value::Null, |path| json!(path)))
}

fn secret_key() -> Reply {
    if !cfg!(any(windows, target_os = "macos")) {
        return Err("此平台未配置系统凭据存储。".to_owned());
    }
    // Initialization may be requested by independent services during startup.
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().map_err(error)?;
    let entry =
        keyring::Entry::new("io.github.aminiameva.fdunav", "database-key").map_err(error)?;
    let key = match entry.get_secret() {
        Ok(key) if key.len() == 32 => key,
        Ok(_) => return Err("系统凭据中的密钥无效。".to_owned()),
        Err(keyring::Error::NoEntry) => {
            let mut key = vec![0u8; 32];
            getrandom::fill(&mut key).map_err(error)?;
            entry.set_secret(&key).map_err(error)?;
            key
        }
        Err(err) => return Err(error(err)),
    };
    Ok(json!(STANDARD.encode(key)))
}

fn cookie_set(window: &WebviewWindow, params: &Value) -> Reply {
    let value = &params["cookie"];
    let url = Url::parse(string(value, "url")?).map_err(error)?;
    if !school(&url) {
        return Err("Cookie 地址无效。".to_owned());
    }
    let mut cookie = Cookie::new(
        string(value, "name")?.to_owned(),
        string(value, "value")?.to_owned(),
    );
    let domain = value["domain"]
        .as_str()
        .or_else(|| url.host_str())
        .ok_or("Cookie 缺少域名。")?;
    cookie.set_domain(domain.to_owned());
    cookie.set_path(value["path"].as_str().unwrap_or("/").to_owned());
    cookie.set_secure(value["secure"].as_bool().unwrap_or(false));
    cookie.set_http_only(value["httpOnly"].as_bool().unwrap_or(false));
    if let Some(timestamp) = value["expirationDate"].as_f64() {
        if let Ok(expiration) = time::OffsetDateTime::from_unix_timestamp(timestamp as i64) {
            cookie.set_expires(expiration);
        }
    }
    match value["sameSite"].as_str() {
        Some("lax") => cookie.set_same_site(cookie::SameSite::Lax),
        Some("strict") => cookie.set_same_site(cookie::SameSite::Strict),
        Some("no_restriction") => cookie.set_same_site(cookie::SameSite::None),
        _ => {}
    }
    window.set_cookie(cookie).map_err(error)?;
    Ok(Value::Null)
}

fn cookies(window: &WebviewWindow, params: &Value) -> Reply {
    let host = params["url"]
        .as_str()
        .map(Url::parse)
        .transpose()
        .map_err(error)?;
    let values = window.cookies().map_err(error)?;
    Ok(json!(values
        .iter()
        .filter(
            |cookie| match (cookie.domain(), host.as_ref().and_then(Url::host_str)) {
                (Some(domain), Some(host)) =>
                    host == domain || host.ends_with(&format!(".{domain}")),
                (_, None) => true,
                _ => false,
            }
        )
        .map(|cookie| json!({
            "name": cookie.name(), "value": cookie.value(), "domain": cookie.domain(),
            "path": cookie.path(), "secure": cookie.secure(), "httpOnly": cookie.http_only(),
            "expirationDate": cookie.expires_datetime().map(|time| time.unix_timestamp()),
            "sameSite": match cookie.same_site() {
                Some(cookie::SameSite::Lax) => "lax",
                Some(cookie::SameSite::Strict) => "strict",
                Some(cookie::SameSite::None) => "no_restriction",
                None => "unspecified",
            }
        }))
        .collect::<Vec<_>>()))
}

pub fn handle(app: &AppHandle, method: &str, params: &Value) -> Reply {
    match method {
        "create" => {
            let label = label(params)?;
            if label != "main" {
                create(app, label, params)?;
            }
            return Ok(Value::Null);
        }
        "show_main" => {
            if let Some(main) = app.get_webview_window("main") {
                main.show().map_err(error)?;
            } else {
                create(app, "main", &json!({}))?;
            }
            return Ok(Value::Null);
        }
        "exit" => {
            app.exit(0);
            return Ok(Value::Null);
        }
        "dialog" => return dialog(app, params),
        "error" => {
            app.dialog()
                .message(string(params, "body")?)
                .title(string(params, "title")?)
                .kind(MessageDialogKind::Error)
                .blocking_show();
            return Ok(Value::Null);
        }
        "notification" => {
            app.notification()
                .builder()
                .title(string(params, "title")?)
                .body(string(params, "body")?)
                .show()
                .map_err(error)?;
            return Ok(Value::Null);
        }
        "open_external" => {
            let url = Url::parse(string(params, "url")?).map_err(error)?;
            if !matches!(url.scheme(), "https" | "http" | "mailto") {
                return Err("外部链接协议不受支持。".to_owned());
            }
            app.opener()
                .open_url(url.as_str(), None::<&str>)
                .map_err(error)?;
            return Ok(Value::Null);
        }
        "tray" => return tray(app, params),
        "tray_remove" => {
            app.remove_tray_by_id("fdunav");
            return Ok(Value::Null);
        }
        "autostart" => {
            let autostart = app.autolaunch();
            if params["enabled"] == true {
                autostart.enable()
            } else {
                autostart.disable()
            }
            .map_err(error)?;
            return Ok(json!(autostart.is_enabled().map_err(error)?));
        }
        "secret_key" => return secret_key(),
        _ => {}
    }

    let label = label(params)?;
    let window = app.get_webview_window(label).ok_or("窗口已关闭。")?;
    match method {
        "emit" if label == "main" => window.emit("service-event", params).map_err(error)?,
        "show" => window.show().map_err(error)?,
        "hide" => window.hide().map_err(error)?,
        "focus" => window.set_focus().map_err(error)?,
        "minimize" => window.minimize().map_err(error)?,
        "unminimize" => window.unminimize().map_err(error)?,
        "maximize" => window.maximize().map_err(error)?,
        "unmaximize" => window.unmaximize().map_err(error)?,
        "destroy" => window.destroy().map_err(error)?,
        "reload" => window.reload().map_err(error)?,
        "clear" if label != "main" => window.clear_all_browsing_data().map_err(error)?,
        "cookies" if label != "main" => return cookies(&window, params),
        "cookie_set" if label != "main" => return cookie_set(&window, params),
        "navigate" if label != "main" => {
            let url = Url::parse(string(params, "url")?).map_err(error)?;
            if !school(&url) {
                return Err("校园链接无效。".to_owned());
            }
            window.navigate(url).map_err(error)?;
        }
        "evaluate" if label != "main" => {
            let script = string(params, "script")?;
            let (sender, receiver) = mpsc::sync_channel(1);
            window
                .eval_with_callback(script, move |result| {
                    let _ = sender.try_send(result);
                })
                .map_err(error)?;
            let result = receiver
                .recv_timeout(Duration::from_secs(10))
                .map_err(error)?;
            return serde_json::from_str(&result).map_err(error);
        }
        _ => return Err("系统操作不可用。".to_owned()),
    }
    Ok(Value::Null)
}
