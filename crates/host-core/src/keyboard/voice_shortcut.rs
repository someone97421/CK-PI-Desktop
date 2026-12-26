use std::sync::Mutex;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc::{UnboundedSender, WeakUnboundedSender};

#[derive(Deserialize)]
struct Request {
    id: u64,
    binding: Option<Binding>,
    controls: bool,
}

#[derive(Deserialize, PartialEq)]
struct Binding {
    code: String,
    ctrl: bool,
    alt: bool,
    shift: bool,
    meta: bool,
}

struct Shortcut {
    binding: Binding,
    key: Key,
    held: bool,
    active: bool,
}

impl Shortcut {
    fn poll(&mut self) -> Option<&'static str> {
        let held = self.key.pressed();
        // 只在主键按下或已触发时检查修饰键。切换配置时已按住的键须先松开。
        let active = held && (!self.held || self.active) && self.modifiers_match();
        self.held = held;
        if active == self.active {
            return None;
        }
        self.active = active;
        Some(if active { "down" } else { "up" })
    }

    fn modifiers_match(&self) -> bool {
        let b = &self.binding;
        [b.ctrl, b.alt, b.shift, b.meta]
            .into_iter()
            .zip(MODIFIERS)
            .all(|(required, pair)| {
                pair.into_iter().any(|key| key != self.key && key.pressed()) == required
            })
    }
}

struct Watch {
    id: u64,
    shortcut: Option<Shortcut>,
    controls: Option<[bool; 2]>,
    tx: WeakUnboundedSender<String>,
}

const CONTROLS: [(Key, &str); 2] = [(ENTER, "send"), (ESCAPE, "cancel")];

impl Watch {
    fn poll(&mut self) -> bool {
        let Some(tx) = self.tx.upgrade() else {
            return false;
        };
        let notify = |action: &str| {
            let event = json!({
                "jsonrpc": "2.0", "method": "keyboard.voiceShortcut",
                "params": { "id": self.id, "action": action },
            });
            let _ = tx.send(format!("{event}\n"));
        };
        if let Some(action) = self.shortcut.as_mut().and_then(Shortcut::poll) {
            notify(action);
        }
        if let Some(held) = &mut self.controls {
            for (previous, (key, action)) in held.iter_mut().zip(CONTROLS) {
                let pressed = key.pressed();
                if pressed && !*previous && !MODIFIERS.into_iter().flatten().any(Key::pressed) {
                    notify(action);
                }
                *previous = pressed;
            }
        }
        true
    }
}

// 替换和采样共用一把锁，确保更新完成后旧监听不再发事件。
struct Listener {
    watch: Option<Watch>,
    running: bool,
}

static LISTENER: Mutex<Listener> = Mutex::new(Listener {
    watch: None,
    running: false,
});

pub fn watch_voice_shortcut(params: Value, tx: &UnboundedSender<String>) -> bool {
    let mut listener = LISTENER.lock().unwrap();
    let previous = listener.watch.take();
    let Ok(Request {
        id,
        binding,
        controls,
    }) = serde_json::from_value(params)
    else {
        return false;
    };
    if binding.is_none() && !controls {
        return true;
    }
    let requested = binding.is_some();
    let shortcut = binding.and_then(|binding| {
        let key = resolve(&binding.code)?;
        // 浮条开启时沿用同一热键的边沿状态，即使松开恰好发生在两次采样之间。
        let old = previous.as_ref().and_then(|watch| watch.shortcut.as_ref());
        let active = old.is_some_and(|old| old.active && old.binding == binding);
        Some(Shortcut {
            binding,
            key,
            held: active || key.pressed(),
            active,
        })
    });
    let supported = !requested || shortcut.is_some();
    if !supported && !controls {
        return false;
    }
    let controls = controls.then(|| {
        previous
            .as_ref()
            .and_then(|watch| watch.controls)
            .unwrap_or_else(|| CONTROLS.map(|(key, _)| key.pressed()))
    });
    listener.watch = Some(Watch {
        id,
        shortcut,
        controls,
        tx: tx.downgrade(),
    });
    if !listener.running {
        listener.running = true;
        tokio::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_millis(8)).await;
                let mut listener = LISTENER.lock().unwrap();
                if !listener.watch.as_mut().is_some_and(Watch::poll) {
                    listener.watch = None;
                    listener.running = false;
                    break;
                }
            }
        });
    }
    supported
}

#[derive(Clone, Copy, PartialEq)]
enum Key {
    Keyboard(u16),
    Mouse(u16),
}

impl Key {
    #[cfg(target_os = "macos")]
    fn pressed(self) -> bool {
        #[link(name = "CoreGraphics", kind = "framework")]
        unsafe extern "C" {
            fn CGEventSourceKeyState(state: i32, key: u16) -> bool;
            fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
        }
        unsafe {
            match self {
                Self::Keyboard(code) => CGEventSourceKeyState(0, code),
                Self::Mouse(button) => CGEventSourceButtonState(0, button.into()),
            }
        }
    }

    #[cfg(windows)]
    fn pressed(self) -> bool {
        use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
        let (Self::Keyboard(vk) | Self::Mouse(vk)) = self;
        unsafe { GetAsyncKeyState(vk.into()) < 0 }
    }
}

// 两列分别为 macOS 虚拟键码、Windows VK。
const fn key(mac: u16, win: u16) -> Key {
    Key::Keyboard(if cfg!(windows) { win } else { mac })
}

const ENTER: Key = key(36, 0x0d);
const ESCAPE: Key = key(53, 0x1b);
const MODIFIERS: [[Key; 2]; 4] = [
    [key(59, 0xa2), key(62, 0xa3)],
    [key(58, 0xa4), key(61, 0xa5)],
    [key(56, 0xa0), key(60, 0xa1)],
    [key(55, 0x5b), key(54, 0x5c)],
];

fn resolve(code: &str) -> Option<Key> {
    const LETTERS: [u16; 26] = [
        0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7, 16,
        6,
    ];
    const DIGITS: [u16; 10] = [29, 18, 19, 20, 21, 23, 22, 26, 28, 25];
    const NUMPAD: [u16; 10] = [82, 83, 84, 85, 86, 87, 88, 89, 91, 92];
    const FN: [u16; 20] = [
        122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80, 90,
    ];
    Some(match code {
        "ControlLeft" => MODIFIERS[0][0],
        "ControlRight" => MODIFIERS[0][1],
        "AltLeft" => MODIFIERS[1][0],
        "AltRight" => MODIFIERS[1][1],
        "ShiftLeft" => MODIFIERS[2][0],
        "ShiftRight" => MODIFIERS[2][1],
        "MetaLeft" => MODIFIERS[3][0],
        "MetaRight" => MODIFIERS[3][1],
        "Enter" => ENTER,
        "Escape" => ESCAPE,
        "CapsLock" => key(57, 0x14),
        "NumLock" => key(71, 0x90),
        "IntlBackslash" => key(10, 0xe2),
        #[cfg(target_os = "macos")]
        "IntlYen" => Key::Keyboard(93),
        #[cfg(target_os = "macos")]
        "IntlRo" => Key::Keyboard(94),
        #[cfg(windows)]
        "ContextMenu" => Key::Keyboard(0x5d),
        #[cfg(windows)]
        "Pause" => Key::Keyboard(0x13),
        #[cfg(windows)]
        "ScrollLock" => Key::Keyboard(0x91),
        #[cfg(windows)]
        "PrintScreen" => Key::Keyboard(0x2c),
        "Space" => key(49, 0x20),
        "Tab" => key(48, 0x09),
        "Backspace" => key(51, 0x08),
        "Delete" => key(117, 0x2e),
        "Home" => key(115, 0x24),
        "End" => key(119, 0x23),
        "PageUp" => key(116, 0x21),
        "PageDown" => key(121, 0x22),
        "ArrowLeft" => key(123, 0x25),
        "ArrowRight" => key(124, 0x27),
        "ArrowUp" => key(126, 0x26),
        "ArrowDown" => key(125, 0x28),
        "Minus" => key(27, 0xbd),
        "Equal" => key(24, 0xbb),
        "BracketLeft" => key(33, 0xdb),
        "BracketRight" => key(30, 0xdd),
        "Backslash" => key(42, 0xdc),
        "Semicolon" => key(41, 0xba),
        "Quote" => key(39, 0xde),
        "Backquote" => key(50, 0xc0),
        "Comma" => key(43, 0xbc),
        "Period" => key(47, 0xbe),
        "Slash" => key(44, 0xbf),
        "NumpadAdd" => key(69, 0x6b),
        "NumpadSubtract" => key(78, 0x6d),
        "NumpadMultiply" => key(67, 0x6a),
        "NumpadDivide" => key(75, 0x6f),
        "NumpadDecimal" => key(65, 0x6e),
        #[cfg(target_os = "macos")]
        "NumpadEnter" => Key::Keyboard(76),
        #[cfg(target_os = "macos")]
        "NumpadEqual" => Key::Keyboard(81),
        #[cfg(windows)]
        "Insert" => Key::Keyboard(0x2d),
        _ => match *code.as_bytes() {
            [b'K', b'e', b'y', c @ b'A'..=b'Z'] => key(LETTERS[(c - b'A') as usize], c.into()),
            [b'D', b'i', b'g', b'i', b't', c @ b'0'..=b'9'] => {
                key(DIGITS[(c - b'0') as usize], c.into())
            }
            [b'N', b'u', b'm', b'p', b'a', b'd', c @ b'0'..=b'9'] => {
                let n = c - b'0';
                key(NUMPAD[n as usize], 0x60 + u16::from(n))
            }
            [b'M', b'o', b'u', b's', b'e', c @ b'1'..=b'4'] => {
                let buttons = if cfg!(windows) {
                    [4, 2, 5, 6]
                } else {
                    [2, 1, 3, 4]
                };
                Key::Mouse(buttons[(c - b'1') as usize])
            }
            [b'F', b'1'..=b'9'] | [b'F', b'1'..=b'2', b'0'..=b'9'] => {
                let n = code[1..].parse::<u16>().ok()?;
                if cfg!(windows) && n <= 24 {
                    Key::Keyboard(0x6f + n)
                } else {
                    Key::Keyboard(*FN.get((n - 1) as usize)?)
                }
            }
            _ => return None,
        },
    })
}
