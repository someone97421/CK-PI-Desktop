//! 桌面录音热键、右 Alt 松键通知，以及 Windows 系统保留快捷键。
//!
//! Electron's `globalShortcut` uses `RegisterHotKey` on Windows. The shell
//! reserves Alt+Space for the active window system menu, so that API can
//! reject the launcher's default binding. The low-level hook below is kept
//! deliberately narrow: it only consumes Alt+Space while enabled and emits
//! an ordinary host notification for Electron to handle.
//!
//! The notify channel is stored as a weak sender. A strong clone would keep
//! the stdout writer thread alive after stdin EOF, so `serve()` could never
//! return on Windows (issue #211).

#[cfg(any(windows, target_os = "macos"))]
mod voice_shortcut;
#[cfg(any(windows, target_os = "macos"))]
pub use voice_shortcut::watch_voice_shortcut;

#[cfg(not(any(windows, target_os = "macos")))]
pub fn watch_voice_shortcut(
    _params: serde_json::Value,
    _tx: &tokio::sync::mpsc::UnboundedSender<String>,
) -> bool {
    false
}

#[cfg(any(windows, target_os = "macos"))]
fn notify_release(tx: &tokio::sync::mpsc::UnboundedSender<String>, id: u64, first: bool) {
    let event = serde_json::json!({
        "jsonrpc": "2.0", "method": "keyboard.rightAltReleased",
        "params": { "id": id, "first": first },
    });
    let _ = tx.send(format!("{event}\n"));
}

#[cfg(target_os = "macos")]
pub fn watch_right_alt(id: u64, held: bool, tx: &tokio::sync::mpsc::UnboundedSender<String>) {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceKeyState(state: i32, key: u16) -> bool;
    }
    static ACTIVE: AtomicU64 = AtomicU64::new(0);
    ACTIVE.store(id, Ordering::Release);
    if id == 0 {
        return;
    }
    let tx = tx.downgrade();
    tokio::spawn(async move {
        let mut first = held;
        let mut down = held;
        while ACTIVE.load(Ordering::Acquire) == id {
            // 当前会话的右 Option；仅在录音期间读取这个键，不依赖窗口焦点。
            let pressed = unsafe { CGEventSourceKeyState(0, 0x3d) };
            if down && !pressed {
                let Some(tx) = tx.upgrade() else { break };
                notify_release(&tx, id, first);
                if !first {
                    break;
                }
                first = false;
            }
            down = pressed;
            tokio::time::sleep(Duration::from_millis(8)).await;
        }
    });
}

#[cfg(windows)]
pub use windows::watch_right_alt;

#[cfg(windows)]
mod windows {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;
    use std::thread;

    use serde_json::json;
    use tokio::sync::mpsc;
    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, SetWindowsHookExW, TranslateMessage,
        UnhookWindowsHookEx, KBDLLHOOKSTRUCT, MSG, WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP,
        WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    const VK_SPACE: u32 = 0x20;
    const LLKHF_ALTDOWN: u32 = 0x20;

    static ENABLED: AtomicBool = AtomicBool::new(false);
    static NOTIFY_TX: OnceLock<mpsc::WeakUnboundedSender<String>> = OnceLock::new();
    static STARTED: AtomicBool = AtomicBool::new(false);
    static SPACE_DOWN: AtomicBool = AtomicBool::new(false);
    struct RightAlt {
        down: bool,
        watch: Option<(u64, bool)>,
    }

    static RIGHT_ALT: std::sync::Mutex<RightAlt> = std::sync::Mutex::new(RightAlt {
        down: false,
        watch: None,
    });

    pub fn watch_right_alt(id: u64, held: bool, tx: &mpsc::UnboundedSender<String>) {
        let mut key = RIGHT_ALT.lock().unwrap();
        // 以同一条钩子事件流判断是否已松开，避免系统键态更新与注册交错。
        let first = held && key.down;
        key.watch = (id != 0).then_some((id, first));
        if held && !first {
            super::notify_release(tx, id, true);
        }
    }

    unsafe extern "system" fn keyboard_hook(
        code: i32,
        w_param: WPARAM,
        l_param: LPARAM,
    ) -> LRESULT {
        if code >= 0 {
            let message = w_param as u32;
            let key = &*(l_param as *const KBDLLHOOKSTRUCT);
            let is_space = key.vkCode == VK_SPACE;
            let is_key_down = message == WM_KEYDOWN || message == WM_SYSKEYDOWN;
            let is_key_up = message == WM_KEYUP || message == WM_SYSKEYUP;

            // 旁听右 Alt，不吞键；原有 Alt+Space 注册与录音开关彼此独立。
            if key.vkCode == 0xa5 && (is_key_down || is_key_up) {
                let mut alt = RIGHT_ALT.lock().unwrap();
                if alt.down && is_key_up {
                    if let Some((id, first)) = alt.watch {
                        alt.watch = first.then_some((id, false));
                        if let Some(tx) = NOTIFY_TX.get().and_then(|weak| weak.upgrade()) {
                            super::notify_release(&tx, id, first);
                        }
                    }
                }
                alt.down = is_key_down;
            }

            if is_space && is_key_up {
                SPACE_DOWN.store(false, Ordering::Release);
            }

            if ENABLED.load(Ordering::Acquire)
                && is_space
                && is_key_down
                && key.flags & LLKHF_ALTDOWN != 0
                && !SPACE_DOWN.swap(true, Ordering::AcqRel)
            {
                if let Some(tx) = NOTIFY_TX.get().and_then(|weak| weak.upgrade()) {
                    let notification = json!({
                        "jsonrpc": "2.0",
                        "method": "keyboard.shortcut",
                        "params": { "binding": "Alt+Space" },
                    });
                    if let Ok(raw) = serde_json::to_string(&notification) {
                        let _ = tx.send(format!("{raw}\n"));
                    }
                }
                // Prevent Windows from opening the active window's system
                // menu. Electron will show the launcher in response to the
                // host notification instead.
                return 1;
            }
        }

        CallNextHookEx(std::ptr::null_mut(), code, w_param, l_param)
    }

    /// Store a weak clone so dropping serve's sender still closes stdout.
    pub(super) fn retain_notify_sender(tx: mpsc::UnboundedSender<String>) -> bool {
        NOTIFY_TX.set(tx.downgrade()).is_ok()
    }

    pub fn start(tx: mpsc::UnboundedSender<String>) {
        if !retain_notify_sender(tx) {
            return;
        }
        if STARTED.swap(true, Ordering::AcqRel) {
            return;
        }

        let result = thread::Builder::new()
            .name("pi-host-global-shortcut".into())
            .spawn(|| unsafe {
                let module = GetModuleHandleW(std::ptr::null());
                let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), module, 0);
                if hook.is_null() {
                    tracing::warn!("Windows Alt+Space keyboard hook could not be installed");
                    return;
                }

                let mut message: MSG = std::mem::zeroed();
                while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                UnhookWindowsHookEx(hook);
            });

        if let Err(error) = result {
            STARTED.store(false, Ordering::Release);
            tracing::warn!(error = %error, "Windows Alt+Space keyboard hook thread could not start");
        }
    }

    pub fn set_enabled(enabled: bool) {
        ENABLED.store(enabled, Ordering::Release);
        if !enabled {
            SPACE_DOWN.store(false, Ordering::Release);
        }
    }
}

#[cfg(windows)]
pub fn start(tx: tokio::sync::mpsc::UnboundedSender<String>) {
    windows::start(tx);
}

#[cfg(not(windows))]
pub fn start(_tx: tokio::sync::mpsc::UnboundedSender<String>) {}

#[cfg(windows)]
pub fn set_enabled(enabled: bool) {
    windows::set_enabled(enabled);
}

#[cfg(not(windows))]
pub fn set_enabled(_enabled: bool) {}

/// Enable the native hook only for the Windows-reserved default binding.
pub fn uses_windows_fallback(binding: &str) -> bool {
    cfg!(windows) && binding == "Alt+Space"
}

#[cfg(test)]
mod tests {
    use tokio::sync::mpsc;

    #[test]
    fn start_does_not_keep_the_stdout_channel_open() {
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        #[cfg(windows)]
        {
            assert!(super::windows::retain_notify_sender(tx.clone()));
        }
        #[cfg(not(windows))]
        {
            super::start(tx.clone());
        }
        drop(tx);
        assert_eq!(rx.blocking_recv(), None);
    }
}
