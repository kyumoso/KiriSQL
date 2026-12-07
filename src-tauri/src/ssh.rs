use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub struct SshTunnelGuard {
    child: Option<Child>,
    pub local_port: u16,
    temp_key_path: Option<PathBuf>,
}

/// 秘密鍵のパーミッションが広すぎる場合（0644/0664等）は OpenSSH が拒否するため、
/// 0600 へ自動補正する。元ファイルの chmod に失敗した場合は 0600 の一時コピーを作成して返す。
fn prepare_identity_file(path: &Path) -> Result<(PathBuf, Option<PathBuf>), String> {
    if !path.exists() {
        return Err(format!(
            "SSH秘密鍵ファイルが見つかりません: {}",
            path.display()
        ));
    }

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

        let meta = fs::metadata(path)
            .map_err(|e| format!("SSH秘密鍵のメタデータ取得失敗 ({}): {e}", path.display()))?;
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            if fs::set_permissions(path, fs::Permissions::from_mode(0o600)).is_ok() {
                return Ok((path.to_path_buf(), None));
            }

            let key_bytes = fs::read(path)
                .map_err(|e| format!("SSH秘密鍵の読み込み失敗 ({}): {e}", path.display()))?;
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let tmp_path = std::env::temp_dir().join(format!(
                "kirisql_ssh_key_{}_{}.pem",
                std::process::id(),
                ts
            ));

            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)
                .map_err(|e| format!("SSH秘密鍵の一時ファイル作成失敗: {e}"))?;
            file.write_all(&key_bytes)
                .map_err(|e| format!("SSH秘密鍵の一時ファイル書き込み失敗: {e}"))?;
            return Ok((tmp_path.clone(), Some(tmp_path)));
        }
    }

    Ok((path.to_path_buf(), None))
}

/// OS ごとに ssh 実行ファイルを解決する。
/// - macOS / Linux: /usr/bin/ssh があれば優先し、無ければ PATH 上の `ssh`
/// - Windows: 標準添付の OpenSSH クライアント（System32\OpenSSH\ssh.exe）があれば優先し、無ければ PATH 上の `ssh.exe`
fn resolve_ssh_program() -> PathBuf {
    #[cfg(windows)]
    {
        let system_root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let builtin = system_root.join("System32").join("OpenSSH").join("ssh.exe");
        if builtin.exists() {
            return builtin;
        }
        PathBuf::from("ssh.exe")
    }
    #[cfg(not(windows))]
    {
        let builtin = PathBuf::from("/usr/bin/ssh");
        if builtin.exists() {
            return builtin;
        }
        PathBuf::from("ssh")
    }
}

impl SshTunnelGuard {
    pub fn start(
        ssh_host: &str,
        ssh_port: u16,
        ssh_user: &str,
        identity_file: &str,
        remote_host: &str,
        remote_port: u16,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("SSHトンネル用ローカルポート確保失敗: {e}"))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| format!("ローカルポート取得失敗: {e}"))?
            .port();
        drop(listener);

        let host_trimmed = ssh_host.trim();
        let user_trimmed = ssh_user.trim();
        if host_trimmed.is_empty() || host_trimmed.starts_with('-') || host_trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err("SSH踏み台ホスト名が不正です（先頭ハイフンや空白は使用できません）。".to_string());
        }
        if user_trimmed.starts_with('-') || user_trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err("SSHユーザー名が不正です（先頭ハイフンや空白は使用できません）。".to_string());
        }
        let port = if ssh_port == 0 { 22 } else { ssh_port };
        let forward_spec = format!("127.0.0.1:{local_port}:{remote_host}:{remote_port}");
        let target = if user_trimmed.is_empty() {
            host_trimmed.to_string()
        } else {
            format!("{user_trimmed}@{host_trimmed}")
        };

        let mut cmd = Command::new(resolve_ssh_program());
        #[cfg(windows)]
        {
            // GUI アプリから起動した際に黒いコンソールウィンドウが出ないようにする
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd.arg("-N")
            .arg("-L")
            .arg(&forward_spec)
            .arg("-p")
            .arg(port.to_string())
            .arg("-o")
            .arg("ExitOnForwardFailure=yes")
            .arg("-o")
            .arg("StrictHostKeyChecking=accept-new")
            .arg("-o")
            .arg("ServerAliveInterval=30")
            .arg("-o")
            .arg("BatchMode=yes");

        let mut temp_key_path: Option<PathBuf> = None;
        let key_trimmed = identity_file.trim();
        if !key_trimmed.is_empty() {
            let expanded = if let Some(rest) = key_trimmed.strip_prefix("~/") {
                if let Some(home) = dirs::home_dir() {
                    home.join(rest)
                } else {
                    PathBuf::from(key_trimmed)
                }
            } else {
                PathBuf::from(key_trimmed)
            };
            let (resolved_key, tmp) = prepare_identity_file(&expanded)?;
            temp_key_path = tmp;
            cmd.arg("-i").arg(resolved_key);
        }

        cmd.arg("--")
            .arg(&target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                if let Some(tmp) = temp_key_path.take() {
                    let _ = fs::remove_file(tmp);
                }
                if e.kind() == std::io::ErrorKind::NotFound {
                    return Err(if cfg!(windows) {
                        "ssh コマンドが見つかりません。Windows の「設定 → システム → オプション機能」から「OpenSSH クライアント」を追加してください。".to_string()
                    } else {
                        "ssh コマンドが見つかりません。OpenSSH クライアントをインストールしてください。".to_string()
                    });
                }
                return Err(format!("SSHプロセス起動失敗: {e}"));
            }
        };

        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                let mut err_msg = String::new();
                if let Some(mut se) = child.stderr.take() {
                    use std::io::Read;
                    let _ = se.read_to_string(&mut err_msg);
                }
                if let Some(tmp) = temp_key_path.take() {
                    let _ = fs::remove_file(tmp);
                }
                return Err(format!(
                    "SSHトンネル確立に失敗しました (exit {:?}): {}",
                    status.code(),
                    err_msg.trim()
                ));
            }
            if std::net::TcpStream::connect(("127.0.0.1", local_port)).is_ok() {
                return Ok(Self {
                    child: Some(child),
                    local_port,
                    temp_key_path,
                });
            }
            std::thread::sleep(Duration::from_millis(80));
        }

        let _ = child.kill();
        if let Some(tmp) = temp_key_path.take() {
            let _ = fs::remove_file(tmp);
        }
        Err("SSHトンネルのローカルポート待機がタイムアウトしました。".to_string())
    }
}

impl Drop for SshTunnelGuard {
    fn drop(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
        if let Some(tmp) = self.temp_key_path.take() {
            let _ = fs::remove_file(tmp);
        }
    }
}

/// Windows 版で SSH トンネルが使えるかの確認（CI の windows-latest で実行）
#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    /// OS 標準の ssh クライアントが解決できること（Windows では System32\OpenSSH\ssh.exe）
    #[test]
    fn resolves_runnable_ssh_program() {
        let prog = resolve_ssh_program();
        let out = Command::new(&prog)
            .arg("-V")
            .output()
            .unwrap_or_else(|e| panic!("{} を起動できません: {e}", prog.display()));
        let banner = String::from_utf8_lossy(&out.stderr).to_string()
            + &String::from_utf8_lossy(&out.stdout);
        assert!(banner.contains("OpenSSH"), "{}: {banner}", prog.display());
    }
}
