//! スプラッシュをメインウィンドウと同じモニターの中央に置くための座標計算。
//! Tauri に依存しない純粋な計算にしてテストできるようにしている。

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

/// Tauri の Monitor と同じ値（物理ピクセルの位置・サイズと倍率）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Screen {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub scale: f64,
}

/// 位置とサイズ（単位は呼び出し側で揃える）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// ウィンドウのタイトルバー付近（上端から 40pt・幅の中央部分）がどれかのモニターに
/// 十分見えているか。外したモニターの座標に戻して、掴めないウィンドウにしないため。
pub fn is_visible_on_any(screens: &[Rect], win: Rect) -> bool {
    let bar_top = win.y;
    let bar_bottom = win.y + win.height.min(40.0);
    screens.iter().any(|s| {
        let left = win.x.max(s.x);
        let right = (win.x + win.width).min(s.x + s.width);
        let top = bar_top.max(s.y);
        let bottom = bar_bottom.min(s.y + s.height);
        right - left >= 80.0_f64.min(win.width) && bottom - top >= 10.0_f64.min(win.height)
    })
}

/// `window_center` はウィンドウ中心の物理座標、`window_scale` はそのウィンドウの倍率。
/// `logical_desktop` が true（macOS）のときは、全モニター共通の論理座標で比較して論理座標を返す。
/// false（Windows / Linux）のときは物理座標のまま比較して物理座標を返す。
/// ウィンドウ中心を含むモニターが無ければ、いちばん近いモニターを使う。
pub fn centered_on_window_screen(
    screens: &[Screen],
    window_center: Point,
    window_scale: f64,
    logical_size: Size,
    logical_desktop: bool,
) -> Option<Point> {
    let to_unit = |s: &Screen| -> (f64, f64, f64, f64) {
        if logical_desktop {
            let k = if s.scale > 0.0 { s.scale } else { 1.0 };
            (s.x / k, s.y / k, s.width / k, s.height / k)
        } else {
            (s.x, s.y, s.width, s.height)
        }
    };
    let center = if logical_desktop && window_scale > 0.0 {
        Point {
            x: window_center.x / window_scale,
            y: window_center.y / window_scale,
        }
    } else {
        window_center
    };
    let distance = |s: &Screen| -> f64 {
        let (x, y, w, h) = to_unit(s);
        let dx = if center.x < x {
            x - center.x
        } else if center.x >= x + w {
            center.x - (x + w)
        } else {
            0.0
        };
        let dy = if center.y < y {
            y - center.y
        } else if center.y >= y + h {
            center.y - (y + h)
        } else {
            0.0
        };
        dx * dx + dy * dy
    };
    let screen = screens.iter().min_by(|a, b| {
        distance(a)
            .partial_cmp(&distance(b))
            .unwrap_or(std::cmp::Ordering::Equal)
    })?;
    let (x, y, w, h) = to_unit(screen);
    let (sw, sh) = if logical_desktop {
        (logical_size.width, logical_size.height)
    } else {
        (
            logical_size.width * screen.scale,
            logical_size.height * screen.scale,
        )
    };
    Some(Point {
        x: x + (w - sw) / 2.0,
        y: y + (h - sh) / 2.0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPLASH: Size = Size {
        width: 480.0,
        height: 300.0,
    };

    // MacBook (Retina 2x, 1512x982 pt) + 外部モニター (1x, 2560x1440) を右に並べた構成
    fn mac_screens() -> Vec<Screen> {
        vec![
            Screen {
                x: 0.0,
                y: 0.0,
                width: 3024.0,
                height: 1964.0,
                scale: 2.0,
            },
            Screen {
                x: 1512.0,
                y: 0.0,
                width: 2560.0,
                height: 1440.0,
                scale: 1.0,
            },
        ]
    }

    #[test]
    fn mac_window_on_external_monitor() {
        // メインウィンドウは外部モニター上（倍率 1）
        let center = Point {
            x: 1512.0 + 1280.0,
            y: 720.0,
        };
        let p = centered_on_window_screen(&mac_screens(), center, 1.0, SPLASH, true).unwrap();
        assert_eq!(
            p,
            Point {
                x: 1512.0 + (2560.0 - 480.0) / 2.0,
                y: (1440.0 - 300.0) / 2.0
            }
        );
    }

    #[test]
    fn mac_window_on_builtin_retina() {
        // 物理座標 (1500,1000) / 倍率2 = 論理 (750,500) → 本体側
        let center = Point {
            x: 1500.0,
            y: 1000.0,
        };
        let p = centered_on_window_screen(&mac_screens(), center, 2.0, SPLASH, true).unwrap();
        assert_eq!(
            p,
            Point {
                x: (1512.0 - 480.0) / 2.0,
                y: (982.0 - 300.0) / 2.0
            }
        );
    }

    #[test]
    fn mac_external_monitor_on_the_left() {
        let screens = vec![
            Screen {
                x: 0.0,
                y: 0.0,
                width: 3024.0,
                height: 1964.0,
                scale: 2.0,
            },
            Screen {
                x: -1920.0,
                y: -200.0,
                width: 1920.0,
                height: 1080.0,
                scale: 1.0,
            },
        ];
        let center = Point {
            x: -900.0,
            y: 300.0,
        };
        let p = centered_on_window_screen(&screens, center, 1.0, SPLASH, true).unwrap();
        assert_eq!(
            p,
            Point {
                x: -1920.0 + 720.0,
                y: -200.0 + 390.0
            }
        );
    }

    #[test]
    fn physical_desktop_uses_monitor_scale_for_splash_size() {
        // Windows: 本体 150% + 外部 100%
        let screens = vec![
            Screen {
                x: 0.0,
                y: 0.0,
                width: 2880.0,
                height: 1800.0,
                scale: 1.5,
            },
            Screen {
                x: 2880.0,
                y: 0.0,
                width: 1920.0,
                height: 1080.0,
                scale: 1.0,
            },
        ];
        let p = centered_on_window_screen(
            &screens,
            Point {
                x: 3500.0,
                y: 500.0,
            },
            1.0,
            SPLASH,
            false,
        )
        .unwrap();
        assert_eq!(
            p,
            Point {
                x: 2880.0 + 720.0,
                y: 390.0
            }
        );
        let p = centered_on_window_screen(
            &screens,
            Point {
                x: 1000.0,
                y: 500.0,
            },
            1.5,
            SPLASH,
            false,
        )
        .unwrap();
        assert_eq!(
            p,
            Point {
                x: (2880.0 - 720.0) / 2.0,
                y: (1800.0 - 450.0) / 2.0
            }
        );
    }

    #[test]
    fn falls_back_to_nearest_screen_when_center_is_off_screen() {
        let center = Point {
            x: 5000.0,
            y: 300.0,
        };
        let p = centered_on_window_screen(&mac_screens(), center, 1.0, SPLASH, true).unwrap();
        assert_eq!(p.x, 1512.0 + (2560.0 - 480.0) / 2.0);
    }

    #[test]
    fn no_screens() {
        assert_eq!(
            centered_on_window_screen(&[], Point { x: 0.0, y: 0.0 }, 1.0, SPLASH, true),
            None
        );
    }

    #[test]
    fn visible_check() {
        let screens = [
            Rect { x: 0.0, y: 0.0, width: 1512.0, height: 982.0 },
            Rect { x: 1512.0, y: 0.0, width: 2560.0, height: 1440.0 },
        ];
        // 外部モニター上
        assert!(is_visible_on_any(&screens, Rect { x: 2000.0, y: 100.0, width: 1360.0, height: 840.0 }));
        // 外部モニターを外した後の座標
        assert!(!is_visible_on_any(&screens[..1], Rect { x: 2000.0, y: 100.0, width: 1360.0, height: 840.0 }));
        // 端に少しだけかかっている（タイトルバーが 80pt 未満しか見えない）
        assert!(!is_visible_on_any(&screens[..1], Rect { x: 1450.0, y: 100.0, width: 1360.0, height: 840.0 }));
        // タイトルバーが画面の上に出ている
        assert!(!is_visible_on_any(&screens, Rect { x: 100.0, y: -200.0, width: 1360.0, height: 100.0 }));
    }
}
