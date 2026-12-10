//! 接続設定の共有ファイル (.kiri) の書き出し・読み込み。
//!
//! .kiri は UTF-8 の JSON で、パスワードは含めない（受け取った人が初回接続時に入力する）。
//! 読み込み時は未知の項目を無視するので、将来項目が増えても古いバージョンで開ける。

use crate::models::{ConnectionProfile, DbEngine, EnvTag, TlsMode};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::Mutex;

/// .kiri ファイルの種別を示す値（他の JSON を誤って読み込まないため）
pub const KIRI_FORMAT: &str = "kirisql-connections";
/// .kiri ファイルの形式バージョン。互換性のない変更をしたときだけ上げる
pub const KIRI_VERSION: u32 = 1;
/// 読み込むファイルの上限サイズ（接続設定としてはこれで十分。巨大ファイルでの固まりを防ぐ）
const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 1000;
const MAX_FIELD_CHARS: usize = 2048;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KiriFile {
    format: String,
    version: u32,
    #[serde(default)]
    exported_at: String,
    #[serde(default)]
    app_version: String,
    #[serde(default)]
    connections: Vec<SharedConnection>,
}

/// ファイルに書き出す接続設定。ConnectionProfile からパスワード関連を除いたもの
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharedConnection {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    engine: DbEngine,
    #[serde(default)]
    host: String,
    #[serde(default)]
    port: u16,
    #[serde(default)]
    database: String,
    #[serde(default)]
    username: String,
    #[serde(default)]
    sqlite_path: String,
    #[serde(default)]
    is_read_only: bool,
    #[serde(default)]
    environment: EnvTag,
    #[serde(default)]
    color_tag: String,
    #[serde(default)]
    use_ssh_tunnel: bool,
    #[serde(default)]
    ssh_host: String,
    #[serde(default)]
    ssh_port: u16,
    #[serde(default)]
    ssh_user: String,
    #[serde(default)]
    ssh_identity_file: String,
    #[serde(default = "default_true")]
    allow_tls_fallback: bool,
    #[serde(default)]
    tls_mode: TlsMode,
    #[serde(default)]
    tls_ca_file: String,
    /// 1Password の参照はパスワードそのものではないので共有する（同じ保管庫を使うチーム向け）
    #[serde(default)]
    one_password_ref: String,
    /// 接続一覧のフォルダ名（フォルダごと渡したとき、受け取った側でも同じフォルダに入る）
    #[serde(default)]
    folder: String,
}

fn default_true() -> bool {
    true
}

/// ホームディレクトリ配下のパスを「~/...」に直す（受け取った人の環境でも同じ場所を指すように）
fn portable_home_path(path: &str, home: Option<&Path>) -> String {
    let Some(home) = home else {
        return path.to_string();
    };
    let home_str = home.to_string_lossy();
    let home_str = home_str.trim_end_matches(['/', '\\']);
    if home_str.is_empty() {
        return path.to_string();
    }
    if let Some(rest) = path.strip_prefix(home_str) {
        if let Some(rest) = rest.strip_prefix('/').or_else(|| rest.strip_prefix('\\')) {
            return format!("~/{}", rest.replace('\\', "/"));
        }
    }
    path.to_string()
}

fn to_shared(p: &ConnectionProfile, home: Option<&Path>) -> SharedConnection {
    SharedConnection {
        id: p.id.clone(),
        name: p.name.clone(),
        engine: p.engine.clone(),
        host: p.host.clone(),
        port: p.port,
        database: p.database.clone(),
        username: p.username.clone(),
        sqlite_path: p.sqlite_path.clone(),
        is_read_only: p.is_read_only,
        environment: p.environment.clone(),
        color_tag: p.color_tag.clone(),
        use_ssh_tunnel: p.use_ssh_tunnel,
        ssh_host: p.ssh_host.clone(),
        ssh_port: p.ssh_port,
        ssh_user: p.ssh_user.clone(),
        ssh_identity_file: portable_home_path(&p.ssh_identity_file, home),
        allow_tls_fallback: p.allow_tls_fallback,
        tls_mode: p.tls_mode,
        tls_ca_file: portable_home_path(&p.tls_ca_file, home),
        one_password_ref: p.one_password_ref.clone(),
        folder: p.folder.clone(),
    }
}

fn clip(s: String) -> String {
    if s.chars().count() <= MAX_FIELD_CHARS {
        s
    } else {
        s.chars().take(MAX_FIELD_CHARS).collect()
    }
}

fn from_shared(c: SharedConnection) -> ConnectionProfile {
    let id = if c.id.trim().is_empty() || c.id.len() > 128 {
        uuid::Uuid::new_v4().to_string()
    } else {
        c.id
    };
    let name = if c.name.trim().is_empty() {
        "読み込んだ接続".to_string()
    } else {
        clip(c.name)
    };
    ConnectionProfile {
        id,
        name,
        engine: c.engine,
        host: clip(c.host),
        port: c.port,
        database: clip(c.database),
        username: clip(c.username),
        // パスワードは共有しない。受け取った人は初回接続時に入力する
        password: String::new(),
        save_password: false,
        sqlite_path: clip(c.sqlite_path),
        is_read_only: c.is_read_only,
        environment: c.environment,
        color_tag: clip(c.color_tag),
        use_ssh_tunnel: c.use_ssh_tunnel,
        ssh_host: clip(c.ssh_host),
        ssh_port: c.ssh_port,
        ssh_user: clip(c.ssh_user),
        ssh_identity_file: clip(c.ssh_identity_file),
        allow_tls_fallback: c.allow_tls_fallback,
        tls_mode: c.tls_mode,
        tls_ca_file: clip(c.tls_ca_file),
        one_password_ref: clip(c.one_password_ref),
        folder: clip(c.folder.trim().to_string()),
    }
}

/// 接続設定を .kiri 形式の JSON 文字列にする（パスワードは含めない）
fn build_kiri_json(profiles: &[ConnectionProfile], home: Option<&Path>) -> Result<String, String> {
    let file = KiriFile {
        format: KIRI_FORMAT.to_string(),
        version: KIRI_VERSION,
        exported_at: chrono::Local::now().to_rfc3339(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        connections: profiles.iter().map(|p| to_shared(p, home)).collect(),
    };
    serde_json::to_string_pretty(&file).map_err(|e| e.to_string())
}

/// .kiri 形式の JSON 文字列を読み取り、接続設定の一覧にする
fn parse_kiri_json(text: &str) -> Result<Vec<ConnectionProfile>, String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|_| "KiriSQL の接続設定ファイル (.kiri) ではありません。".to_string())?;
    if value.get("format").and_then(|v| v.as_str()) != Some(KIRI_FORMAT) {
        return Err("KiriSQL の接続設定ファイル (.kiri) ではありません。".to_string());
    }
    let version = value.get("version").and_then(|v| v.as_u64()).unwrap_or(0);
    if version == 0 {
        return Err("ファイルのバージョン情報が読み取れません。".to_string());
    }
    if version > KIRI_VERSION as u64 {
        return Err(
            "新しいバージョンの KiriSQL で作られたファイルです。KiriSQL をアップデートしてから開いてください。"
                .to_string(),
        );
    }
    let file: KiriFile = serde_json::from_value(value)
        .map_err(|e| format!("接続設定の形式が正しくありません: {e}"))?;
    if file.connections.is_empty() {
        return Err("ファイルに接続設定が含まれていません。".to_string());
    }
    if file.connections.len() > MAX_CONNECTIONS {
        return Err(format!(
            "接続設定が多すぎます（{} 件。上限 {MAX_CONNECTIONS} 件）。",
            file.connections.len()
        ));
    }
    Ok(file.connections.into_iter().map(from_shared).collect())
}

pub fn export_connections(path: &str, profiles: &[ConnectionProfile]) -> Result<usize, String> {
    if profiles.is_empty() {
        return Err("書き出す接続が選ばれていません。".to_string());
    }
    let json = build_kiri_json(profiles, dirs::home_dir().as_deref())?;
    fs::write(path, json).map_err(|e| format!("ファイル保存失敗: {e}"))?;
    Ok(profiles.len())
}

pub fn read_connections(path: &str) -> Result<Vec<ConnectionProfile>, String> {
    let meta = fs::metadata(path).map_err(|e| format!("ファイルを開けません: {e}"))?;
    if meta.len() > MAX_FILE_BYTES {
        return Err(
            "ファイルが大きすぎます。KiriSQL の接続設定ファイル (.kiri) か確認してください。"
                .to_string(),
        );
    }
    let text = fs::read_to_string(path).map_err(|e| format!("ファイル読込失敗: {e}"))?;
    parse_kiri_json(&text)
}

/// OS から「この .kiri を開いて」と渡されたが、まだ画面側が受け取っていないファイル
#[derive(Default)]
pub struct PendingOpenFiles(pub Mutex<Vec<String>>);

impl PendingOpenFiles {
    pub fn push_all<I: IntoIterator<Item = String>>(&self, paths: I) -> bool {
        let mut added = false;
        if let Ok(mut list) = self.0.lock() {
            for p in paths {
                if is_kiri_path(&p) && !list.contains(&p) {
                    list.push(p);
                    added = true;
                }
            }
        }
        added
    }

    pub fn take(&self) -> Vec<String> {
        self.0
            .lock()
            .map(|mut l| std::mem::take(&mut *l))
            .unwrap_or_default()
    }
}

pub fn is_kiri_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("kiri"))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> ConnectionProfile {
        ConnectionProfile {
            id: "abc".into(),
            name: "検証DB".into(),
            engine: DbEngine::Postgresql,
            host: "10.0.0.5".into(),
            port: 5432,
            database: "app".into(),
            username: "app_user".into(),
            password: "secret-pw".into(),
            save_password: true,
            sqlite_path: String::new(),
            is_read_only: true,
            environment: EnvTag::Staging,
            color_tag: "purple".into(),
            use_ssh_tunnel: true,
            ssh_host: "bastion.example.com".into(),
            ssh_port: 2222,
            ssh_user: "ec2-user".into(),
            ssh_identity_file: "/home/alice/.ssh/id_ed25519".into(),
            allow_tls_fallback: false,
            tls_mode: TlsMode::Verify,
            tls_ca_file: "/home/alice/certs/ca.pem".into(),
            one_password_ref: "op://Dev/検証DB/credential".into(),
            folder: "顧客A".into(),
        }
    }

    #[test]
    fn export_never_contains_password_and_roundtrips_settings() {
        let home = Path::new("/home/alice");
        let json = build_kiri_json(&[sample()], Some(home)).unwrap();
        assert!(
            !json.contains("secret-pw"),
            "パスワードが書き出されている: {json}"
        );
        assert!(
            !json.contains("password"),
            "パスワード項目が書き出されている: {json}"
        );
        assert!(
            json.contains("\"~/.ssh/id_ed25519\""),
            "秘密鍵パスが ~ 形式になっていない"
        );

        let back = parse_kiri_json(&json).unwrap();
        assert_eq!(back.len(), 1);
        let p = &back[0];
        assert_eq!(p.id, "abc");
        assert_eq!(p.name, "検証DB");
        assert_eq!(p.engine, DbEngine::Postgresql);
        assert_eq!((p.host.as_str(), p.port), ("10.0.0.5", 5432));
        assert_eq!(p.database, "app");
        assert_eq!(p.username, "app_user");
        assert!(p.is_read_only);
        assert_eq!(p.environment, EnvTag::Staging);
        assert_eq!(p.color_tag, "purple");
        assert!(p.use_ssh_tunnel);
        assert_eq!(
            (p.ssh_host.as_str(), p.ssh_port, p.ssh_user.as_str()),
            ("bastion.example.com", 2222, "ec2-user")
        );
        assert_eq!(p.ssh_identity_file, "~/.ssh/id_ed25519");
        assert!(!p.allow_tls_fallback);
        assert_eq!(p.tls_mode, TlsMode::Verify);
        assert_eq!(p.tls_ca_file, "~/certs/ca.pem");
        assert_eq!(p.one_password_ref, "op://Dev/検証DB/credential");
        assert_eq!(p.folder, "顧客A");
        assert_eq!(p.password, "");
        assert!(
            !p.save_password,
            "読み込んだ接続は初回接続時にパスワードを尋ねる"
        );
    }

    #[test]
    fn password_in_file_is_ignored() {
        let text = r#"{"format":"kirisql-connections","version":1,"connections":[
            {"id":"x","name":"a","engine":"mysql","password":"leak","savePassword":true}]}"#;
        let list = parse_kiri_json(text).unwrap();
        assert_eq!(list[0].password, "");
        assert!(!list[0].save_password);
        assert!(list[0].allow_tls_fallback, "未指定は従来どおり許可");
        assert_eq!(list[0].environment, EnvTag::Dev);
    }

    #[test]
    fn rejects_other_files_and_newer_versions() {
        assert!(parse_kiri_json("not json").is_err());
        assert!(parse_kiri_json(r#"[{"id":"a"}]"#).is_err());
        assert!(parse_kiri_json(r#"{"format":"other","version":1,"connections":[]}"#).is_err());
        let newer =
            parse_kiri_json(r#"{"format":"kirisql-connections","version":99,"connections":[]}"#);
        assert!(newer.unwrap_err().contains("新しいバージョン"));
        let empty =
            parse_kiri_json(r#"{"format":"kirisql-connections","version":1,"connections":[]}"#);
        assert!(empty.is_err());
        let bad_engine = r#"{"format":"kirisql-connections","version":1,"connections":[{"name":"a","engine":"oracle"}]}"#;
        assert!(parse_kiri_json(bad_engine).is_err());
    }

    #[test]
    fn missing_id_and_name_are_filled_and_bom_is_ok() {
        let text = "\u{feff}{\"format\":\"kirisql-connections\",\"version\":1,\"connections\":[{\"engine\":\"sqlite\",\"unknownFutureField\":1}]}";
        let list = parse_kiri_json(text).unwrap();
        assert!(!list[0].id.is_empty());
        assert_eq!(list[0].name, "読み込んだ接続");
    }

    #[test]
    fn portable_home_path_variants() {
        let home = Path::new("/Users/bob");
        assert_eq!(
            portable_home_path("/Users/bob/.ssh/key", Some(home)),
            "~/.ssh/key"
        );
        assert_eq!(
            portable_home_path("/Users/bobby/.ssh/key", Some(home)),
            "/Users/bobby/.ssh/key"
        );
        assert_eq!(portable_home_path("~/.ssh/key", Some(home)), "~/.ssh/key");
        assert_eq!(portable_home_path("/etc/key", Some(home)), "/etc/key");
        let win = Path::new(r"C:\Users\bob");
        assert_eq!(
            portable_home_path(r"C:\Users\bob\.ssh\id_rsa", Some(win)),
            "~/.ssh/id_rsa"
        );
    }

    #[test]
    fn pending_open_files_only_keeps_kiri_once() {
        let pending = PendingOpenFiles::default();
        assert!(pending.push_all(vec!["/a/b.KIRI".to_string(), "/a/c.sql".to_string()]));
        assert!(!pending.push_all(vec!["/a/b.KIRI".to_string()]));
        assert_eq!(pending.take(), vec!["/a/b.KIRI".to_string()]);
        assert!(pending.take().is_empty());
    }
}
