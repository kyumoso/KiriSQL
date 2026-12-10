//! 1Password 連携。
//!
//! 接続設定に 1Password のシークレット参照（`op://保管庫/アイテム/フィールド`）を持たせ、
//! 接続のたびに 1Password CLI (`op read`) でパスワードを読み出す。
//! 読み出したパスワードは KiriSQL のファイルやキーチェーンには保存しない。
//!
//! 公式 SDK は Go / JavaScript / Python 向けのみで Rust 版がないため CLI を使う。
//! 1Password アプリの「設定 → 開発者 → 1Password CLI と連携」を有効にしておけば、
//! 初回は Touch ID / Windows Hello などの承認ダイアログが出て、その後はしばらく承認不要になる。

use crate::models::ConnectionProfile;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

/// 承認ダイアログで利用者が操作するのを待つ上限
const OP_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_REF_CHARS: usize = 1024;

/// 環境設定画面の「1Password」欄の設定（config_dir/settings.json の onePassword）
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OnePasswordSettings {
    /// 接続設定でパスワードの取得元に 1Password を選べるようにするか
    #[serde(default)]
    pub enabled: bool,
    /// op 実行ファイルの場所。空なら自動で探す
    #[serde(default)]
    pub cli_path: String,
}

/// アプリ全体の設定。項目が増えてもここに足す（未知の項目は読み飛ばす）
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub one_password: OnePasswordSettings,
}

fn settings_path() -> PathBuf {
    crate::storage::config_dir().join("settings.json")
}

pub fn load_settings() -> AppSettings {
    std::fs::read_to_string(settings_path())
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

pub fn save_settings(settings: &AppSettings) -> Result<(), String> {
    let mut s = settings.clone();
    s.one_password.cli_path = s.one_password.cli_path.trim().to_string();
    let json = serde_json::to_string_pretty(&s).map_err(|e| e.to_string())?;
    std::fs::write(settings_path(), json).map_err(|e| format!("設定の保存に失敗しました: {e}"))
}

/// 参照の書式チェック。`op://` で始まり、引数として安全に渡せるものだけ受け付ける。
pub fn validate_reference(reference: &str) -> Result<&str, String> {
    let r = reference.trim();
    if !r.starts_with("op://") {
        return Err("1Password の参照は op://保管庫/アイテム/フィールド の形式で入力してください。".to_string());
    }
    if r.chars().count() > MAX_REF_CHARS || r.chars().any(|c| c.is_control()) {
        return Err("1Password の参照に使えない文字が含まれています。".to_string());
    }
    // op://vault/item/field 以上の区切りがあること
    let path = &r["op://".len()..];
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() < 3 || parts.iter().any(|p| p.trim().is_empty()) {
        return Err("1Password の参照は op://保管庫/アイテム/フィールド の形式で入力してください。".to_string());
    }
    Ok(r)
}

/// 使う op 実行ファイル。環境設定で場所が指定されていればそれを、なければ自動で探す。
fn op_program(cli_path_override: Option<&str>) -> PathBuf {
    let configured = match cli_path_override {
        Some(p) => p.trim().to_string(),
        None => load_settings().one_password.cli_path,
    };
    let configured = configured.trim();
    if configured.is_empty() {
        return resolve_op_program();
    }
    if let Some(rest) = configured.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(configured)
}

/// OS ごとに op 実行ファイルを探す。GUI アプリは PATH が最小限なので、よくある導入先を先に見る。
fn resolve_op_program() -> PathBuf {
    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "macos")]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin/op"));
        candidates.push(PathBuf::from("/usr/local/bin/op"));
    }
    #[cfg(target_os = "linux")]
    {
        candidates.push(PathBuf::from("/usr/bin/op"));
        candidates.push(PathBuf::from("/usr/local/bin/op"));
        if let Some(home) = dirs::home_dir() {
            candidates.push(home.join(".local/bin/op"));
        }
    }
    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let local = PathBuf::from(local);
            candidates.push(local.join("Microsoft").join("WinGet").join("Links").join("op.exe"));
        }
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            candidates.push(PathBuf::from(pf).join("1Password CLI").join("op.exe"));
        }
    }
    for c in candidates {
        if c.is_file() {
            return c;
        }
    }
    #[cfg(windows)]
    {
        PathBuf::from("op.exe")
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("op")
    }
}

const NOT_FOUND_MSG: &str = "1Password CLI (op) が見つかりません。1Password CLI をインストールし、1Password アプリの「設定 → 開発者 → 1Password CLI と連携」をオンにしてください。";

/// op を実行して標準出力を返す。失敗時は利用者向けのメッセージ。
async fn run_op(program: &PathBuf, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut cmd = tokio::process::Command::new(program);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(NOT_FOUND_MSG.to_string()),
        Err(e) => return Err(format!("1Password CLI ({}) の起動に失敗しました: {e}", program.display())),
    };
    let out = match tokio::time::timeout(OP_TIMEOUT, child.wait_with_output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return Err(format!("1Password CLI の実行に失敗しました: {e}")),
        Err(_) => {
            return Err("1Password の承認待ちがタイムアウトしました。1Password アプリで承認してからもう一度お試しください。".to_string())
        }
    };
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(describe_op_error(stderr.trim()));
    }
    Ok(out.stdout)
}

/// `op read` で参照先の値を読み出す。
pub async fn read_secret(reference: &str) -> Result<String, String> {
    let r = validate_reference(reference)?;
    let program = op_program(None);
    let stdout = run_op(&program, &["read", "--no-newline", "--", r]).await?;
    let value = String::from_utf8(stdout)
        .map_err(|_| "1Password から読み出した値が UTF-8 の文字列ではありません。".to_string())?;
    // --no-newline に対応していない古い op でも末尾の改行だけは落とす
    let value = value.strip_suffix('\n').map(|v| v.strip_suffix('\r').unwrap_or(v)).unwrap_or(&value).to_string();
    if value.is_empty() {
        return Err("1Password の参照先の値が空です。参照するフィールドを確認してください。".to_string());
    }
    Ok(value)
}

/// 環境設定画面の「連携を確認」の結果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnePasswordCheck {
    /// 実際に使った op の場所
    pub cli_path: String,
    pub version: String,
    /// 見えている保管庫の名前（1Password の承認が通ったことの確認）
    pub vaults: Vec<String>,
}

/// op が使えるか・1Password アプリと連携できるかを確かめる。
/// cli_path は画面で入力中の値（保存前でも確認できるように）。空なら自動で探す。
pub async fn check(cli_path: &str) -> Result<OnePasswordCheck, String> {
    let program = op_program(Some(cli_path));
    let version = String::from_utf8_lossy(&run_op(&program, &["--version"]).await?).trim().to_string();
    let vault_json = run_op(&program, &["vault", "list", "--format", "json"]).await?;
    let vaults: Vec<serde_json::Value> = serde_json::from_slice(&vault_json)
        .map_err(|_| "1Password CLI の出力を読み取れませんでした。".to_string())?;
    let vaults = vaults
        .iter()
        .filter_map(|v| v.get("name").and_then(|n| n.as_str()).map(str::to_string))
        .collect();
    Ok(OnePasswordCheck {
        cli_path: program.display().to_string(),
        version,
        vaults,
    })
}

/// op のエラー出力を利用者向けの文に直す（パスワード自体は含まれない）
fn describe_op_error(stderr: &str) -> String {
    let lower = stderr.to_lowercase();
    let hint = if lower.contains("not currently signed in")
        || lower.contains("no accounts configured")
        || lower.contains("account is not signed in")
    {
        "1Password にサインインしていません。1Password アプリを開いてロックを解除し、「設定 → 開発者 → 1Password CLI と連携」がオンか確認してください。"
    } else if lower.contains("authorization prompt dismissed")
        || lower.contains("authorization denied")
        || lower.contains("authorization timeout")
    {
        "1Password での承認がキャンセルされました。"
    } else if lower.contains("isn't a vault") || lower.contains("vault") && lower.contains("not found") {
        "1Password の保管庫が見つかりません。参照の保管庫名を確認してください。"
    } else if lower.contains("isn't an item") || lower.contains("item") && lower.contains("not found") {
        "1Password のアイテムが見つかりません。参照のアイテム名を確認してください。"
    } else if lower.contains("field") || lower.contains("section") {
        "1Password のフィールドが見つかりません。参照のフィールド名を確認してください。"
    } else {
        "1Password からパスワードを読み出せませんでした。"
    };
    let detail: String = stderr.chars().take(400).collect();
    if detail.is_empty() {
        hint.to_string()
    } else {
        format!("{hint}\n(op: {detail})")
    }
}

/// 接続設定に 1Password の参照があれば、パスワードを読み出して差し込む。
pub async fn resolve_profile_password(mut profile: ConnectionProfile) -> Result<ConnectionProfile, String> {
    if profile.one_password_ref.trim().is_empty() {
        return Ok(profile);
    }
    profile.password = read_secret(&profile.one_password_ref).await?;
    Ok(profile)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_reference_format() {
        assert_eq!(validate_reference(" op://Dev/MySQL/password ").unwrap(), "op://Dev/MySQL/password");
        assert!(validate_reference("op://Dev/My Item/section/password").is_ok());
        assert!(validate_reference("Dev/MySQL/password").is_err());
        assert!(validate_reference("op://Dev/MySQL").is_err());
        assert!(validate_reference("op://Dev//password").is_err());
        assert!(validate_reference("op://Dev/MySQL/pass\nword").is_err());
        assert!(validate_reference("-op://Dev/MySQL/password").is_err());
    }

    #[test]
    fn settings_default_and_roundtrip_json() {
        let s: AppSettings = serde_json::from_str("{}").unwrap();
        assert!(!s.one_password.enabled);
        let s: AppSettings =
            serde_json::from_str(r#"{"onePassword":{"enabled":true,"cliPath":"/x/op"},"future":1}"#).unwrap();
        assert!(s.one_password.enabled);
        assert_eq!(s.one_password.cli_path, "/x/op");
    }

    #[test]
    fn op_errors_get_a_hint() {
        assert!(describe_op_error("[ERROR] 2026/12/09 isn't an item in the \"Dev\" vault").contains("アイテム"));
        assert!(describe_op_error("[ERROR] account is not signed in").contains("サインイン"));
        assert_eq!(describe_op_error(""), "1Password からパスワードを読み出せませんでした。");
    }

    #[tokio::test]
    async fn profile_without_reference_is_untouched() {
        let p: ConnectionProfile = serde_json::from_str(
            r#"{"id":"t","name":"t","engine":"mysql","password":"pw"}"#,
        )
        .unwrap();
        let p = resolve_profile_password(p).await.unwrap();
        assert_eq!(p.password, "pw");
        assert_eq!(p.one_password_ref, "");
    }

    /// 偽の op を PATH に置いて、引数と出力の扱いを確かめる（Unix のみ）
    #[cfg(unix)]
    #[tokio::test]
    async fn reads_secret_through_op_cli() {
        if resolve_op_program() != PathBuf::from("op") {
            eprintln!("実物の op が入っているためスキップ");
            return;
        }
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("kirisql-op-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("op");
        std::fs::write(
            &script,
            "#!/bin/sh\n\
             if [ \"$1\" = --version ]; then echo 2.30.0; exit 0; fi\n\
             if [ \"$1\" = vault ]; then echo '[{\"id\":\"a\",\"name\":\"Private\"},{\"id\":\"b\",\"name\":\"Dev\"}]'; exit 0; fi\n\
             [ \"$1\" = read ] && [ \"$2\" = --no-newline ] && [ \"$3\" = -- ] || exit 9\n\
             case \"$4\" in op://Dev/DB/password) printf 's3cr\"et pw';; *) echo \"[ERROR] isn't an item\" >&2; exit 1;; esac\n",
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let old_path = std::env::var_os("PATH").unwrap_or_default();
        let mut paths = vec![dir.clone()];
        paths.extend(std::env::split_paths(&old_path));
        std::env::set_var("PATH", std::env::join_paths(paths).unwrap());

        assert_eq!(read_secret("op://Dev/DB/password").await.unwrap(), "s3cr\"et pw");
        let err = read_secret("op://Dev/Nope/password").await.unwrap_err();
        assert!(err.contains("アイテムが見つかりません"), "{err}");

        // 環境設定画面の「連携を確認」: 場所を直接指定しても、自動検出（PATH）でも動く
        let checked = check(&script.display().to_string()).await.unwrap();
        assert_eq!(checked.version, "2.30.0");
        assert_eq!(checked.vaults, vec!["Private".to_string(), "Dev".to_string()]);
        assert_eq!(check("").await.unwrap().cli_path, "op");
        let missing = check("/nonexistent/op").await.unwrap_err();
        assert!(missing.contains("見つかりません"), "{missing}");

        std::env::set_var("PATH", old_path);
        let _ = std::fs::remove_dir_all(dir);
    }
}
