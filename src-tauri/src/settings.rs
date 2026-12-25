//! アプリ全体の設定（設定画面 ⌘, の内容）。config_dir/settings.json に保存する。
//!
//! 項目が増えてもここに足す。読み込み時は欠けた項目を既定値で補い、未知の項目は読み飛ばす。
//! 外観（テーマ）だけは起動直後のちらつきを防ぐためフロントの localStorage に置いている。

use crate::onepassword::OnePasswordSettings;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;

/// SQL エディタの表示
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct EditorSettings {
    /// 文字サイズ (px)
    pub font_size: f64,
    /// 右端で折り返す
    pub line_wrapping: bool,
    /// タブ幅（インデントの空白数）
    pub tab_size: u32,
    /// エディタ上部に桁数ルーラーを出す
    pub show_ruler: bool,
}

impl Default for EditorSettings {
    fn default() -> Self {
        Self {
            font_size: 12.5,
            line_wrapping: false,
            tab_size: 2,
            show_ruler: true,
        }
    }
}

/// SQL 整形 (F9)
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FormatSettings {
    /// キーワードの大文字/小文字: "upper" | "lower" | "keep"
    pub keyword_case: String,
    /// AND / OR などを下げる空白数
    pub indent_width: u32,
}

impl Default for FormatSettings {
    fn default() -> Self {
        Self {
            keyword_case: "upper".to_string(),
            indent_width: 2,
        }
    }
}

/// SQL 実行
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExecutionSettings {
    /// 本番以外の接続でも、UPDATE / DELETE の前に対象の行を確認する
    pub confirm_dml_everywhere: bool,
    /// 1 文あたりのタイムアウト秒数。0 なら無制限
    pub timeout_secs: u32,
}

/// アップデート確認
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateSettings {
    /// 起動時に新しいバージョンを確認する
    pub check_on_startup: bool,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            check_on_startup: true,
        }
    }
}

/// 識別カラー「自動」の接続に使う、環境区分ごとの色
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct EnvColors {
    pub dev: String,
    pub staging: String,
    pub prod: String,
}

impl Default for EnvColors {
    fn default() -> Self {
        Self {
            dev: "green".into(),
            staging: "amber".into(),
            prod: "red".into(),
        }
    }
}

const COLOR_KEYS: [&str; 7] = ["green", "amber", "red", "blue", "purple", "teal", "pink"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub one_password: OnePasswordSettings,
    pub editor: EditorSettings,
    pub format: FormatSettings,
    pub execution: ExecutionSettings,
    pub updates: UpdateSettings,
    pub env_colors: EnvColors,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            one_password: OnePasswordSettings::default(),
            editor: EditorSettings::default(),
            format: FormatSettings::default(),
            execution: ExecutionSettings::default(),
            updates: UpdateSettings::default(),
            env_colors: EnvColors::default(),
        }
    }
}

/// タイムアウトの上限（24 時間）
const MAX_TIMEOUT_SECS: u32 = 24 * 60 * 60;

impl AppSettings {
    /// 画面からの値を安全な範囲に収める
    pub fn normalized(&self) -> Self {
        let mut s = self.clone();
        s.one_password.cli_path = s.one_password.cli_path.trim().to_string();
        if !s.editor.font_size.is_finite() {
            s.editor.font_size = EditorSettings::default().font_size;
        }
        s.editor.font_size = s.editor.font_size.clamp(9.0, 28.0);
        s.editor.tab_size = s.editor.tab_size.clamp(1, 8);
        if !matches!(s.format.keyword_case.as_str(), "upper" | "lower" | "keep") {
            s.format.keyword_case = FormatSettings::default().keyword_case;
        }
        s.format.indent_width = s.format.indent_width.clamp(1, 8);
        s.execution.timeout_secs = s.execution.timeout_secs.min(MAX_TIMEOUT_SECS);
        // 知らない色は既定の色に戻す
        let d = EnvColors::default();
        for (v, def) in [
            (&mut s.env_colors.dev, d.dev),
            (&mut s.env_colors.staging, d.staging),
            (&mut s.env_colors.prod, d.prod),
        ] {
            if !COLOR_KEYS.contains(&v.as_str()) {
                *v = def;
            }
        }
        s
    }

    /// SQL 実行のタイムアウト。0 なら None（無制限）
    pub fn statement_timeout(&self) -> Option<Duration> {
        match self.execution.timeout_secs {
            0 => None,
            n => Some(Duration::from_secs(u64::from(n.min(MAX_TIMEOUT_SECS)))),
        }
    }
}

fn settings_path() -> PathBuf {
    crate::storage::config_dir().join("settings.json")
}

pub fn load_settings() -> AppSettings {
    std::fs::read_to_string(settings_path())
        .ok()
        .and_then(|t| serde_json::from_str::<AppSettings>(&t).ok())
        .map(|s| s.normalized())
        .unwrap_or_default()
}

pub fn save_settings(settings: &AppSettings) -> Result<(), String> {
    let json = serde_json::to_string_pretty(&settings.normalized()).map_err(|e| e.to_string())?;
    std::fs::write(settings_path(), json).map_err(|e| format!("設定の保存に失敗しました: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_default_and_roundtrip_json() {
        let s: AppSettings = serde_json::from_str("{}").unwrap();
        assert!(!s.one_password.enabled);
        assert!(s.updates.check_on_startup);
        assert_eq!(s.editor.font_size, 12.5);
        assert_eq!(s.statement_timeout(), None);
        let s: AppSettings = serde_json::from_str(
            r#"{"onePassword":{"enabled":true,"cliPath":"/x/op"},"future":1}"#,
        )
        .unwrap();
        assert!(s.one_password.enabled);
        assert_eq!(s.one_password.cli_path, "/x/op");
        // 1Password だけ保存されていた v1.2.12 の settings.json でも他は既定値になる
        assert_eq!(s.format, FormatSettings::default());
        // 一部だけの項目も補われる
        let s: AppSettings = serde_json::from_str(r#"{"editor":{"fontSize":15}}"#).unwrap();
        assert_eq!(s.editor.font_size, 15.0);
        assert_eq!(s.editor.tab_size, 2);
    }

    #[test]
    fn normalized_clamps_values() {
        let mut s = AppSettings::default();
        s.editor.font_size = 100.0;
        s.editor.tab_size = 0;
        s.format.keyword_case = "weird".into();
        s.execution.timeout_secs = u32::MAX;
        s.one_password.cli_path = "  /x/op ".into();
        let n = s.normalized();
        assert_eq!(n.editor.font_size, 28.0);
        assert_eq!(n.editor.tab_size, 1);
        assert_eq!(n.format.keyword_case, "upper");
        assert_eq!(n.execution.timeout_secs, MAX_TIMEOUT_SECS);
        assert_eq!(n.one_password.cli_path, "/x/op");
        let mut t = AppSettings::default();
        t.execution.timeout_secs = 30;
        // 「自動」の色: 欠けた項目・知らない色は既定 (開発=green / 検証=amber / 本番=red) に戻す
        let c: AppSettings =
            serde_json::from_str(r#"{"envColors":{"dev":"blue","prod":"bogus"}}"#).unwrap();
        let n = c.normalized();
        assert_eq!(n.env_colors.dev, "blue");
        assert_eq!(n.env_colors.staging, "amber");
        assert_eq!(n.env_colors.prod, "red");
        let d: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(d.env_colors, EnvColors::default());
        assert_eq!(t.statement_timeout(), Some(Duration::from_secs(30)));
    }
}
