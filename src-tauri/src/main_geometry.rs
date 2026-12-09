//! macOS 用：メインウィンドウの位置とサイズを「論理座標（ポイント）」で保存・復元する。
//!
//! tauri-plugin-window-state は物理ピクセルで保存し、復元時にウィンドウの現在の倍率で
//! 論理座標へ戻す。macOS では作成直後のウィンドウは本体（Retina 2x）側にあるため、
//! 等倍の外部モニターの座標が半分になり、本体の画面に戻ってしまう。macOS の座標は
//! 全モニター共通の論理座標なので、論理座標のまま保存すればこの問題は起きない。
//!
//! また保存は終了時ではなく移動・リサイズのたびに行う。アップデート後の再起動は
//! 通常の終了処理を通らないため、終了時保存だと位置が失われるため。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow, WindowEvent};

use crate::window_place::Rect;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Geometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub maximized: bool,
}

static LAST_SAVED: Mutex<Option<Geometry>> = Mutex::new(None);

fn file_path() -> PathBuf {
    crate::storage::config_dir().join("main-window.json")
}

fn load() -> Option<Geometry> {
    let text = std::fs::read_to_string(file_path()).ok()?;
    serde_json::from_str(&text).ok()
}

fn current(win: &WebviewWindow) -> Option<Geometry> {
    let scale = win.scale_factor().ok()?;
    let pos = win.outer_position().ok()?.to_logical::<f64>(scale);
    let size = win.inner_size().ok()?.to_logical::<f64>(scale);
    Some(Geometry {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized: win.is_maximized().unwrap_or(false),
    })
}

/// 現在の位置を保存する。最小化・フルスクリーン中は保存しない。
/// 最大化中は位置とサイズを前回の値のまま、最大化フラグだけ更新する。
pub fn save(win: &WebviewWindow) {
    if win.is_minimized().unwrap_or(false) || win.is_fullscreen().unwrap_or(false) {
        return;
    }
    if !win.is_visible().unwrap_or(false) {
        return;
    }
    let Some(mut geo) = current(win) else {
        return;
    };
    if geo.width < 1.0 || geo.height < 1.0 {
        return;
    }
    let mut last = LAST_SAVED.lock().unwrap_or_else(|e| e.into_inner());
    if geo.maximized {
        match *last {
            Some(prev) => {
                geo = Geometry {
                    maximized: true,
                    ..prev
                }
            }
            None => return,
        }
    }
    if *last == Some(geo) {
        return;
    }
    if let Ok(text) = serde_json::to_string(&geo) {
        let path = file_path();
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if std::fs::write(&path, text).is_ok() {
            *last = Some(geo);
        }
    }
}

/// 保存済みの位置へメインウィンドウを戻し、以後の移動・リサイズを記録する。
/// 保存位置のモニターが今は無い場合は戻さない（OS の既定位置＝中央のまま）。
pub fn restore_and_track(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    if let Some(geo) = load() {
        *LAST_SAVED.lock().unwrap_or_else(|e| e.into_inner()) = Some(geo);
        let screens: Vec<Rect> = win
            .available_monitors()
            .unwrap_or_default()
            .iter()
            .map(|m| {
                let s = m.scale_factor();
                Rect {
                    x: m.position().x as f64 / s,
                    y: m.position().y as f64 / s,
                    width: m.size().width as f64 / s,
                    height: m.size().height as f64 / s,
                }
            })
            .collect();
        let rect = Rect {
            x: geo.x,
            y: geo.y,
            width: geo.width,
            height: geo.height,
        };
        if crate::window_place::is_visible_on_any(&screens, rect) {
            let _ = win.set_size(tauri::LogicalSize::new(geo.width, geo.height));
            let _ = win.set_position(tauri::LogicalPosition::new(geo.x, geo.y));
            if geo.maximized {
                let _ = win.maximize();
            }
        }
    }
    let tracked = win.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::CloseRequested { .. } => {
            save(&tracked)
        }
        _ => {}
    });
}
