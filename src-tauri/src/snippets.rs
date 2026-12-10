//! よく使う SQL（ユーザーが保存した SQL スニペット）。config_dir/snippets.json に保存する。
//!
//! 画面側が一覧全体を渡して丸ごと書き換える（件数は多くても数百程度の想定）。
//! 書き込みは一時ファイル → rename で行い、途中で落ちても元のファイルが壊れないようにする。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SqlSnippet {
    pub id: String,
    /// 一覧と補完に出る名前
    pub name: String,
    /// 補足のメモ（任意）。補完の説明欄と検索に使う
    pub description: String,
    pub sql: String,
    /// 最終更新（UNIX ミリ秒）
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SnippetFile {
    version: u32,
    snippets: Vec<SqlSnippet>,
}

fn snippets_path() -> PathBuf {
    crate::storage::config_dir().join("snippets.json")
}

/// 名前の前後の空白を落とし、SQL が空のもの・ID が重複するものを除く
fn normalize(list: &[SqlSnippet]) -> Vec<SqlSnippet> {
    let mut seen = std::collections::HashSet::new();
    list.iter()
        .filter(|s| !s.id.trim().is_empty() && !s.sql.trim().is_empty())
        .filter(|s| seen.insert(s.id.clone()))
        .map(|s| {
            let mut s = s.clone();
            s.name = s.name.trim().to_string();
            s.description = s.description.trim().to_string();
            if s.name.is_empty() {
                s.name = "名称未設定".to_string();
            }
            s
        })
        .collect()
}

fn load_from(path: &Path) -> Vec<SqlSnippet> {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<SnippetFile>(&text)
        .map(|f| normalize(&f.snippets))
        .unwrap_or_default()
}

fn save_to(path: &Path, list: &[SqlSnippet]) -> Result<(), String> {
    let file = SnippetFile { version: 1, snippets: normalize(list) };
    let json = serde_json::to_string_pretty(&file).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("スニペットの保存に失敗しました: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path).map_err(|e| format!("スニペットの保存に失敗しました: {e}"))
}

pub fn load_snippets() -> Vec<SqlSnippet> {
    load_from(&snippets_path())
}

pub fn save_snippets(list: &[SqlSnippet]) -> Result<(), String> {
    save_to(&snippets_path(), list)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snip(id: &str, name: &str, sql: &str) -> SqlSnippet {
        SqlSnippet { id: id.into(), name: name.into(), sql: sql.into(), ..Default::default() }
    }

    #[test]
    fn roundtrip_and_normalize() {
        let dir = std::env::temp_dir().join(format!("kiri-snip-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("snippets.json");
        assert!(load_from(&path).is_empty(), "ファイルが無ければ空");

        let list = vec![
            snip("a", "  直近の注文 ", "SELECT * FROM orders ORDER BY id DESC LIMIT 100;"),
            snip("b", "", "SELECT 1;"),
            snip("a", "重複ID", "SELECT 2;"),
            snip("c", "空SQL", "   "),
            snip("", "IDなし", "SELECT 3;"),
        ];
        save_to(&path, &list).unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].name, "直近の注文");
        assert_eq!(loaded[1].name, "名称未設定");
        assert!(!dir.join("snippets.json.tmp").exists());

        // 未知の項目や欠けた項目があっても読める
        std::fs::write(
            &path,
            r#"{"version":1,"future":true,"snippets":[{"id":"x","name":"n","sql":"SELECT 9;","extra":1}]}"#,
        )
        .unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].description, "");

        // 壊れたファイルは空として扱う
        std::fs::write(&path, "{not json").unwrap();
        assert!(load_from(&path).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
