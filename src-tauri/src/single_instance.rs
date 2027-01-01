//! 单实例的第二实例处理。
//!
//! Windows：命名 mutex 判定重复启动，窗口标记定位主窗口，WM_COPYDATA 转发
//! deep-link 参数，全部在第二实例进程内完成（`run()` 开头，随后退出）。
//!
//! Linux/macOS：由首个注册的 `tauri-plugin-single-instance` 插件在插件 setup 阶段完成
//! 检测、参数转发并终止第二实例。`Store::open`（redb 独占文件锁）放在插件之后的 `.setup()` 中，
//! 确保单实例判定先于数据库锁触发，第二实例不会争抢数据库锁或暴露未就绪界面。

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
            SendMessageTimeoutW, SetForegroundWindow, SetPropW, ShowWindowAsync, FLASHWINFO,
            FLASHW_ALL, FLASHW_TIMERNOFG, SMTO_ABORTIFHUNG, SW_RESTORE, SW_SHOW, WM_COPYDATA,
            WM_NCDESTROY,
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
    /// WM_COPYDATA 负载标识（"DeepLink"），用于区分无关来源的消息。
    const DEEPLINK_COPYDATA_MAGIC: usize = 0x4465_6570_4C69_6E6B;

    /// 与 Win32 布局一致的 COPYDATASTRUCT，避免不同 crate 绑定差异。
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

    fn wide_nullterm(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    /// 解码 NUL 结尾的 UTF-16LE；非法 UTF-16 返回 None。
    fn decode_utf16le_nullterm(bytes: &[u8]) -> Option<String> {
        let (pairs, _) = bytes.as_chunks::<2>();
        let words: Vec<u16> = pairs
            .iter()
            .map(|&pair| u16::from_le_bytes(pair))
            .take_while(|&w| w != 0)
            .collect();
        String::from_utf16(&words).ok()
    }

    /// 检测是否已有实例运行；重复实例在此转发 deep-link 并聚焦已有窗口，返回 true 后调用方退出。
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

    /// 恢复并聚焦已有主窗口、转发命令行中的 deep-link；兼作 Store 文件锁命中但本进程 mutex 未创建的兜底。
    pub fn handle_second_instance() {
        let Some(hwnd) = find_existing_main_window() else {
            log::warn!(
                target: "app.single_instance",
                "single-instance mutex existed but no marked main window was found"
            );
            return;
        };

        // 主实例门控期间窗口刻意隐藏（visible:false），提前 show 会暴露未就绪界面；
        // 以目标窗口可见性判断即可（最小化不清除 WS_VISIBLE）。URL 入队不受门控影响。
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
            if is_supported_deeplink(&arg) {
                send_url(hwnd, &arg);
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
                "deep-link forward: WM_COPYDATA accepted"
            );
        } else {
            log::warn!(
                target: "app.deep_link",
                "deep-link forward: WM_COPYDATA not processed"
            );
        }
    }

    fn spawn_deeplink_forwarder<R: tauri::Runtime>(
        app_handle: tauri::AppHandle<R>,
        rx: mpsc::Receiver<String>,
    ) {
        std::thread::spawn(move || {
            for url in rx {
                log::info!(target: "app.deep_link", "deep-link: received forwarded URL");
                queue_deep_link(&app_handle, url);
            }
            log::debug!(target: "app.deep_link", "deep-link forwarder thread exiting");
        });
    }

    /// 经 SetWindowSubclass 安装 WM_COPYDATA 接收端并写入窗口发现标记，收到的 URL 进入 pending 队列。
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

    /// 在主窗口 UI 线程执行的子类窗口过程。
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

            if cds.dw_data == DEEPLINK_COPYDATA_MAGIC && cds.cb_data > 0 && !cds.lp_data.is_null() {
                let bytes =
                    unsafe { std::slice::from_raw_parts(cds.lp_data, cds.cb_data as usize) };
                if let Some(url) = decode_utf16le_nullterm(bytes) {
                    if is_supported_deeplink(&url) {
                        let _ = state.tx.send(url);
                        return 1; // 非零表示已处理
                    }
                }
            }
        } else if msg == WM_NCDESTROY {
            // 窗口销毁时回收状态（drop sender 使转发线程退出）并移除标记与子类。
            unsafe {
                let state = Box::from_raw(dw_ref_data as *mut SubclassState);
                RemovePropW(hwnd, state.prop_name.as_ptr());
                let _ = RemoveWindowSubclass(hwnd, Some(subclass_proc), DEEPLINK_SUBCLASS_ID);
            }
        }

        DefSubclassProc(hwnd, msg, _wparam, lparam)
    }
}
