//! 单实例的第二实例处理。
//!
//! Windows：命名 mutex 判定重复启动，窗口标记定位主窗口，WM_COPYDATA 转发
//! deep-link 参数，全部在第二实例进程内完成（`run()` 开头，随后退出）。
//!
//! Linux/macOS：服务端由 tauri-plugin-single-instance 在首实例进程内提供
//! （D-Bus 名 / Unix socket），但 `Store::open` 的 redb 文件锁先于插件
//! setup 触发第二实例退出，插件自带的检测不可达——这里实现其客户端协议，
//! 在 `StoreOpenError::AlreadyOpen` 分支把 argv/cwd 转发给首实例（窗口
//! 恢复与 deep-link 入队由首实例侧回调执行）。

#[cfg(not(windows))]
pub(crate) use relay::forward_to_running_instance;
#[cfg(windows)]
pub(crate) use windows_impl::{
    ensure_single_instance, handle_second_instance, install_deeplink_subclass,
};

#[cfg(windows)]
mod windows_impl {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    use tauri::Manager;

    use crate::app::{is_supported_deeplink, queue_deep_link, MAIN_WINDOW_LABEL};

    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HWND, LPARAM, LRESULT, WPARAM,
        },
        System::Threading::CreateMutexW,
        UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        UI::WindowsAndMessaging::{
            EnumWindows, FlashWindowEx, GetPropW, IsIconic, IsWindow, IsWindowVisible, RemovePropW,
            SendMessageTimeoutW, SetForegroundWindow, SetPropW, ShowWindowAsync, FLASHWINFO, FLASHW_ALL,
            FLASHW_TIMERNOFG, SMTO_ABORTIFHUNG, SW_RESTORE, SW_SHOW, WM_COPYDATA, WM_NCDESTROY,
        },
    };

    const MUTEX_NAME: &str = "Global\\com.liushicong.xterm.single_instance";
    const WINDOW_PROP_NAME: &str = "com.liushicong.xterm.single_instance.main_hwnd";
    const WINDOW_PROP_VALUE: usize = 1;
    /// 首实例从创建 mutex 到装好窗口标记的窗口期要覆盖冷启动（WebView2
    /// 初始化等可达数秒）；第二实例在此期间不可见地等待是预期行为。
    const WINDOW_LOOKUP_ATTEMPTS: usize = 100;
    const WINDOW_LOOKUP_RETRY_DELAY: Duration = Duration::from_millis(100);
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
            // 不请求初始所有权（无人等待该 mutex，存在性即语义）。GetLastError
            // 必须紧随 CreateMutexW 取值，中间任何 Win32 调用都会覆盖它。
            let hmutex: HANDLE = CreateMutexW(ptr::null(), 0, name.as_ptr());
            let last_error = GetLastError();

            if hmutex.is_null() {
                log::error!(
                    target: "app.single_instance",
                    "CreateMutexW returned NULL (error={last_error}). \
                     Single-instance guard is inactive."
                );
                return false;
            }

            if last_error == ERROR_ALREADY_EXISTS {
                CloseHandle(hmutex);
                handle_second_instance();
                return true;
            }

            // 首实例：HANDLE 无析构，保持不关闭即持有 mutex，进程退出时由
            // 系统回收句柄并销毁 mutex。
            false
        }
    }

    /// Locate the existing window, restore and focus it, then forward any
    /// deep-link URLs extracted from our command line. Also used as the
    /// fallback when the store file lock detects a live instance whose
    /// mutex could not be created in this process.
    pub fn handle_second_instance() {
        let Some(hwnd) = find_existing_main_window() else {
            log::warn!(
                target: "app.single_instance",
                "single-instance mutex existed but no marked main window was found"
            );
            return;
        };

        // 主实例启动门控期间窗口刻意保持隐藏（`"visible": false`），此时
        // ShowWindow 会提前暴露未就绪界面，窗口应留给启动门控正常 reveal。
        // 门控标志是主实例进程内状态，本进程（第二实例）读不到，直接以目标
        // 窗口可见性判断；最小化不清除 WS_VISIBLE，不影响恢复。URL 转发不
        // 受门控影响（入 pending 队列，前端就绪后 drain）。
        if unsafe { IsWindowVisible(hwnd) } != 0 {
            restore_window(hwnd);
        } else {
            log::info!(
                target: "app.single_instance",
                "existing instance is still starting; leaving reveal to the startup gate"
            );
        }

        forward_urls(hwnd);
    }

    /// 还原并置前主窗口。SW_RESTORE 会把最大化窗口打回普通尺寸，仅对最小化
    /// （iconic）窗口使用；其余可见窗口 SW_SHOW 即激活且保留最大化状态。
    fn restore_window(hwnd: HWND) {
        log::info!(
            target: "app.single_instance",
            "found existing XTerm window (hwnd={hwnd:?}), focusing"
        );

        unsafe {
            let command = if IsIconic(hwnd) != 0 {
                SW_RESTORE
            } else {
                SW_SHOW
            };
            // 跨进程同步 ShowWindow 会等待主窗口线程处理消息。
            ShowWindowAsync(hwnd, command);

            // 前台锁（foreground lock）会静默拒绝置前请求；失败时闪烁任务栏
            // 按钮提示用户，而不是无声吞掉这次启动。
            if SetForegroundWindow(hwnd) == 0 {
                log::warn!(
                    target: "app.single_instance",
                    "SetForegroundWindow rejected; flashing taskbar button instead"
                );
                let info = FLASHWINFO {
                    cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                    hwnd,
                    dwFlags: FLASHW_ALL | FLASHW_TIMERNOFG,
                    uCount: 0,
                    dwTimeout: 0,
                };
                FlashWindowEx(&info);
            }
        }
    }

    fn find_existing_main_window() -> Option<HWND> {
        let prop_name = wide_nullterm(WINDOW_PROP_NAME);

        for attempt in 0..WINDOW_LOOKUP_ATTEMPTS {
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

            if attempt + 1 < WINDOW_LOOKUP_ATTEMPTS {
                thread::sleep(WINDOW_LOOKUP_RETRY_DELAY);
            }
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
        // args_os + lossy：std::env::args() 遇到非 UTF-8 参数（如资源管理器
        // 传入的怪异路径）会 panic，第二实例会在转发前直接崩溃。
        for arg in std::env::args_os().skip(1) {
            let arg = arg.to_string_lossy();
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

    fn spawn_deeplink_forwarder<R: tauri::Runtime>(
        app_handle: tauri::AppHandle<R>,
        rx: mpsc::Receiver<String>,
    ) {
        std::thread::spawn(move || {
            for url in rx {
                log::info!(target: "app.deep_link", "deep-link: received forwarded URL: {url}");
                queue_deep_link(&app_handle, url);
            }
            log::debug!(target: "app.deep_link", "deep-link forwarder thread exiting");
        });
    }

    // ── First-instance subclass (WM_COPYDATA receiver) ───────────────────

    /// Install a `WM_COPYDATA` handler on the main window via
    /// [`SetWindowSubclass`], and mark the window so second instances can
    /// find it. Forwarded URLs are pushed onto the deep-link pending queue.
    pub fn install_deeplink_subclass<R: tauri::Runtime>(app_handle: tauri::AppHandle<R>) {
        let Some(window) = app_handle.get_webview_window(MAIN_WINDOW_LABEL) else {
            log::error!(target: "app.deep_link", "deep-link subclass: main window not found");
            return;
        };
        let hwnd = match window.hwnd() {
            Ok(h) => h.0 as HWND,
            Err(error) => {
                log::error!(target: "app.deep_link", "deep-link subclass: failed to get HWND: {error}");
                return;
            }
        };

        let (tx, rx) = mpsc::channel::<String>();
        let state_ptr = Box::into_raw(Box::new(SubclassState {
            tx,
            prop_name: wide_nullterm(WINDOW_PROP_NAME),
        }));

        // 先装 WM_COPYDATA 接收端再打可发现标记：第二实例按标记找到窗口时
        // 接收必须已就绪，否则转发会被静默丢弃。
        if unsafe {
            SetWindowSubclass(
                hwnd,
                Some(subclass_proc),
                DEEPLINK_SUBCLASS_ID,
                state_ptr as usize,
            )
        } == 0
        {
            log::error!(target: "app.deep_link", "deep-link subclass: SetWindowSubclass failed");
            unsafe { drop(Box::from_raw(state_ptr)) };
            return;
        }

        let prop_name = unsafe { &(*state_ptr).prop_name };
        if unsafe { SetPropW(hwnd, prop_name.as_ptr(), WINDOW_PROP_VALUE as HANDLE) } == 0 {
            log::error!(target: "app.single_instance", "single-instance marker: SetPropW failed");
            unsafe {
                RemoveWindowSubclass(hwnd, Some(subclass_proc), DEEPLINK_SUBCLASS_ID);
                drop(Box::from_raw(state_ptr));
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
            // WM_NCDESTROY — window is being destroyed. Recover and drop the
            // sender (which signals the background thread to exit), remove
            // our window marker, then remove the subclass.
            unsafe {
                let state = Box::from_raw(dw_ref_data as *mut SubclassState);
                RemovePropW(hwnd, state.prop_name.as_ptr());
                let _ = RemoveWindowSubclass(hwnd, Some(subclass_proc), DEEPLINK_SUBCLASS_ID);
            }
        }

        DefSubclassProc(hwnd, msg, _wparam, lparam)
    }
}

#[cfg(not(windows))]
mod relay {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    use std::time::Duration;

    /// 首实例单实例插件服务端的等待预算：AlreadyOpen 已证明主实例存活，但其
    /// 插件 setup（注册 D-Bus 名 / 绑定 socket）可能尚未完成（启动竞态）。
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    const FORWARD_TIMEOUT: Duration = Duration::from_secs(10);
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    const FORWARD_RETRY_DELAY: Duration = Duration::from_millis(100);

    // 阻塞式 D-Bus 和 Unix socket 调用可能一直等不到回应。调用方是即将
    // 退出的第二实例，超时后直接返回，由进程退出回收阻塞线程。
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub fn forward_to_running_instance() {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            forward();
            let _ = tx.send(());
        });
        if let Err(error) = rx.recv_timeout(FORWARD_TIMEOUT) {
            eprintln!("single-instance forwarding failed: {error}");
        }
    }

    /// Store 文件锁证明另一实例存活时调用：按其单实例插件的服务端协议转发
    /// argv/cwd（首实例回调负责恢复窗口并把 deep-link 入队），随后调用方退出。
    #[cfg(target_os = "linux")]
    fn forward() {
        let connection = match zbus::blocking::Connection::session() {
            Ok(connection) => connection,
            Err(error) => {
                log::warn!(
                    target: "app.single_instance",
                    "D-Bus session bus unavailable; cannot reach the running instance: {error}"
                );
                return;
            }
        };

        // 与插件的服务端命名保持一致：<identifier>.SingleInstance，路径 '.'→'/'。
        const DBUS_NAME: &str = "com.liushicong.xterm.SingleInstance";
        const DBUS_PATH: &str = "/com/liushicong/xterm/SingleInstance";
        const DBUS_INTERFACE: &str = "org.SingleInstance.DBus";

        let body = (argv(), cwd());
        with_retry(|| {
            connection
                .call_method(
                    Some(DBUS_NAME),
                    DBUS_PATH,
                    Some(DBUS_INTERFACE),
                    "ExecuteCallback",
                    &body,
                )
                .map(|_| ())
                .map_err(|error| {
                    // 仅在服务尚未注册时重试，响应丢失时重发会重复打开会话。
                    let retry = matches!(&error, zbus::Error::MethodError(name, ..)
                        if matches!(name.as_str(), "org.freedesktop.DBus.Error.ServiceUnknown"
                            | "org.freedesktop.DBus.Error.NameHasNoOwner"
                            | "org.freedesktop.DBus.Error.UnknownObject"));
                    (retry, error.to_string())
                })
        });
    }

    /// Store 文件锁证明另一实例存活时调用：按插件的 socket 协议转发 argv/cwd。
    #[cfg(target_os = "macos")]
    fn forward() {
        use std::io::Write;
        use std::os::unix::net::UnixStream;

        // 与插件的服务端命名一致：/tmp/<identifier 的 '.'/'-' 换成 '_'>_si.sock；
        // 负载为 cwd + "\0\0" + argv.join("\0")，服务端读到 EOF 后解析。
        const SOCKET_PATH: &str = "/tmp/com_liushicong_xterm_si.sock";

        let payload = format!("{}\0\0{}", cwd(), argv().join("\0"));
        with_retry(|| {
            UnixStream::connect(SOCKET_PATH)
                .map_err(|error| {
                    use std::io::ErrorKind::{ConnectionRefused, NotFound};
                    (matches!(error.kind(), ConnectionRefused | NotFound), error.to_string())
                })?
                .write_all(payload.as_bytes())
                .map_err(|error| (false, error.to_string()))
        });
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub fn forward_to_running_instance() {
        log::warn!(
            target: "app.single_instance",
            "single-instance forwarding is not implemented on this platform"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn with_retry(mut attempt: impl FnMut() -> Result<(), (bool, String)>) {
        let deadline = std::time::Instant::now() + FORWARD_TIMEOUT;
        loop {
            match attempt() {
                Ok(()) => return,
                Err((true, _)) if std::time::Instant::now() + FORWARD_RETRY_DELAY < deadline => {
                    std::thread::sleep(FORWARD_RETRY_DELAY);
                }
                Err((_, error)) => {
                    // 第二实例尚未安装日志插件。
                    eprintln!("single-instance forwarding failed: {error}");
                    return;
                }
            }
        }
    }

    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    #[test]
    fn retry_only_while_receiver_is_starting() {
        let mut calls = 0;
        with_retry(|| {
            calls += 1;
            match calls {
                1 => Err((true, "starting".into())),
                2 => Err((false, "reply lost".into())),
                _ => panic!("duplicate delivery"),
            }
        });
        assert_eq!(calls, 2);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn argv() -> Vec<String> {
        std::env::args_os()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn cwd() -> String {
        std::env::current_dir()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    }
}
