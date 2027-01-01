use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use log::LevelFilter;
use tauri::{Emitter, Manager, WindowEvent};
use tauri_plugin_log::TimezoneStrategy;

use crate::{
    paths::AppPaths,
    state::AppState,
    storage::{Store, StoreOpenError},
};

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";

static APP_SHUTDOWN_STARTED: AtomicBool = AtomicBool::new(false);

// 第二实例转发的 deep-link 一律先入队供前端 drain：直接 emit 可能在 listener 注册前丢失，
// "deep-link://pending" 仅作触发 drain 的通知，数据以队列为准。
static PENDING_DEEP_LINKS: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub(crate) use crate::deep_link::is_supported_deeplink;

pub(crate) fn queue_deep_link<R: tauri::Runtime>(app: &tauri::AppHandle<R>, url: String) {
    PENDING_DEEP_LINKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .push(url);
    let _ = app.emit("deep-link://pending", ());
}

#[tauri::command]
pub(crate) fn deep_link_pending_drain() -> Vec<String> {
    std::mem::take(
        &mut *PENDING_DEEP_LINKS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
    )
}

#[tauri::command]
pub(crate) fn open_devtools(window: tauri::WebviewWindow) -> Result<(), String> {
    window.open_devtools();
    Ok(())
}

/// webview 默认背景在 resize 重绘间隙与页面绘制前可见；前端在主题/preset
/// 变化时把 --bg-primary 的计算值同步过来，避免暗色主题下闪浅色。
#[tauri::command]
pub(crate) fn window_background_color_set(window: tauri::WebviewWindow, r: u8, g: u8, b: u8) {
    let _ = window.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
}

pub fn run() {
    #[cfg(target_os = "linux")]
    glib::set_prgname(Some(linux_desktop_app_id()));

    #[cfg(windows)]
    if crate::single_instance::ensure_single_instance() {
        std::process::exit(0);
    }

    let paths = match AppPaths::initialize() {
        Ok(paths) => paths,
        Err(error) => startup_fatal(
            None,
            &format!("failed to initialize application data directories: {error}"),
        ),
    };
    let log_dir = paths.log_dir().to_path_buf();
    crate::logging::set_panic_log_dir(log_dir.clone());

    let log_target = match crate::logging::daily_log_target(log_dir.clone()) {
        Ok(target) => target,
        Err(error) => startup_fatal(
            Some(&log_dir),
            &format!("failed to initialize daily log file target: {error}"),
        ),
    };

    let builder = tauri::Builder::default().manage(ImportDrops::default());

    // 单实例插件必须首个注册：其 setup 在窗口创建和 Store::open 之前执行，
    // 第二实例在此直接转发参数并退出，不会争抢 redb 锁或创建隐藏窗口。
    #[cfg(not(windows))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        log::info!(
            target: "app.single_instance",
            "second launch detected with {} argument(s)",
            args.len()
        );
        // 第二实例的 deep-link 由命令行参数转入 pending 队列（未开插件 deep-link feature，避免重复投递）。
        for url in args.into_iter().filter(|arg| is_supported_deeplink(arg)) {
            queue_deep_link(app, url);
        }
        restore_main_window(app);
    }));

    let builder = builder
        .plugin(
            // 根分发保持 Trace 不阻塞记录；实际生效级别由 log::set_max_level 与按 crate 钳制共同控制。
            tauri_plugin_log::Builder::new()
                // 日志查看器按需读文件，无需为每条日志调度 WebView 事件。
                .targets([log_target])
                .level(LevelFilter::Trace)
                .timezone_strategy(TimezoneStrategy::UseLocal)
                .build(),
        )
        .plugin(crate::window_state::plugin())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());

    let builder = builder
        .plugin(tauri_plugin_deep_link::init())
        .invoke_handler(crate::command_registry::app_invoke_handler!());

    let app = configure_builder(builder, paths)
        .build(tauri::generate_context!())
        .unwrap_or_else(|error| {
            crate::logging::append_emergency_line(
                &log_dir,
                crate::logging::STARTUP_ERROR_LOG_FILE,
                &format!("error while running tauri application: {error}"),
            );
            log::error!(
                target: "app.lifecycle",
                "error while running tauri application: {error}"
            );
            std::process::exit(1);
        });
    app.run(|app, event| {
        // 系统退出请求可能绕过主窗口的 CloseRequested。允许清理完成后的
        // app.exit(0) 和显式重启请求通过，避免再次触发退出流程。
        if let tauri::RunEvent::ExitRequested {
            code: None, api, ..
        } = event
        {
            api.prevent_exit();
            begin_application_shutdown(app.clone());
        }
    });
}

/// deb/rpm/AppImage 的桌面文件由 bundler 固定命名为 `<productName>.desktop`
/// （XTerm.desktop）；Arch 包为避免覆盖 X11 `xterm` 将二进制与桌面文件命名为
/// `xterm-workspace`。GDK Wayland 在 map 时用 `g_get_prgname()` 作为 `app_id`，
/// 并在 `gdk_init`/窗口创建时从 prgname 派生 `WM_CLASS`，因此必须在
/// `tauri::Builder::build` 之前设置。不开 `enableGTKAppId`：那会让 GTK 在会话
/// D-Bus 上注册 `identifier` 应用名，干扰现有第二实例转发与单实例插件。
#[cfg(target_os = "linux")]
fn linux_desktop_app_id() -> &'static str {
    linux_desktop_app_id_for_exe(std::env::current_exe().ok().as_deref())
}

#[cfg(target_os = "linux")]
fn linux_desktop_app_id_for_exe(exe_path: Option<&Path>) -> &'static str {
    if exe_path
        .and_then(Path::file_name)
        .is_some_and(|name| name == "xterm-workspace")
    {
        "xterm-workspace"
    } else {
        "XTerm"
    }
}

#[cfg(all(test, target_os = "linux"))]
mod linux_desktop_tests {
    use super::linux_desktop_app_id_for_exe;
    use std::path::Path;

    #[test]
    fn desktop_app_id_matches_package_desktop_file_names() {
        assert_eq!(
            linux_desktop_app_id_for_exe(Some(Path::new("/usr/bin/xterm"))),
            "XTerm"
        );
        assert_eq!(
            linux_desktop_app_id_for_exe(Some(Path::new("/tmp/.mount_XTerm_abc/usr/bin/xterm"))),
            "XTerm"
        );
        assert_eq!(
            linux_desktop_app_id_for_exe(Some(Path::new("/usr/bin/xterm-workspace"))),
            "xterm-workspace"
        );
        assert_eq!(linux_desktop_app_id_for_exe(None), "XTerm");
    }
}

/// 启动失败：写入 startup-error.log（目录解析失败时用兜底目录）并弹原生错误框，非零退出。
fn startup_fatal(log_dir: Option<&Path>, message: &str) -> ! {
    let dir = log_dir
        .map(Path::to_path_buf)
        .or_else(fallback_startup_log_dir);
    if let Some(dir) = &dir {
        crate::logging::append_emergency_line(dir, crate::logging::STARTUP_ERROR_LOG_FILE, message);
    }
    log::error!(target: "app.lifecycle", "fatal startup error: {message}");
    show_startup_error_dialog(message, dir.as_deref());
    std::process::exit(1);
}

/// AppPaths 初始化失败时的兜底日志目录，与实际 base dir 解析规则一致，避免写入刚失败的目录。
fn fallback_startup_log_dir() -> Option<PathBuf> {
    let dir = crate::paths::fallback_base_dir()?.join("data").join("logs");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

#[cfg(windows)]
fn show_startup_error_dialog(message: &str, log_dir: Option<&Path>) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

    let text = match log_dir {
        Some(dir) => format!(
            "XTerm failed to start.\n\n{message}\n\nDetails were written to:\n{}",
            dir.join(crate::logging::STARTUP_ERROR_LOG_FILE)
                .to_string_lossy()
        ),
        None => format!("XTerm failed to start.\n\n{message}"),
    };
    let wide = |value: &str| -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };
    let text = wide(&text);
    let caption = wide("XTerm startup error");
    unsafe {
        MessageBoxW(
            ptr::null_mut(),
            text.as_ptr(),
            caption.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg(not(windows))]
fn show_startup_error_dialog(message: &str, log_dir: Option<&Path>) {
    let text = match log_dir {
        Some(dir) => format!(
            "XTerm failed to start.\n\n{message}\n\nDetails were written to:\n{}",
            dir.join(crate::logging::STARTUP_ERROR_LOG_FILE)
                .to_string_lossy()
        ),
        None => format!("XTerm failed to start.\n\n{message}"),
    };
    eprintln!("{text}");
    show_desktop_error_dialog(&text);
}

/// 应用构建前的原生错误提示；弹框失败时仍保留 stderr 与日志输出。
#[cfg(target_os = "macos")]
fn show_desktop_error_dialog(text: &str) {
    let escaped = text.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!(
        r#"display dialog "{escaped}" with title "XTerm startup error" buttons {{"OK"}} default button "OK" with icon stop"#
    );
    let _ = std::process::Command::new("osascript")
        .args(["-e", &script])
        .status();
}

#[cfg(target_os = "linux")]
fn show_desktop_error_dialog(text: &str) {
    let attempts: [(&str, Vec<&str>); 2] = [
        (
            "zenity",
            vec!["--error", "--title=XTerm startup error", "--text", text],
        ),
        (
            "kdialog",
            vec!["--title", "XTerm startup error", "--error", text],
        ),
    ];
    for (program, args) in attempts {
        let Ok(status) = std::process::Command::new(program).args(&args).status() else {
            continue;
        };
        if status.success() {
            return;
        }
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn show_desktop_error_dialog(_text: &str) {}

fn configure_builder<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    paths: AppPaths,
) -> tauri::Builder<R> {
    builder
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                if window.label() == MAIN_WINDOW_LABEL {
                    if let Ok(mut drops) = window.state::<ImportDrops>().0.lock() {
                        *drops = paths.clone();
                    }
                }
            }
            if window.label() != MAIN_WINDOW_LABEL {
                return;
            }

            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                begin_application_shutdown(window.app_handle().clone());
            }
        })
        .setup(move |app| {
            // Store::open 放在单实例插件之后：第二实例通常已被插件拦截退出；
            // 若单实例通道本身不可用，redb 文件锁仍兜底阻止双开写库。
            let store = match Store::open(paths.data_dir()) {
                Ok(store) => store,
                Err(StoreOpenError::AlreadyOpen) => {
                    log::warn!(
                        target: "app.lifecycle",
                        "application store is already locked by a running instance; exiting"
                    );
                    #[cfg(windows)]
                    crate::single_instance::handle_second_instance();
                    std::process::exit(0);
                }
                Err(StoreOpenError::Failed(error)) => startup_fatal(
                    Some(paths.log_dir()),
                    &format!("failed to initialize application store: {error}"),
                ),
            };

            let log_level = crate::logging::persisted_log_level(&store);
            crate::logging::set_active_level(log_level);
            // 日志插件默认以 Trace 挂载，这里恢复持久化级别作为调用点过滤门控。
            log::set_max_level(crate::logging::active_level());
            app.manage(AppState::new(store, paths));

            #[cfg(windows)]
            crate::single_instance::install_deeplink_subclass(app.handle().clone());

            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                configure_webview_permissions(&window);
                let _ = window.set_background_color(Some(tauri::window::Color(247, 248, 250, 255)));
            }
            spawn_reveal_watchdog(app.handle().clone());
            log::info!(target: "app.lifecycle", "XTerm application started");
            Ok(())
        })
}

/// 前端门控（8s 上限）与显窗 IPC（3s 上限）共 11s 内自行完成显窗。看门狗只覆盖前端代码
/// 未能执行到显窗流程的极端情况（dist 损坏、模块加载失败、CSP 拦截），避免进程持有数据库锁
/// 成为不可见僵尸。15s 留有裕量；窗口是否已显窗以原生可见性为准，已可见时不动作。
const REVEAL_WATCHDOG_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

fn spawn_reveal_watchdog<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(REVEAL_WATCHDOG_TIMEOUT).await;
        // 关机清理期间不再显窗，避免正在退出的应用被重新显示。
        if APP_SHUTDOWN_STARTED.load(Ordering::SeqCst) {
            return;
        }
        let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
            return;
        };
        // 可见性查询失败时按已可见处理，避免重复显窗。
        if window.is_visible().unwrap_or(true) {
            return;
        }
        log::warn!(
            target: "app.lifecycle",
            "frontend reveal watchdog fired after {}s; showing window",
            REVEAL_WATCHDOG_TIMEOUT.as_secs()
        );
        if let Err(error) = crate::window_state::reveal_main_window(app) {
            log::warn!(target: "app.lifecycle", "watchdog reveal failed: {error}");
        }
    });
}

/// 单个关停环节的超时：防火墙规则删除的提权路径会同步等待 UAC/pkexec
/// 用户应答（子进程不退出则 spawn_blocking 不返回），环节独立超时保证
/// 一个卡住的环节不拖住整个退出。
const SHUTDOWN_STEP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);
/// 全部清理的总预算：兜底清理任务自身 panic 或意外互等的极端情况。
const SHUTDOWN_TOTAL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

fn begin_application_shutdown<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    if APP_SHUTDOWN_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let cleanup_app = app.clone();
        let cleanup = tauri::async_runtime::spawn(async move {
            shutdown_application_resources(&cleanup_app).await;
        });
        match tokio::time::timeout(SHUTDOWN_TOTAL_TIMEOUT, cleanup).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                log::warn!(target: "app.lifecycle", "resource shutdown task failed: {error}; exiting anyway");
            }
            Err(_) => {
                log::warn!(target: "app.lifecycle", "resource shutdown exceeded budget; exiting anyway");
            }
        }
        // 清理完成后直接 exit(0) 而非 window.close()：后者在窗口已销毁后重入 Tao Windows runner 会 panic。
        app.exit(0);
    });
}

async fn shutdown_application_resources<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    // 三个清理任务相互独立，某一服务等待提权或 panic 不应阻止其它服务释放资源。
    let proxy_app = app.clone();
    let proxy = tauri::async_runtime::spawn(async move {
        tokio::time::timeout(
            SHUTDOWN_STEP_TIMEOUT,
            crate::proxy::shutdown_proxy(&proxy_app),
        )
        .await
    });
    let file_app = app.clone();
    let files = tauri::async_runtime::spawn(async move {
        tokio::time::timeout(
            SHUTDOWN_STEP_TIMEOUT,
            crate::file_service::shutdown_runtime(&file_app),
        )
        .await
    });
    let sessions = crate::terminal::shutdown_all_sessions(app);
    for (name, task) in [("proxy", proxy), ("file service", files)] {
        match task.await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => log::warn!(target: "app.lifecycle", "{name} shutdown timed out"),
            Err(error) => log::warn!(target: "app.lifecycle", "{name} shutdown failed: {error}"),
        }
    }
    if let Err(error) = sessions.await {
        log::warn!(target: "app.lifecycle", "session drain task failed during exit: {error}");
    }
}

#[cfg(not(windows))]
fn restore_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::UserAttentionType;

    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        log::warn!(target: "app.single_instance", "single-instance: main window not found");
        return;
    };

    // 启动门控期间窗口保持隐藏，提前 show 会暴露未就绪界面；原生可见性即是否已显窗的状态，
    // 与前端显窗、看门狗显窗共用同一事实来源，无需额外原子标记同步。
    if !window.is_visible().unwrap_or(false) {
        log::info!(
            target: "app.single_instance",
            "second launch during startup; leaving window reveal to the startup gate"
        );
        return;
    }

    let mut errors: Vec<String> = Vec::new();

    if let Err(e) = window.unminimize() {
        errors.push(format!("unminimize: {e}"));
    }
    if let Err(e) = window.set_focus() {
        errors.push(format!("focus: {e}"));
        let _ = window.request_user_attention(Some(UserAttentionType::Critical));
    }

    if !errors.is_empty() {
        log::warn!(
            target: "app.single_instance",
            "single-instance window restore: {}",
            errors.join("; ")
        );
    } else {
        log::info!(target: "app.single_instance", "single-instance: main window restored");
    }
}

#[cfg(windows)]
fn configure_webview_permissions<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let _ = window.with_webview(|webview| {
        use webview2_com::{
            Microsoft::Web::WebView2::Win32::{
                ICoreWebView2Settings3, COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS,
                COREWEBVIEW2_PERMISSION_STATE_ALLOW,
            },
            PermissionRequestedEventHandler,
        };
        use windows_core::Interface;

        let Ok(webview) = (unsafe { webview.controller().CoreWebView2() }) else {
            return;
        };

        match unsafe { webview.Settings() } {
            Ok(settings) => match settings.cast::<ICoreWebView2Settings3>() {
                Ok(settings3) => {
                    if let Err(error) =
                        unsafe { settings3.SetAreBrowserAcceleratorKeysEnabled(false) }
                    {
                        log::warn!(
                            target: "app.webview",
                            "failed to disable WebView2 browser accelerator keys: {error}"
                        );
                    }
                }
                Err(error) => {
                    log::warn!(
                        target: "app.webview",
                        "WebView2 browser accelerator key settings are unavailable: {error}"
                    );
                }
            },
            Err(error) => {
                log::warn!(
                    target: "app.webview",
                    "failed to access WebView2 settings: {error}"
                );
            }
        }

        let handler = PermissionRequestedEventHandler::create(Box::new(|_sender, args| {
            if let Some(args) = args {
                let mut permission_kind = Default::default();
                unsafe {
                    args.PermissionKind(&mut permission_kind)?;
                    if permission_kind == COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS {
                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                    }
                }
            }
            Ok(())
        }));

        let mut token = 0;
        if let Err(error) = unsafe { webview.add_PermissionRequested(&handler, &mut token) } {
            log::warn!(
                target: "app.webview",
                "failed to configure WebView2 permission handling: {error}"
            );
        }
    });
}

#[cfg(not(windows))]
fn configure_webview_permissions<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>) {}

// 仅放行最近一次原生拖入的文件路径，且每个路径只消费一次。
#[derive(Default)]
struct ImportDrops(std::sync::Mutex<Vec<std::path::PathBuf>>);

pub(crate) fn take_import_drop(
    app: &tauri::AppHandle,
    path: std::path::PathBuf,
    extension: &str,
) -> Result<std::path::PathBuf, String> {
    let state = app.state::<ImportDrops>();
    let mut paths = state.0.lock().map_err(|_| "drop state unavailable")?;
    let index = paths
        .iter()
        .position(|item| item.as_os_str() == path.as_os_str())
        .ok_or("file was not dropped")?;
    let path = paths.swap_remove(index);
    drop(paths);
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
        || !path.is_file()
    {
        return Err(format!("expected a .{extension} file"));
    }
    Ok(path)
}
