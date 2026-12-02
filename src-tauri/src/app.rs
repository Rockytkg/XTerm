use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use log::LevelFilter;
use tauri::{Emitter, Manager, WindowEvent};
use tauri_plugin_log::{Target, TargetKind, TimezoneStrategy};

use crate::{
    paths::AppPaths,
    state::AppState,
    storage::{Store, StoreOpenError},
};

const MAIN_WINDOW_LABEL: &str = "main";

static APP_SHUTDOWN_STARTED: AtomicBool = AtomicBool::new(false);

// ── Deep-link pending queue ─────────────────────────────────────────────
// 第二实例（Windows WM_COPYDATA 子类 / 非 Windows 单实例回调）转发的
// deep-link URL 一律先入队，由前端 drain 消费：直接 emit 事件在 listener
// 注册前到达会丢失，队列不会。emit 的 "deep-link://pending" 只是催 drain
// 的通知，负载以队列为准。
static PENDING_DEEP_LINKS: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub(crate) fn is_supported_deeplink(url: &str) -> bool {
    // RFC 3986 §3.1: schemes are case-insensitive.
    ["ssh://", "telnet://"]
        .iter()
        .any(|scheme| url.len() >= scheme.len() && url[..scheme.len()].eq_ignore_ascii_case(scheme))
}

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

// ── Windows single-instance with WM_COPYDATA deep-link forwarding ────────
#[cfg(windows)]
mod single_instance {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    use crate::app::{is_supported_deeplink, MAIN_WINDOW_LABEL};
    use tauri::Manager;

    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HWND, LPARAM, LRESULT, WPARAM,
        },
        System::Threading::CreateMutexW,
        UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        UI::WindowsAndMessaging::{
            EnumWindows, GetPropW, IsWindow, RemovePropW, SendMessageTimeoutW, SetForegroundWindow,
            SetPropW, ShowWindow, SMTO_ABORTIFHUNG, SW_RESTORE, SW_SHOW, WM_COPYDATA, WM_NCDESTROY,
        },
    };

    const MUTEX_NAME: &str = "Global\\com.liushicong.xterm.single_instance";
    const WINDOW_PROP_NAME: &str = "com.liushicong.xterm.single_instance.main_hwnd";
    const WINDOW_PROP_VALUE: usize = 1;
    const WINDOW_LOOKUP_ATTEMPTS: usize = 60;
    const WINDOW_LOOKUP_RETRY_DELAY: Duration = Duration::from_millis(50);
    const DEEPLINK_SUBCLASS_ID: usize = 1;
    /// Magic value placed in `COPYDATASTRUCT.dwData` so the receiver can
    /// distinguish our payloads from unrelated WM_COPYDATA messages.
    const DEEPLINK_COPYDATA_MAGIC: usize = 0x4465_6570_4C69_6E6B; // "DeepLink"

    /// Minimal `COPYDATASTRUCT` — avoids per-crate binding differences.
    /// Layout matches the Win32 definition exactly.
    #[repr(C)]
    struct CopyData {
        dw_data: usize,
        cb_data: u32,
        lp_data: *const u8,
    }

    struct SubclassState {
        tx: mpsc::Sender<String>,
        prop_name: Vec<u16>,
    }

    struct WindowSearch {
        prop_name: *const u16,
        hwnd: HWND,
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    /// Encode `s` as a null-terminated UTF-16 vector.
    fn wide_nullterm(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    /// Decode null-terminated UTF-16LE bytes. Returns `None` when the
    /// content is not valid UTF-16.
    fn decode_utf16le_nullterm(bytes: &[u8]) -> Option<String> {
        let (pairs, _) = bytes.as_chunks::<2>();
        let words: Vec<u16> = pairs
            .iter()
            .map(|&pair| u16::from_le_bytes(pair))
            .take_while(|&w| w != 0)
            .collect();
        String::from_utf16(&words).ok()
    }

    // ── Second-instance guard ────────────────────────────────────────────

    /// Returns `true` if another instance is already running.
    ///
    /// When a duplicate launch carries deep-link URLs they are forwarded
    /// via `WM_COPYDATA`, the existing window is focused, and the caller
    /// should exit.
    pub fn ensure_single_instance() -> bool {
        let name = wide_nullterm(MUTEX_NAME);

        unsafe {
            let hmutex: HANDLE = CreateMutexW(ptr::null(), 1, name.as_ptr());

            if hmutex.is_null() {
                log::error!(
                    target: "app.single_instance",
                    "CreateMutexW returned NULL (error={}). \
                     Single-instance guard is inactive.",
                    GetLastError()
                );
                return false;
            }

            if GetLastError() == ERROR_ALREADY_EXISTS {
                CloseHandle(hmutex);
                handle_second_instance();
                return true;
            }

            // First instance — leak handle to keep mutex alive.
            let _ = Box::leak(Box::new(hmutex));
            false
        }
    }

    /// Locate the existing window, focus it, then forward any deep-link
    /// URLs extracted from our command line.
    fn handle_second_instance() {
        let Some(hwnd) = find_existing_main_window() else {
            log::warn!(
                target: "app.single_instance",
                "single-instance mutex existed but no marked main window was found"
            );
            return;
        };

        // 主实例仍在启动门控中时窗口刻意保持隐藏，ShowWindow 会提前暴露
        // 未就绪界面；启动完成后窗口经正常 reveal 显示。URL 转发不受
        // 影响（入 pending 队列，前端就绪后 drain）。
        if crate::window_state::main_window_revealed() {
            unsafe {
                // Focus first for immediate visual feedback. The WM_COPYDATA
                // hand-off is synchronous so the user would otherwise see a delay.
                log::info!(
                    target: "app.single_instance",
                    "found existing XTerm window (hwnd={hwnd:?}), focusing"
                );
                ShowWindow(hwnd, SW_SHOW);
                ShowWindow(hwnd, SW_RESTORE);
                SetForegroundWindow(hwnd);
            }
        } else {
            log::info!(
                target: "app.single_instance",
                "existing instance is still starting; leaving reveal to the startup gate"
            );
        }

        forward_urls(hwnd);
    }

    fn find_existing_main_window() -> Option<HWND> {
        let prop_name = wide_nullterm(WINDOW_PROP_NAME);

        for _ in 0..WINDOW_LOOKUP_ATTEMPTS {
            let mut search = WindowSearch {
                prop_name: prop_name.as_ptr(),
                hwnd: ptr::null_mut(),
            };

            unsafe {
                EnumWindows(
                    Some(enum_windows_for_instance),
                    &mut search as *mut _ as LPARAM,
                );
            }

            if !search.hwnd.is_null() {
                return Some(search.hwnd);
            }

            thread::sleep(WINDOW_LOOKUP_RETRY_DELAY);
        }

        None
    }

    unsafe extern "system" fn enum_windows_for_instance(hwnd: HWND, lparam: LPARAM) -> i32 {
        let search = unsafe { &mut *(lparam as *mut WindowSearch) };
        let prop = unsafe { GetPropW(hwnd, search.prop_name) };

        if prop == WINDOW_PROP_VALUE as HANDLE && unsafe { IsWindow(hwnd) } != 0 {
            search.hwnd = hwnd;
            return 0;
        }

        1
    }

    fn forward_urls(hwnd: HWND) {
        for arg in std::env::args().skip(1) {
            for url in arg
                .split_whitespace()
                .filter(|url| is_supported_deeplink(url))
            {
                send_url(hwnd, url);
            }
        }
    }

    fn send_url(hwnd: HWND, url: &str) {
        let wide = wide_nullterm(url);
        let cds = CopyData {
            dw_data: DEEPLINK_COPYDATA_MAGIC,
            cb_data: (wide.len() * 2) as u32,
            lp_data: wide.as_ptr() as *const u8,
        };

        // SendMessageW 会在主实例 UI 线程无响应时把第二实例一并卡死；
        // 超时 + ABORTIFHUNG 保证第二实例总能走完退出流程。
        let mut result: usize = 0;
        let sent = unsafe {
            SendMessageTimeoutW(
                hwnd,
                WM_COPYDATA,
                0,
                &cds as *const CopyData as isize,
                SMTO_ABORTIFHUNG,
                5000,
                &mut result,
            )
        };

        if sent != 0 && result != 0 {
            log::info!(
                target: "app.deep_link",
                "deep-link forward: WM_COPYDATA accepted ({url})"
            );
        } else {
            log::warn!(
                target: "app.deep_link",
                "deep-link forward: WM_COPYDATA not processed ({url})"
            );
        }
    }

    fn install_window_marker(hwnd: HWND) -> Option<Vec<u16>> {
        let prop_name = wide_nullterm(WINDOW_PROP_NAME);

        if unsafe { SetPropW(hwnd, prop_name.as_ptr(), WINDOW_PROP_VALUE as HANDLE) } == 0 {
            log::error!(target: "app.single_instance", "single-instance marker: SetPropW failed");
            return None;
        }

        Some(prop_name)
    }

    fn remove_window_marker(hwnd: HWND, prop_name: &[u16]) {
        unsafe {
            RemovePropW(hwnd, prop_name.as_ptr());
        }
    }

    fn install_subclass(hwnd: HWND, state_ptr: *mut SubclassState) -> bool {
        let ok = unsafe {
            SetWindowSubclass(
                hwnd,
                Some(subclass_proc),
                DEEPLINK_SUBCLASS_ID,
                state_ptr as usize,
            )
        };

        if ok == 0 {
            log::error!(
                target: "app.deep_link",
                "deep-link subclass: SetWindowSubclass failed"
            );
            return false;
        }

        true
    }

    fn spawn_deeplink_forwarder<R: tauri::Runtime>(
        app_handle: tauri::AppHandle<R>,
        rx: mpsc::Receiver<String>,
    ) {
        std::thread::spawn(move || {
            for url in rx {
                log::info!(target: "app.deep_link", "deep-link: received forwarded URL: {url}");
                crate::app::queue_deep_link(&app_handle, url);
            }
            log::debug!(target: "app.deep_link", "deep-link forwarder thread exiting");
        });
    }

    // ── First-instance subclass (WM_COPYDATA receiver) ───────────────────

    /// Install a `WM_COPYDATA` handler on the main window via
    /// [`SetWindowSubclass`].  Forwarded URLs are relayed to the Tauri
    /// deep-link plugin through the `deep-link://new-url` event.
    pub fn install_deeplink_subclass<R: tauri::Runtime>(app_handle: tauri::AppHandle<R>) {
        let Some(window) = app_handle.get_webview_window(MAIN_WINDOW_LABEL) else {
            log::error!(target: "app.deep_link", "deep-link subclass: main window not found");
            return;
        };

        let Ok(h) = window.hwnd() else {
            log::error!(target: "app.deep_link", "deep-link subclass: failed to get HWND");
            return;
        };
        let hwnd = h.0 as HWND;

        let Some(prop_name) = install_window_marker(hwnd) else {
            return;
        };

        let (tx, rx) = mpsc::channel::<String>();
        let state_ptr = Box::into_raw(Box::new(SubclassState { tx, prop_name }));

        if !install_subclass(hwnd, state_ptr) {
            unsafe {
                let state = Box::from_raw(state_ptr);
                remove_window_marker(hwnd, &state.prop_name);
            }
            return;
        }

        log::info!(target: "app.deep_link", "deep-link subclass installed");
        spawn_deeplink_forwarder(app_handle, rx);
    }

    /// Subclass window procedure — runs on the UI thread.
    unsafe extern "system" fn subclass_proc(
        hwnd: HWND,
        msg: u32,
        _wparam: WPARAM,
        lparam: LPARAM,
        _uid_subclass: usize,
        dw_ref_data: usize,
    ) -> LRESULT {
        if msg == WM_COPYDATA {
            let state = unsafe { &*(dw_ref_data as *const SubclassState) };
            let cds = unsafe { &*(lparam as *const CopyData) };

            // Validate magic so we don't process unrelated WM_COPYDATA.
            if cds.dw_data == DEEPLINK_COPYDATA_MAGIC && cds.cb_data > 0 && !cds.lp_data.is_null() {
                let bytes =
                    unsafe { std::slice::from_raw_parts(cds.lp_data, cds.cb_data as usize) };
                if let Some(url) = decode_utf16le_nullterm(bytes) {
                    if is_supported_deeplink(&url) {
                        let _ = state.tx.send(url);
                        return 1; // processed — non-zero = success
                    }
                }
            }
        } else if msg == WM_NCDESTROY {
            // WM_NCDESTROY — window is being destroyed.  Recover and drop
            // the sender (which signals the background thread to exit),
            // remove our window marker, then remove the subclass.
            unsafe {
                let state = Box::from_raw(dw_ref_data as *mut SubclassState);
                remove_window_marker(hwnd, &state.prop_name);
                let _ = RemoveWindowSubclass(hwnd, Some(subclass_proc), DEEPLINK_SUBCLASS_ID);
            }
        }

        DefSubclassProc(hwnd, msg, _wparam, lparam)
    }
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
    #[cfg(windows)]
    {
        if single_instance::ensure_single_instance() {
            std::process::exit(0);
        }
    }

    // Force the Tauri async runtime to exist before the log plugin installs
    // the global logger. The plugin's Webview target forwards every record by
    // spawning onto this runtime; creating the runtime lazily from inside the
    // logging path emits Trace records (mio's poll registry) that re-enter the
    // runtime OnceLock and deadlock. If that happens, plugin initialization
    // never finishes and the main window is never created or shown.
    tauri::async_runtime::spawn(async {});

    let paths = match AppPaths::initialize() {
        Ok(paths) => paths,
        Err(error) => startup_fatal(
            None,
            &format!("failed to initialize application data directories: {error}"),
        ),
    };
    let log_dir = paths.log_dir().to_path_buf();
    crate::logging::set_panic_log_dir(log_dir.clone());

    let store = match Store::open(paths.data_dir()) {
        Ok(store) => store,
        // The redb file lock is released when a process exits, so this error
        // means another instance is alive and owns the window. The single-
        // instance plugin would only detect it after the store opens, so exit
        // quietly here instead of showing a fatal startup dialog.
        Err(StoreOpenError::AlreadyOpen) => {
            log::info!(
                target: "app.lifecycle",
                "another XTerm instance is already running; exiting"
            );
            std::process::exit(0);
        }
        Err(StoreOpenError::Failed(error)) => startup_fatal(
            Some(&log_dir),
            &format!("failed to initialize application store: {error}"),
        ),
    };

    let log_level = crate::logging::persisted_log_level(&store);
    crate::logging::set_active_level(log_level);
    let log_target = match crate::logging::daily_log_target(log_dir.clone()) {
        Ok(target) => target,
        Err(error) => startup_fatal(
            Some(&log_dir),
            &format!("failed to initialize daily log file target: {error}"),
        ),
    };

    let builder = tauri::Builder::default()
        .manage(AppState::new(store, paths))
        .plugin(
            // The root dispatch stays at Trace so it never blocks records;
            // the effective gate is `log::set_max_level` (set from the
            // persisted level in `.setup` and updated by `log_level_set`)
            // plus the per-crate clamp inside the daily-file dispatch.
            tauri_plugin_log::Builder::new()
                .targets([log_target, Target::new(TargetKind::Webview)])
                .level(LevelFilter::Trace)
                .timezone_strategy(TimezoneStrategy::UseLocal)
                .build(),
        )
        .plugin(crate::window_state::plugin())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());

    #[cfg(not(windows))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        log::info!(
            target: "app.single_instance",
            "second launch detected with {} argument(s)",
            args.len()
        );
        // Linux 上 deep link 经第二实例命令行传入（deep-link 插件的
        // handle_cli_arguments 只覆盖首实例），转发进 pending 队列。
        for url in args.iter().filter(|arg| is_supported_deeplink(arg)) {
            queue_deep_link(app, url.clone());
        }
        restore_main_window(app);
    }));

    let builder = builder
        .plugin(tauri_plugin_deep_link::init())
        .invoke_handler(crate::command_registry::app_invoke_handler!());

    if let Err(error) = configure_builder(builder).run(tauri::generate_context!()) {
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
    }
}

/// Handles a startup failure that prevents the Tauri app from being built.
/// The reason is always appended to `startup-error.log` (falling back to a
/// best-effort log directory when the configured one is unavailable), a
/// native error dialog is shown where the platform allows it, and the
/// process exits with a non-zero code.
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

/// Last-resort log directory used when `AppPaths::initialize` itself failed.
/// Mirrors the same base-directory resolution (executable directory when
/// writable, otherwise the OS per-user data directory) so the emergency log
/// does not target the directory that just failed.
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

/// Best-effort native error dialog for the pre-app startup phase, where the
/// Tauri dialog plugin is not available yet. Failure just means the user
/// only sees the stderr/log output.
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

fn configure_builder<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder
        .on_window_event(|window, event| {
            if window.label() != MAIN_WINDOW_LABEL {
                return;
            }

            if let WindowEvent::CloseRequested { api, .. } = event {
                if APP_SHUTDOWN_STARTED.swap(true, Ordering::SeqCst) {
                    api.prevent_close();
                    return;
                }
                api.prevent_close();
                begin_application_shutdown(window.app_handle().clone());
            }
        })
        .setup(|app| {
            // The log plugin attached itself with max level Trace; restore
            // the persisted level as the real call-site gate.
            log::set_max_level(crate::logging::active_level());

            #[cfg(windows)]
            single_instance::install_deeplink_subclass(app.handle().clone());

            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                configure_webview_permissions(&window);
                let _ = window.set_background_color(Some(tauri::window::Color(247, 248, 250, 255)));
            }
            spawn_reveal_watchdog(app.handle().clone());
            log::info!(target: "app.lifecycle", "XTerm application started");
            Ok(())
        })
}

/// 前端在启动门控完成后经 `reveal_main_window` 显示窗口；若前端在到达门控
/// 前崩溃（dist 损坏、模块加载失败、CSP 拦截），窗口会永远隐藏，进程成为
/// 不可见僵尸。看门狗超时后强制走正常 reveal 路径，把致命错误浮层（或至少
/// 一个可用窗口）呈现给用户。时长覆盖前端门控最坏预算（8s 门控 + 字体/样式
/// 探测约 6s）并留有裕量；窗口已可见时看门狗不动作。
const REVEAL_WATCHDOG_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

fn spawn_reveal_watchdog<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(REVEAL_WATCHDOG_TIMEOUT).await;
        // 关机流程进行中不再 reveal：清理最长 15s，看门狗若在清理期间触发，
        // 把正在退出的应用重新显示出来。
        if APP_SHUTDOWN_STARTED.load(Ordering::SeqCst) {
            return;
        }
        let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
            return;
        };
        // 可见性查询失败时按已可见处理：对已可见窗口重复 reveal 可能错误
        // 应用缓存的最大化状态。
        if window.is_visible().unwrap_or(true) {
            return;
        }
        log::warn!(
            target: "app.lifecycle",
            "frontend reveal watchdog fired after {}s; showing window",
            REVEAL_WATCHDOG_TIMEOUT.as_secs()
        );
        if let Err(error) = crate::window_state::reveal_main_window(app).await {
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
        // The close request was deferred while resources shut down. Calling
        // `window.close()` here can re-enter Tao's Windows runner after it has
        // transitioned to Destroyed, which panics with "cannot move state from
        // Destroyed". Exit the application once cleanup is complete instead.
        app.exit(0);
    });
}

async fn shutdown_application_resources<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    // 会话排空与代理/文件服务关停并行推进；drain 句柄在退出前 await，
    // 优雅关闭（含 SSH DISCONNECT 与跳板链断开）不再被 app.exit 截断。
    let sessions_drain = crate::terminal::shutdown_all_sessions(app);
    if let Err(error) =
        tokio::time::timeout(SHUTDOWN_STEP_TIMEOUT, crate::proxy::shutdown_proxy(app)).await
    {
        log::warn!(target: "app.lifecycle", "proxy shutdown timed out during exit: {error}");
    }
    if let Err(error) = tokio::time::timeout(
        SHUTDOWN_STEP_TIMEOUT,
        crate::file_service::shutdown_runtime(app),
    )
    .await
    {
        log::warn!(target: "app.lifecycle", "file service shutdown timed out during exit: {error}");
    }
    if let Err(error) = sessions_drain.await {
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

    // 主实例仍在启动门控中时窗口刻意保持隐藏，提前 show 会把未就绪的界面
    // 暴露给用户；启动完成后窗口会经正常 reveal 路径显示。
    if !crate::window_state::main_window_revealed() {
        log::info!(
            target: "app.single_instance",
            "second launch during startup; leaving window reveal to the startup gate"
        );
        return;
    }

    let mut errors: Vec<String> = Vec::new();

    if let Err(e) = window.show() {
        errors.push(format!("show: {e}"));
    }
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
