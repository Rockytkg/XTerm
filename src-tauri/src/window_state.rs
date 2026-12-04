//! Platform-aware persistence for the main window placement.
//!
//! Windows must use `WINDOWPLACEMENT` instead of restoring a client-area size
//! through Tao. Tao intentionally adds the hidden non-client insets for
//! undecorated windows with shadows; applying that conversion to a size that
//! was already measured from the client area causes the size to grow after
//! every restart. `WINDOWPLACEMENT` keeps the native frame, shadow and corner
//! calculations entirely in the platform window manager.

#[cfg(not(windows))]
use std::sync::atomic::{AtomicBool, Ordering};

/// Set once the frontend startup gate has revealed the main window. Paths
/// that surface the window out of band from within this process (non-Windows
/// single-instance restore, the reveal watchdog) consult it so a second
/// launch during startup cannot expose the window before the frontend is
/// ready. The Windows second instance runs in its own process and cannot
/// read this flag; it keys off the target window's visibility instead, so
/// the flag is compiled for non-Windows targets only.
#[cfg(not(windows))]
pub(crate) static MAIN_WINDOW_REVEALED: AtomicBool = AtomicBool::new(false);

#[cfg(not(windows))]
pub(crate) fn mark_main_window_revealed() {
    MAIN_WINDOW_REVEALED.store(true, Ordering::SeqCst);
}

#[cfg(not(windows))]
pub(crate) fn main_window_revealed() -> bool {
    MAIN_WINDOW_REVEALED.load(Ordering::SeqCst)
}

#[cfg(not(windows))]
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri_plugin_window_state::StateFlags;

    tauri_plugin_window_state::Builder::default()
        .with_state_flags(
            StateFlags::SIZE
                | StateFlags::POSITION
                | StateFlags::MAXIMIZED
                | StateFlags::FULLSCREEN,
        )
        .build()
}

#[cfg(windows)]
mod windows_impl {
    use std::{
        collections::HashMap,
        fs,
        mem::size_of,
        os::windows::ffi::OsStrExt,
        path::Path,
        sync::{Arc, Mutex},
    };

    use serde::{Deserialize, Serialize};
    use tauri::{
        plugin::{Builder, TauriPlugin},
        AppHandle, Manager, RunEvent, Runtime, Window, WindowEvent,
    };
    use windows_sys::Win32::{
        Foundation::{HWND, RECT},
        Graphics::Gdi::{
            GetMonitorInfoW, MonitorFromRect, MONITORINFO, MONITOR_DEFAULTTONEAREST,
            MONITOR_DEFAULTTONULL,
        },
        Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH},
        UI::WindowsAndMessaging::{
            GetWindowPlacement, SetWindowPlacement, SW_HIDE, SW_SHOWMAXIMIZED, WINDOWPLACEMENT,
            WPF_RESTORETOMAXIMIZED,
        },
    };

    const MAIN_WINDOW_LABEL: &str = "main";
    const STATE_FILENAME: &str = ".xterm-window-placement.json";
    const STATE_VERSION: u32 = 1;

    #[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
    struct WindowRect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    impl From<RECT> for WindowRect {
        fn from(rect: RECT) -> Self {
            Self {
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
            }
        }
    }

    impl From<WindowRect> for RECT {
        fn from(rect: WindowRect) -> Self {
            Self {
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
            }
        }
    }

    impl WindowRect {
        fn width(self) -> i32 {
            self.right.saturating_sub(self.left)
        }

        fn height(self) -> i32 {
            self.bottom.saturating_sub(self.top)
        }

        fn is_valid(self) -> bool {
            self.width() > 0 && self.height() > 0
        }
    }

    #[derive(Clone, Copy, Debug, Deserialize, Serialize)]
    struct WindowPlacementState {
        normal_rect: WindowRect,
        maximized: bool,
    }

    #[derive(Debug, Deserialize, Serialize)]
    struct StateFile {
        version: u32,
        windows: HashMap<String, WindowPlacementState>,
    }

    #[derive(Default)]
    struct Cache {
        windows: HashMap<String, WindowPlacementState>,
    }

    pub(super) fn plugin<R: Runtime>() -> TauriPlugin<R> {
        Builder::new("xterm-window-state")
            .setup(|app, _api| {
                let windows = load_state_file(app).unwrap_or_default();
                app.manage(Arc::new(Mutex::new(Cache { windows })));
                Ok(())
            })
            .on_window_ready(|window| {
                if window.label() != MAIN_WINDOW_LABEL {
                    return;
                }

                restore_window(&window);

                let cache = window
                    .app_handle()
                    .state::<Arc<Mutex<Cache>>>()
                    .inner()
                    .clone();
                let window_clone = window.clone();
                window.on_window_event(move |event| {
                    if matches!(event, WindowEvent::CloseRequested { .. }) {
                        update_cached_state(&window_clone, &cache);
                    }
                });
            })
            .on_event(|app, event| {
                if matches!(event, RunEvent::Exit) {
                    save_state_file(app);
                }
            })
            .build()
    }

    fn load_state_file<R: Runtime>(
        app: &AppHandle<R>,
    ) -> Result<HashMap<String, WindowPlacementState>, String> {
        let path = app
            .path()
            .app_config_dir()
            .map_err(|error| error.to_string())?
            .join(STATE_FILENAME);

        match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<StateFile>(&bytes)
                .map(|file| file.windows)
                .map_err(|error| format!("invalid window placement state: {error}")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(error) => Err(format!("failed to read window placement state: {error}")),
        }
    }

    fn save_state_file<R: Runtime>(app: &AppHandle<R>) {
        // 窗口仍存活时（本应用的关机拦截路径）抓取最终状态；窗口已销毁的
        // 退出路径（未来的 window.destroy() 调用方）则沿用 CloseRequested
        // 时更新的缓存——写盘不得以窗口存活为前提，否则那些路径会静默丢
        // 弃整个会话的位置状态。
        if let Some(webview) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            let window = webview.as_ref().window();
            let cache = app.state::<Arc<Mutex<Cache>>>();
            update_cached_state(&window, cache.inner());
        }

        let path = match app.path().app_config_dir() {
            Ok(dir) => dir.join(STATE_FILENAME),
            Err(error) => {
                log::warn!(target: "app.window_state", "failed to resolve state directory: {error}");
                return;
            }
        };

        let cache = app.state::<Arc<Mutex<Cache>>>().inner().clone();
        let state = {
            let cache = cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            StateFile {
                version: STATE_VERSION,
                windows: cache.windows.clone(),
            }
        };

        if let Err(error) = write_json(&path, &state) {
            log::warn!(target: "app.window_state", "failed to save window placement: {error}");
        }
    }

    fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
        let parent = path
            .parent()
            .ok_or_else(|| "window state path has no parent".to_string())?;
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        let bytes = serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?;
        let temporary = path.with_extension("json.tmp");
        fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
        replace_file(&temporary, path)
    }

    fn replace_file(source: &Path, destination: &Path) -> Result<(), String> {
        let source = wide_path(source);
        let destination = wide_path(destination);
        let flags = MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH;

        if unsafe { MoveFileExW(source.as_ptr(), destination.as_ptr(), flags) } == 0 {
            Err(std::io::Error::last_os_error().to_string())
        } else {
            Ok(())
        }
    }

    fn wide_path(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn update_cached_state<R: Runtime>(window: &Window<R>, cache: &Arc<Mutex<Cache>>) {
        let Some(state) = read_window_state(window) else {
            return;
        };
        let mut cache = cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.windows.insert(MAIN_WINDOW_LABEL.to_string(), state);
    }

    fn read_window_state<R: Runtime>(window: &Window<R>) -> Option<WindowPlacementState> {
        let hwnd = native_hwnd(window)?;
        let mut placement = WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };

        if unsafe { GetWindowPlacement(hwnd, &mut placement) } == 0 {
            return None;
        }

        let normal_rect = WindowRect::from(placement.rcNormalPosition);
        normal_rect.is_valid().then_some(WindowPlacementState {
            normal_rect,
            maximized: placement.showCmd == SW_SHOWMAXIMIZED as u32
                || placement.flags & WPF_RESTORETOMAXIMIZED != 0,
        })
    }

    fn restore_window<R: Runtime>(window: &Window<R>) {
        let Some(hwnd) = native_hwnd(window) else {
            return;
        };

        let app = window.app_handle();
        let cache = app.state::<Arc<Mutex<Cache>>>();
        let Some(mut state) = ({
            let cache = cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            cache.windows.get(MAIN_WINDOW_LABEL).copied()
        }) else {
            return;
        };

        state.normal_rect = keep_rect_visible(state.normal_rect);
        let placement = WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            // Preserve the maximized state while remaining hidden. When the
            // Tauri window is shown after the frontend gate, Windows restores
            // the placement without exposing an intermediate normal frame.
            flags: if state.maximized {
                WPF_RESTORETOMAXIMIZED
            } else {
                0
            },
            // SetWindowPlacement also applies showCmd. Keep the native window
            // hidden here; reveal_main_window applies the saved show state only
            // after the frontend startup gate has completed.
            showCmd: SW_HIDE as u32,
            rcNormalPosition: state.normal_rect.into(),
            ..Default::default()
        };

        if unsafe { SetWindowPlacement(hwnd, &placement) } == 0 {
            log::warn!(target: "app.window_state", "failed to restore native window placement");
        }
    }

    fn keep_rect_visible(rect: WindowRect) -> WindowRect {
        if !rect.is_valid() {
            return rect;
        }

        let native_rect: RECT = rect.into();
        let monitor = unsafe { MonitorFromRect(&native_rect, MONITOR_DEFAULTTONULL) };
        if !monitor.is_null() {
            return rect;
        }

        let monitor = unsafe { MonitorFromRect(&native_rect, MONITOR_DEFAULTTONEAREST) };
        if monitor.is_null() {
            return rect;
        }

        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
            return rect;
        }

        let width = rect.width();
        let height = rect.height();
        let work_width = info.rcWork.right.saturating_sub(info.rcWork.left);
        let work_height = info.rcWork.bottom.saturating_sub(info.rcWork.top);
        let left = if width >= work_width {
            info.rcWork.left
        } else {
            rect.left
                .clamp(info.rcWork.left, info.rcWork.right.saturating_sub(width))
        };
        let top = if height >= work_height {
            info.rcWork.top
        } else {
            rect.top
                .clamp(info.rcWork.top, info.rcWork.bottom.saturating_sub(height))
        };

        WindowRect {
            left,
            top,
            right: left.saturating_add(width),
            bottom: top.saturating_add(height),
        }
    }

    fn native_hwnd<R: Runtime>(window: &Window<R>) -> Option<HWND> {
        window.hwnd().ok().map(|hwnd| hwnd.0 as HWND)
    }

    pub(super) async fn reveal_main_window<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
        let webview = app
            .get_webview_window(MAIN_WINDOW_LABEL)
            .ok_or_else(|| "main window not found".to_string())?;
        let maximized = app
            .state::<Arc<Mutex<Cache>>>()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .windows
            .get(MAIN_WINDOW_LABEL)
            .is_some_and(|state| state.maximized);

        // Keep Tao's visibility and maximized state in sync. Applying the
        // maximized state while still hidden prevents a visible normal frame;
        // showing through Tauri keeps later titlebar actions reliable.
        if maximized {
            webview.maximize().map_err(|error| error.to_string())?;
        }
        webview.show().map_err(|error| error.to_string())
    }
}

#[cfg(windows)]
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    windows_impl::plugin()
}

#[tauri::command]
pub async fn reveal_main_window<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    let result = {
        #[cfg(windows)]
        {
            windows_impl::reveal_main_window(&app).await
        }

        #[cfg(not(windows))]
        {
            use tauri::Manager;

            let window = app
                .get_webview_window("main")
                .ok_or_else(|| "main window not found".to_string())?;
            window.show().map_err(|error| error.to_string())
        }
    };
    if result.is_ok() {
        #[cfg(not(windows))]
        mark_main_window_revealed();
    }
    result
}
