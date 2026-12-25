use crate::models::{ConnectionProfile, DbEngine, EnvTag, HistoryEntry};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex as StdMutex;

static HISTORY_LOCK: StdMutex<()> = StdMutex::new(());

pub fn config_dir() -> PathBuf {
    let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    let dir = base.join("kirisql-tauri");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn load_profiles() -> Vec<ConnectionProfile> {
    let path = config_dir().join("profiles.json");
    if let Ok(text) = fs::read_to_string(&path) {
        if let Ok(mut list) = serde_json::from_str::<Vec<ConnectionProfile>>(&text) {
            if !list.is_empty() {
                #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
                {
                    let mut needs_rewrite = false;
                    for p in &mut list {
                        if p.save_password {
                            if !p.password.is_empty() {
                                // 旧形式でファイルに平文で残っているパスワードは、キーチェーン等へ移したうえで
                                // ファイルからは必ず消す（キーチェーンが使えない環境でも平文のまま残さない。
                                // その場合は今回のセッション中だけメモリに保持し、次回起動時は入力を求める）
                                needs_rewrite = true;
                            } else if let Some(kc_pwd) = keychain_get_password(&p.id) {
                                p.password = kc_pwd;
                            }
                        } else if !p.password.is_empty() {
                            p.password.clear();
                            needs_rewrite = true;
                        }
                    }
                    if needs_rewrite {
                        let _ = save_profiles(&list);
                    }
                }
                return list;
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(migrated) = import_legacy_swift_profiles() {
            if !migrated.is_empty() {
                let _ = save_profiles(&migrated);
                return migrated;
            }
        }
    }
    Vec::new()
}

pub fn force_import_legacy_profiles() -> Result<Vec<ConnectionProfile>, String> {
    #[cfg(target_os = "macos")]
    {
        let migrated = import_legacy_swift_profiles()?;
        if migrated.is_empty() {
            return Err("旧 KiriSQL (jp.kirisql.mac) の接続設定が見つかりませんでした。".to_string());
        }
        let mut existing = {
            let path = config_dir().join("profiles.json");
            fs::read_to_string(&path)
                .ok()
                .and_then(|t| serde_json::from_str::<Vec<ConnectionProfile>>(&t).ok())
                .unwrap_or_default()
        };
        for mp in migrated {
            if let Some(pos) = existing.iter().position(|e| e.id == mp.id) {
                existing[pos] = mp;
            } else {
                existing.push(mp);
            }
        }
        save_profiles(&existing)?;
        Ok(existing)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("macOS 専用の引き継ぎ機能です。".to_string())
    }
}

#[cfg(target_os = "macos")]
fn decode_base64_simple(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return None,
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Some(out)
}

#[cfg(target_os = "macos")]
fn extract_xml_plist_data_b64(xml: &str, key: &str) -> Option<String> {
    let needle = format!("<key>{key}</key>");
    let start = xml.find(&needle)? + needle.len();
    let rest = &xml[start..];
    let data_open = rest.find("<data>")? + "<data>".len();
    let after_open = &rest[data_open..];
    let data_close = after_open.find("</data>")?;
    Some(after_open[..data_close].trim().to_string())
}

#[cfg(target_os = "macos")]
fn try_decrypt_legacy_vault(plist_xml: &str) -> HashMap<String, String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let Some(home) = dirs::home_dir() else {
        return HashMap::new();
    };
    let support_dir = home.join("Library/Application Support/KiriSQL");
    let master_key_path = support_dir.join(".master.key");
    let vault_path = support_dir.join("credentials.vault");

    let key_b64 = extract_xml_plist_data_b64(plist_xml, "jp.kirisql.vault.key.v1")
        .unwrap_or_default()
        .replace(['\n', '\r', '\t', ' '], "");
    let blob_b64 = extract_xml_plist_data_b64(plist_xml, "jp.kirisql.vault.blob.v1")
        .unwrap_or_default()
        .replace(['\n', '\r', '\t', ' '], "");

    let swift_script = format!(
        r#"
import Foundation
import CryptoKit

let keyPath = {:?}
let vaultPath = {:?}
let fallbackKeyB64 = {:?}
let fallbackBlobB64 = {:?}

let keyData = (try? Data(contentsOf: URL(fileURLWithPath: keyPath)))
    ?? Data(base64Encoded: fallbackKeyB64)
guard let rawKey = keyData, rawKey.count == 32 else {{ exit(0) }}

let symKey = HKDF<SHA256>.deriveKey(
    inputKeyMaterial: SymmetricKey(data: rawKey),
    salt: Data("jp.kirisql.mac.vault.v1".utf8),
    info: Data("credentials".utf8),
    outputByteCount: 32
)

let blobs: [Data] = [
    Data(base64Encoded: fallbackBlobB64),
    try? Data(contentsOf: URL(fileURLWithPath: vaultPath))
].compactMap {{ $0 }}.filter {{ !$0.isEmpty }}

for blob in blobs {{
    if let box = try? AES.GCM.SealedBox(combined: blob),
       let plain = try? AES.GCM.open(box, using: symKey),
       let str = String(data: plain, encoding: .utf8) {{
        print(str)
        exit(0)
    }}
}}
"#,
        master_key_path.to_string_lossy(),
        vault_path.to_string_lossy(),
        key_b64,
        blob_b64
    );

    let Ok(mut child) = Command::new("/usr/bin/swift")
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return HashMap::new();
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(swift_script.as_bytes());
    }
    let Ok(output) = child.wait_with_output() else {
        return HashMap::new();
    };
    if !output.status.success() {
        return HashMap::new();
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str::<HashMap<String, String>>(stdout.trim()).unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn import_legacy_swift_profiles() -> Result<Vec<ConnectionProfile>, String> {
    use std::process::Command;

    let home = dirs::home_dir().ok_or_else(|| "ホームディレクトリを取得できません。".to_string())?;
    let plist_path = home.join("Library/Preferences/jp.kirisql.mac.plist");
    if !plist_path.exists() {
        return Err(format!("旧設定ファイルが見つかりません: {}", plist_path.display()));
    }

    let out = Command::new("/usr/bin/plutil")
        .arg("-convert")
        .arg("xml1")
        .arg("-o")
        .arg("-")
        .arg(&plist_path)
        .output()
        .map_err(|e| format!("plutil 実行エラー: {e}"))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("jp.kirisql.mac.plist のXML変換に失敗しました: {}", stderr.trim()));
    }

    let plist_xml = String::from_utf8_lossy(&out.stdout);
    let b64 = extract_xml_plist_data_b64(&plist_xml, "jp.kirisql.savedProfiles.v4")
        .ok_or_else(|| "jp.kirisql.savedProfiles.v4 が plist 内に見つかりません。".to_string())?;

    let raw_bytes = decode_base64_simple(&b64)
        .ok_or_else(|| "保存済みプロファイルのBase64デコードに失敗しました。".to_string())?;

    let arr: Vec<Value> = serde_json::from_slice(&raw_bytes)
        .map_err(|e| format!("旧プロファイルJSON解析エラー: {e}"))?;

    // Best-effort password vault decryption (non-fatal if swift/vault fails)
    let secrets = try_decrypt_legacy_vault(&plist_xml);

    let mut result = Vec::with_capacity(arr.len());
    for item in arr {
        let get_str = |k: &str| -> String {
            item.get(k)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };
        let get_bool = |k: &str| -> bool {
            item.get(k).and_then(|v| v.as_bool()).unwrap_or(false)
        };
        let get_u16 = |k: &str| -> u16 {
            item.get(k)
                .and_then(|v| v.as_i64())
                .map(|n| if n > 0 && n <= 65535 { n as u16 } else { 0 })
                .unwrap_or(0)
        };

        let id = get_str("id");
        if id.is_empty() {
            continue;
        }
        let eng_raw = get_str("engine").to_lowercase();
        let engine = if eng_raw.contains("postgre") {
            DbEngine::Postgresql
        } else if eng_raw.contains("sqlite") {
            DbEngine::Sqlite
        } else {
            DbEngine::Mysql
        };
        let env_raw = get_str("environment").to_uppercase();
        let environment = match env_raw.as_str() {
            "PROD" => EnvTag::Prod,
            "STG" => EnvTag::Staging,
            _ => EnvTag::Dev,
        };
        let password = secrets.get(&id).cloned().unwrap_or_default();

        result.push(ConnectionProfile {
            id,
            name: get_str("name"),
            engine,
            host: get_str("host"),
            port: get_u16("port"),
            database: get_str("database"),
            username: get_str("username"),
            password,
            save_password: get_bool("savePassword"),
            sqlite_path: get_str("sqliteFilePath"),
            is_read_only: get_bool("isReadOnly"),
            environment,
            color_tag: get_str("colorTag"),
            use_ssh_tunnel: get_bool("useSSHTunnel"),
            ssh_host: get_str("sshHost"),
            ssh_port: get_u16("sshPort"),
            ssh_user: get_str("sshUser"),
            ssh_identity_file: get_str("sshIdentityFile"),
            allow_tls_fallback: true,
            tls_mode: Default::default(),
            tls_ca_file: String::new(),
            one_password_ref: String::new(),
            folder: String::new(),
        });
    }

    Ok(result)
}

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
const KEYCHAIN_SERVICE: &str = "jp.kirisql.tauri.credentials";

#[cfg(target_os = "macos")]
fn quote_security_arg(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        if ch == '"' || ch == '\\' {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

#[cfg(target_os = "macos")]
fn keychain_set_password(profile_id: &str, password: &str) -> bool {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let cmd_line = if password.contains('\n') || password.contains('\r') {
        let hex: String = password.as_bytes().iter().map(|b| format!("{b:02x}")).collect();
        format!(
            "add-generic-password -U -s {} -a {} -X {}\n",
            quote_security_arg(KEYCHAIN_SERVICE),
            quote_security_arg(profile_id),
            hex
        )
    } else {
        format!(
            "add-generic-password -U -s {} -a {} -w {}\n",
            quote_security_arg(KEYCHAIN_SERVICE),
            quote_security_arg(profile_id),
            quote_security_arg(password)
        )
    };
    let Ok(mut child) = Command::new("/usr/bin/security")
        .arg("-i")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(cmd_line.as_bytes());
    }
    child.wait().map(|s| s.success()).unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn keychain_get_password(profile_id: &str) -> Option<String> {
    use std::process::{Command, Stdio};
    let out = Command::new("/usr/bin/security")
        .args([
            "find-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            profile_id,
            "-w",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    Some(s.trim_end_matches(&['\r', '\n'][..]).to_string())
}

#[cfg(target_os = "macos")]
fn keychain_delete_password(profile_id: &str) {
    use std::process::{Command, Stdio};
    let _ = Command::new("/usr/bin/security")
        .args([
            "delete-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            profile_id,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

// ---- Windows: 資格情報マネージャー (Credential Manager) / Linux: Secret Service (GNOME キーリング・KWallet など) に保存 ----
// Linux でキーリングが使えない環境（Secret Service が動いていない等）では保存に失敗し、
// 従来どおり profiles.json (0600) に残す。一度失敗したらそのプロセスでは再試行しない
// （D-Bus のタイムアウト待ちが接続ごとに積み重なるのを防ぐ）。

#[cfg(any(windows, target_os = "linux"))]
static KEYRING_UNAVAILABLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(any(windows, target_os = "linux"))]
fn keyring_entry(profile_id: &str) -> Option<keyring::Entry> {
    use std::sync::atomic::Ordering;
    if KEYRING_UNAVAILABLE.load(Ordering::Relaxed) {
        return None;
    }
    match keyring::Entry::new(KEYCHAIN_SERVICE, profile_id) {
        Ok(e) => Some(e),
        Err(e) => {
            note_keyring_error(&e);
            None
        }
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn note_keyring_error(err: &keyring::Error) {
    use std::sync::atomic::Ordering;
    if matches!(err, keyring::Error::PlatformFailure(_) | keyring::Error::NoStorageAccess(_)) {
        KEYRING_UNAVAILABLE.store(true, Ordering::Relaxed);
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn keychain_set_password(profile_id: &str, password: &str) -> bool {
    let Some(entry) = keyring_entry(profile_id) else {
        return false;
    };
    match entry.set_password(password) {
        Ok(()) => true,
        Err(e) => {
            note_keyring_error(&e);
            false
        }
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn keychain_get_password(profile_id: &str) -> Option<String> {
    match keyring_entry(profile_id)?.get_password() {
        Ok(p) => Some(p),
        Err(e) => {
            note_keyring_error(&e);
            None
        }
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn keychain_delete_password(profile_id: &str) {
    if let Some(e) = keyring_entry(profile_id) {
        if let Err(err) = e.delete_credential() {
            note_keyring_error(&err);
        }
    }
}

/// 接続設定を profiles.json に保存する。パスワードは OS のキーチェーン等にだけ保存し、
/// ファイルには書かない。戻り値はキーチェーンに保存できずパスワードを保存しなかった接続名の一覧。
pub fn save_profiles(profiles: &[ConnectionProfile]) -> Result<Vec<String>, String> {
    let path = config_dir().join("profiles.json");
    #[allow(unused_mut)]
    let mut unsaved: Vec<String> = Vec::new();
    #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
    {
        if let Ok(prev_text) = fs::read_to_string(&path) {
            if let Ok(prev_list) = serde_json::from_str::<Vec<ConnectionProfile>>(&prev_text) {
                let next_ids: HashSet<&str> = profiles.iter().map(|p| p.id.as_str()).collect();
                for old in prev_list {
                    if !next_ids.contains(old.id.as_str()) {
                        keychain_delete_password(&old.id);
                    }
                }
            }
        }
    }
    let sanitized: Vec<ConnectionProfile> = profiles
        .iter()
        .cloned()
        .map(|mut p| {
            #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
            {
                if p.save_password && !p.password.is_empty() {
                    // キーチェーンに保存できなくても profiles.json には平文で書かない。
                    // その接続は次回起動時にパスワード入力を求める（今回のセッション中は画面側が保持）。
                    if !keychain_set_password(&p.id, &p.password) {
                        unsaved.push(p.name.clone());
                    }
                    p.password.clear();
                } else {
                    keychain_delete_password(&p.id);
                    p.password.clear();
                }
            }
            #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
            {
                if !p.save_password {
                    p.password.clear();
                }
            }
            p
        })
        .collect();
    let json = serde_json::to_string_pretty(&sanitized).map_err(|e| e.to_string())?;
    fs::write(&path, json).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(unsaved)
}

/// 残す履歴の件数（同じ SQL は 1 件に数える）
const MAX_HISTORY: usize = 1000;
/// 履歴全体の SQL の合計サイズの上限。長い INSERT 文などで履歴ファイルが大きくなりすぎるのを防ぐ
const MAX_HISTORY_BYTES: usize = 20 * 1024 * 1024;

fn read_history(path: &std::path::Path) -> Vec<HistoryEntry> {
    let items = fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    merge_history(items, Vec::new())
}

/// 履歴（新しい順）に、いま実行した文（実行した順）を足す。
/// 同じ接続・同じ DB の同じ SQL は 1 件にまとめて回数を足し、時刻と結果は最後の実行のものにする。
fn merge_history(existing: Vec<HistoryEntry>, executed: Vec<HistoryEntry>) -> Vec<HistoryEntry> {
    let mut out: Vec<HistoryEntry> = Vec::with_capacity(existing.len() + executed.len());
    let mut index: HashMap<(String, Option<String>, String), usize> = HashMap::new();
    for e in executed.into_iter().rev().chain(existing) {
        let conn = e.profile_id.clone().unwrap_or_else(|| format!("name:{}", e.profile_name));
        match index.entry((conn, e.schema.clone(), e.sql.trim().to_string())) {
            std::collections::hash_map::Entry::Occupied(o) => {
                let kept = &mut out[*o.get()];
                kept.run_count = kept.run_count.saturating_add(e.run_count);
            }
            std::collections::hash_map::Entry::Vacant(v) => {
                v.insert(out.len());
                out.push(e);
            }
        }
    }
    let mut bytes = 0usize;
    let keep = out
        .iter()
        .take(MAX_HISTORY)
        .enumerate()
        .take_while(|(i, e)| {
            bytes += e.sql.len();
            // 最後に流した文は、大きくても必ず残す
            *i == 0 || bytes <= MAX_HISTORY_BYTES
        })
        .count();
    out.truncate(keep);
    out
}

pub fn load_history() -> Vec<HistoryEntry> {
    let _guard = HISTORY_LOCK.lock().ok();
    read_history(&config_dir().join("history.json"))
}

/// 実行した文（実行した順）を履歴に足す
pub fn append_history(executed: Vec<HistoryEntry>) {
    if executed.is_empty() {
        return;
    }
    let _guard = HISTORY_LOCK.lock().ok();
    let path = config_dir().join("history.json");
    let items = merge_history(read_history(&path), executed);
    let Ok(json) = serde_json::to_string(&items) else {
        return;
    };
    // 書いている途中でアプリが終わっても、いまの履歴が壊れないよう、別のファイルに書いてから置き換える
    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, json).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        let _ = fs::rename(&tmp, &path);
    }
}

#[cfg(test)]
mod history_tests {
    use super::*;

    fn entry(id: &str, profile: Option<&str>, schema: Option<&str>, sql: &str) -> HistoryEntry {
        HistoryEntry {
            id: id.into(),
            timestamp: format!("t{id}"),
            profile_name: "開発".into(),
            profile_id: profile.map(Into::into),
            schema: schema.map(Into::into),
            run_count: 1,
            engine: DbEngine::Mysql,
            sql: sql.into(),
            status: format!("s{id}"),
            is_error: false,
            execution_time_ms: 1.0,
        }
    }

    #[test]
    fn same_sql_becomes_one_entry_with_the_latest_result() {
        let old = vec![entry("2", Some("p"), Some("a"), "SELECT 1"), entry("1", Some("p"), Some("a"), "SELECT 2")];
        let ran = vec![
            entry("3", Some("p"), Some("a"), "SELECT 2 "),
            entry("4", Some("p"), Some("b"), "SELECT 1"),
            entry("5", Some("p"), Some("a"), "SELECT 2"),
        ];
        let got: Vec<_> = merge_history(old, ran).into_iter().map(|e| (e.id, e.run_count, e.status)).collect();
        assert_eq!(got, [("5".into(), 3, "s5".into()), ("4".into(), 1, "s4".into()), ("2".into(), 1, "s2".into())]);
    }

    #[test]
    fn keeps_the_newest_thousand() {
        let old: Vec<_> = (0..MAX_HISTORY).map(|i| entry(&i.to_string(), Some("p"), None, &format!("SELECT {i}"))).collect();
        let got = merge_history(old, vec![entry("new", Some("p"), None, "SELECT 'x'")]);
        assert_eq!((got.len(), got[0].id.as_str(), got[999].id.as_str()), (MAX_HISTORY, "new", "998"));
        let big = "x".repeat(MAX_HISTORY_BYTES + 1);
        assert_eq!(merge_history(got, vec![entry("big", Some("p"), None, &big)]).len(), 1);
    }

    #[test]
    fn reads_entries_written_by_older_versions() {
        let old = r#"[{"id":"1","timestamp":"2026-12-25 10:00:00","profileName":"開発","engine":"mysql","sql":"SELECT 1","status":"ok","isError":false,"executionTimeMs":1.0}]"#;
        let items: Vec<HistoryEntry> = serde_json::from_str(old).unwrap();
        assert_eq!((items[0].run_count, items[0].schema.as_ref(), items[0].profile_id.as_ref()), (1, None, None));
    }
}

#[cfg(all(test, windows))]
mod windows_credential_tests {
    use super::*;

    /// Windows の資格情報マネージャーに保存・取得・削除できることを確認する（CI の windows-latest で実行）
    #[test]
    fn password_roundtrip_in_credential_manager() {
        let id = format!("kirisql-ci-test-{}", uuid::Uuid::new_v4());
        let pwd = "p@ss;word'\"日本語";
        assert!(keychain_set_password(&id, pwd), "保存に失敗");
        assert_eq!(keychain_get_password(&id).as_deref(), Some(pwd));
        keychain_delete_password(&id);
        assert_eq!(keychain_get_password(&id), None);
    }
}

#[cfg(all(test, target_os = "linux"))]
mod linux_secret_service_tests {
    use super::*;

    /// Secret Service が動いている環境でだけ実行する（KIRISQL_TEST_KEYRING=1）。
    /// 例: dbus-run-session -- sh -c 'echo pw | gnome-keyring-daemon --unlock --components=secrets; KIRISQL_TEST_KEYRING=1 cargo test --lib'
    fn enabled() -> bool {
        std::env::var("KIRISQL_TEST_KEYRING").ok().as_deref() == Some("1")
    }

    #[test]
    fn password_roundtrip_and_plaintext_migration() {
        if !enabled() {
            eprintln!("KIRISQL_TEST_KEYRING 未設定のためスキップ");
            return;
        }
        let id = format!("kirisql-ci-test-{}", uuid::Uuid::new_v4());
        let pwd = "p@ss;word'\"日本語";
        assert!(keychain_set_password(&id, pwd), "保存に失敗");
        assert_eq!(keychain_get_password(&id).as_deref(), Some(pwd));
        keychain_delete_password(&id);
        assert_eq!(keychain_get_password(&id), None);

        // 旧バージョンが平文で書いた profiles.json を読み込むとキーリングへ移され、ファイルから消える
        let tmp = std::env::temp_dir().join(format!("kirisql-cfg-{}", uuid::Uuid::new_v4()));
        std::env::set_var("XDG_CONFIG_HOME", &tmp);
        let path = config_dir().join("profiles.json");
        let legacy = serde_json::json!([{
            "id": id, "name": "dev", "engine": "mysql", "host": "127.0.0.1", "port": 3306,
            "username": "root", "password": pwd, "savePassword": true
        }]);
        fs::write(&path, legacy.to_string()).unwrap();

        let loaded = load_profiles();
        assert_eq!(loaded[0].password, pwd, "読み込み結果にはパスワードが入る");
        let on_disk = fs::read_to_string(&path).unwrap();
        assert!(!on_disk.contains("日本語"), "ファイルに平文が残っている: {on_disk}");
        assert_eq!(keychain_get_password(&id).as_deref(), Some(pwd));

        // 2回目の読み込みはキーリングから復元される
        assert_eq!(load_profiles()[0].password, pwd);

        // 「パスワードを保存しない」に変えるとキーリングからも消える
        let mut changed = loaded.clone();
        changed[0].save_password = false;
        save_profiles(&changed).unwrap();
        assert_eq!(keychain_get_password(&id), None);

        let _ = fs::remove_dir_all(&tmp);
    }

    /// キーリングが使えない環境（D-Bus のセッションなし）で実行する（KIRISQL_TEST_NO_KEYRING=1）。
    /// 例: env -u DBUS_SESSION_BUS_ADDRESS KIRISQL_TEST_NO_KEYRING=1 cargo test --lib no_keyring
    #[test]
    fn no_keyring_never_writes_plaintext_password() {
        if std::env::var("KIRISQL_TEST_NO_KEYRING").ok().as_deref() != Some("1") {
            eprintln!("KIRISQL_TEST_NO_KEYRING 未設定のためスキップ");
            return;
        }
        let tmp = std::env::temp_dir().join(format!("kirisql-cfg-{}", uuid::Uuid::new_v4()));
        std::env::set_var("XDG_CONFIG_HOME", &tmp);
        let path = config_dir().join("profiles.json");
        let pwd = "plain-secret-pw";

        // 旧バージョンが平文で書いたファイル: 読み込み結果には入るが、ファイルからは消える
        let legacy = serde_json::json!([{
            "id": "nokr", "name": "開発DB", "engine": "mysql", "host": "127.0.0.1", "port": 3306,
            "username": "root", "password": pwd, "savePassword": true
        }]);
        fs::write(&path, legacy.to_string()).unwrap();
        let loaded = load_profiles();
        assert_eq!(loaded[0].password, pwd, "今回のセッションでは使える");
        let on_disk = fs::read_to_string(&path).unwrap();
        assert!(!on_disk.contains(pwd), "ファイルに平文が残っている: {on_disk}");

        // 保存時: 保存できなかった接続名を返し、ファイルには書かない
        let unsaved = save_profiles(&loaded).unwrap();
        assert_eq!(unsaved, vec!["開発DB".to_string()]);
        assert!(!fs::read_to_string(&path).unwrap().contains(pwd));

        let _ = fs::remove_dir_all(&tmp);
    }
}
