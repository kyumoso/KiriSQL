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
}

impl Default for EditorSettings {
    fn default() -> Self {
        Self { font_size: 12.5, line_wrapping: false, tab_size: 2 }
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
        Self { keyword_case: "upper".to_string(), indent_width: 2 }
    }
}

/// SQL 実行
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExecutionSettings {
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
        Self { check_on_startup: true }
    }
}

/// 識別カラーに割り当てる環境区分（接続一覧のラベル・本番の安全確認に使う）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ColorLabel {
    /// "green" | "amber" | "red" | "blue" | "purple" | "teal" | "pink"
    pub color: String,
    /// "dev" | "staging" | "prod"
    pub env: String,
}

impl Default for ColorLabel {
    fn default() -> Self {
        Self { color: String::new(), env: String::new() }
    }
}

fn default_color_labels() -> Vec<ColorLabel> {
    [("green", "dev"), ("amber", "staging"), ("red", "prod"), ("blue", "dev"), ("purple", "staging"), ("teal", "dev"), ("pink", "staging")]
        .iter()
        .map(|(c, e)| ColorLabel { color: c.to_string(), env: e.to_string() })
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub one_password: OnePasswordSettings,
    pub editor: EditorSettings,
    pub format: FormatSettings,
    pub execution: ExecutionSettings,
    pub updates: UpdateSettings,
    pub color_labels: Vec<ColorLabel>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            one_password: OnePasswordSettings::default(),
            editor: EditorSettings::default(),
            format: FormatSettings::default(),
            execution: ExecutionSettings::default(),
            updates: UpdateSettings::default(),
            color_labels: default_color_labels(),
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
        // 全色そろえ、知らない色・環境は捨てる
        s.color_labels = default_color_labels()
            .into_iter()
            .map(|d| {
                let env = self
                    .color_labels
                    .iter()
                    .find(|x| x.color == d.color && matches!(x.env.as_str(), "dev" | "staging" | "prod"))
                    .map(|x| x.env.clone())
                    .unwrap_or(d.env);
                ColorLabel { color: d.color, env }
            })
            .collect();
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
        let s: AppSettings =
            serde_json::from_str(r#"{"onePassword":{"enabled":true,"cliPath":"/x/op"},"future":1}"#).unwrap();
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
        // 識別カラーの環境区分: 欠けた色・不正値は既定値 (green=開発 / amber=検証 / red=本番 ...) で補う
        assert_eq!(t.color_labels.len(), 7);
        let c: AppSettings =
            serde_json::from_str(r#"{"colorLabels":[{"color":"blue","env":"prod"},{"color":"red","env":"bogus"},{"color":"x","env":"dev"}]}"#)
                .unwrap();
        let n = c.normalized();
        assert_eq!(n.color_labels.len(), 7);
        let env_of = |k: &str| n.color_labels.iter().find(|l| l.color == k).unwrap().env.clone();
        assert_eq!(env_of("blue"), "prod");
        assert_eq!(env_of("red"), "prod");
        assert_eq!(env_of("green"), "dev");
        let d: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(d.color_labels, default_color_labels());
        assert_eq!(t.statement_timeout(), Some(Duration::from_secs(30)));
    }
}
