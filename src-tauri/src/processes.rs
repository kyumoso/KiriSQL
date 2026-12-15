//! 実行中のクエリ（サーバー上のセッション）一覧と停止。
//! MySQL / MariaDB は SHOW FULL PROCESSLIST + KILL、PostgreSQL は pg_stat_activity +
//! pg_cancel_backend / pg_terminate_backend を使う。SQLite は対象外。
//!
//! 一覧・停止とも、タブの固定接続ではなく接続プールの接続で行う
//! （タブで長いクエリが動いていても一覧を開けるように）。

use crate::db::{mysql_cell_to_string, pg_cell_to_string, ActiveSession, AppState, DriverHandle};
use crate::models::{ServerProcess, ServerProcessList};
use sqlx::mysql::MySqlRow;
use sqlx::postgres::PgRow;
use sqlx::{Column, MySqlPool, PgPool, Row};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;

const QUERY_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) enum PoolHandle {
    Mysql(MySqlPool),
    Postgres(PgPool),
}

pub(crate) struct SessionInfo {
    pub(crate) pool: PoolHandle,
    pub(crate) is_read_only: bool,
    pub(crate) tab_server_ids: HashMap<i64, String>,
}

/// セッションのロックは短く持ち、プールの複製だけ取り出す
/// （SQL 実行中にセッションのロックを持ち続けると他の操作が詰まるため）。
pub(crate) async fn session_info(state: &AppState, profile_id: &str) -> Result<SessionInfo, String> {
    let arc: Arc<AsyncMutex<ActiveSession>> = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let sess = arc.lock().await;
    let pool = match &sess.driver {
        DriverHandle::Mysql(p) => PoolHandle::Mysql(p.clone()),
        DriverHandle::Postgres(p) => PoolHandle::Postgres(p.clone()),
        DriverHandle::Sqlite(_) => {
            return Err("SQLite には実行中のクエリ一覧はありません（MySQL / PostgreSQL のみ対応）。".to_string())
        }
    };
    Ok(SessionInfo {
        pool,
        is_read_only: sess.profile.is_read_only,
        tab_server_ids: sess.tab_server_ids.clone(),
    })
}

pub(crate) async fn with_timeout<T, F>(fut: F) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    tokio::time::timeout(QUERY_TIMEOUT, fut)
        .await
        .map_err(|_| "サーバーの応答がありません（10秒でタイムアウト）。".to_string())?
}

fn col_index<R: Row>(row: &R, name: &str) -> Option<usize> {
    row.columns().iter().position(|c| c.name().eq_ignore_ascii_case(name))
}

pub(crate) fn mysql_col(row: &MySqlRow, name: &str) -> Option<String> {
    col_index(row, name).and_then(|i| mysql_cell_to_string(row, i))
}

pub(crate) fn pg_col(row: &PgRow, name: &str) -> Option<String> {
    col_index(row, name).and_then(|i| pg_cell_to_string(row, i))
}

pub(crate) fn non_empty(v: Option<String>) -> Option<String> {
    v.filter(|s| !s.trim().is_empty())
}

/// MySQL の Command 列から「何もしていない接続」かを判定する
pub(crate) fn mysql_is_idle(command: &str) -> bool {
    matches!(command.trim().to_ascii_lowercase().as_str(), "sleep" | "daemon" | "binlog dump")
}

/// MySQL の SHOW FULL PROCESSLIST の1行を共通形式へ
fn mysql_row_to_process(
    row: &MySqlRow,
    self_id: Option<i64>,
    tabs: &HashMap<i64, String>,
) -> Option<ServerProcess> {
    let id: i64 = mysql_col(row, "Id")?.parse().ok()?;
    let command = mysql_col(row, "Command").unwrap_or_default();
    Some(ServerProcess {
        id,
        user: mysql_col(row, "User").unwrap_or_default(),
        host: mysql_col(row, "Host").unwrap_or_default(),
        database: non_empty(mysql_col(row, "db")),
        is_idle: mysql_is_idle(&command),
        command,
        state: non_empty(mysql_col(row, "State")),
        time_sec: mysql_col(row, "Time").and_then(|t| t.parse::<f64>().ok()).map(|t| t as i64),
        query: non_empty(mysql_col(row, "Info")),
        application: None,
        is_self: Some(id) == self_id,
        tab_id: tabs.get(&id).cloned(),
    })
}

const PG_ACTIVITY_SQL: &str = r#"
SELECT
  pid::bigint AS pid,
  COALESCE(usename::text, '') AS usename,
  COALESCE(host(client_addr), CASE WHEN client_port = -1 THEN 'local' ELSE '' END)
    || CASE WHEN client_port > 0 THEN ':' || client_port::text ELSE '' END AS host,
  datname::text AS datname,
  COALESCE(state, '') AS state,
  CASE WHEN wait_event IS NOT NULL THEN wait_event_type || ': ' || wait_event END AS wait,
  FLOOR(EXTRACT(EPOCH FROM (now() - CASE WHEN state = 'active' THEN query_start ELSE state_change END)))::bigint AS secs,
  query,
  application_name::text AS application_name
FROM pg_stat_activity
WHERE backend_type = 'client backend'
ORDER BY CASE WHEN state = 'active' THEN 0 ELSE 1 END, query_start NULLS LAST, pid
"#;

pub(crate) fn pg_is_idle(state: &str) -> bool {
    // "idle in transaction" はロックを握ったまま止まっていることが多いので「動作中」側に残す
    state.trim().eq_ignore_ascii_case("idle")
}

fn pg_row_to_process(row: &PgRow, self_id: Option<i64>, tabs: &HashMap<i64, String>) -> Option<ServerProcess> {
    let id: i64 = pg_col(row, "pid")?.parse().ok()?;
    let state = pg_col(row, "state").unwrap_or_default();
    Some(ServerProcess {
        id,
        user: pg_col(row, "usename").unwrap_or_default(),
        host: pg_col(row, "host").unwrap_or_default(),
        database: non_empty(pg_col(row, "datname")),
        is_idle: pg_is_idle(&state),
        command: state,
        state: non_empty(pg_col(row, "wait")),
        time_sec: pg_col(row, "secs").and_then(|t| t.parse().ok()),
        query: non_empty(pg_col(row, "query")),
        application: non_empty(pg_col(row, "application_name")),
        is_self: Some(id) == self_id,
        tab_id: tabs.get(&id).cloned(),
    })
}

pub async fn list_server_processes(state: &AppState, profile_id: &str) -> Result<ServerProcessList, String> {
    let info = session_info(state, profile_id).await?;
    let tabs = info.tab_server_ids;
    let processes = match info.pool {
        PoolHandle::Mysql(pool) => {
            with_timeout(async {
                let mut conn = pool.acquire().await.map_err(|e| format!("接続エラー: {e}"))?;
                let self_id = sqlx::Executor::fetch_one(&mut *conn, "SELECT CONNECTION_ID()")
                    .await
                    .ok()
                    .and_then(|r| mysql_cell_to_string(&r, 0))
                    .and_then(|v| v.parse::<i64>().ok());
                let rows = sqlx::Executor::fetch_all(&mut *conn, "SHOW FULL PROCESSLIST")
                    .await
                    .map_err(|e| format!("プロセス一覧の取得に失敗しました: {e}"))?;
                Ok(rows
                    .iter()
                    .filter_map(|r| mysql_row_to_process(r, self_id, &tabs))
                    .collect::<Vec<_>>())
            })
            .await?
        }
        PoolHandle::Postgres(pool) => {
            with_timeout(async {
                let mut conn = pool.acquire().await.map_err(|e| format!("接続エラー: {e}"))?;
                let self_id = sqlx::Executor::fetch_one(&mut *conn, "SELECT pg_backend_pid()")
                    .await
                    .ok()
                    .and_then(|r| r.try_get::<i32, _>(0).ok())
                    .map(i64::from);
                let rows = sqlx::Executor::fetch_all(&mut *conn, PG_ACTIVITY_SQL)
                    .await
                    .map_err(|e| format!("セッション一覧の取得に失敗しました: {e}"))?;
                Ok(rows
                    .iter()
                    .filter_map(|r| pg_row_to_process(r, self_id, &tabs))
                    .collect::<Vec<_>>())
            })
            .await?
        }
    };
    Ok(ServerProcessList {
        processes,
        is_read_only: info.is_read_only,
    })
}

/// 停止のしかた。query = 実行中の SQL だけ止める（接続は残る）、connection = 接続ごと切る
fn kill_sql_mysql(process_id: i64, terminate: bool) -> String {
    if terminate {
        format!("KILL CONNECTION {process_id}")
    } else {
        format!("KILL QUERY {process_id}")
    }
}

fn mysql_kill_error(e: &sqlx::Error) -> String {
    let msg = e.to_string();
    if msg.contains("1094") || msg.to_lowercase().contains("unknown thread") {
        "そのプロセスは既に終了しています。".to_string()
    } else if msg.contains("1095") || msg.to_lowercase().contains("not owner") {
        "このプロセスを停止する権限がありません（他ユーザーのプロセスには PROCESS / CONNECTION_ADMIN 権限が必要です）。".to_string()
    } else {
        format!("停止に失敗しました: {msg}")
    }
}

pub async fn kill_server_process(
    state: &AppState,
    profile_id: &str,
    process_id: i64,
    terminate: bool,
) -> Result<String, String> {
    let info = session_info(state, profile_id).await?;
    if info.is_read_only {
        return Err("保護ロック中はクエリを停止できません。保護ロックを解除してから操作してください。".to_string());
    }
    if process_id <= 0 {
        return Err("プロセスIDが正しくありません。".to_string());
    }
    let what = if terminate { "接続を切断" } else { "クエリを停止" };
    match info.pool {
        PoolHandle::Mysql(pool) => {
            with_timeout(async {
                let mut conn = pool.acquire().await.map_err(|e| format!("接続エラー: {e}"))?;
                let self_id = sqlx::Executor::fetch_one(&mut *conn, "SELECT CONNECTION_ID()")
                    .await
                    .ok()
                    .and_then(|r| mysql_cell_to_string(&r, 0))
                    .and_then(|v| v.parse::<i64>().ok());
                if self_id == Some(process_id) {
                    return Err("一覧の取得に使っている接続自身は停止できません。".to_string());
                }
                sqlx::Executor::execute(&mut *conn, kill_sql_mysql(process_id, terminate).as_str())
                    .await
                    .map_err(|e| mysql_kill_error(&e))?;
                Ok(format!("ID {process_id} の{what}しました。"))
            })
            .await
        }
        PoolHandle::Postgres(pool) => {
            let pid = i32::try_from(process_id).map_err(|_| "プロセスIDが正しくありません。".to_string())?;
            with_timeout(async {
                let mut conn = pool.acquire().await.map_err(|e| format!("接続エラー: {e}"))?;
                let sql = if terminate {
                    "SELECT pg_terminate_backend($1)"
                } else {
                    "SELECT pg_cancel_backend($1)"
                };
                // 自分自身を terminate すると結果が返らないので先に弾く
                let is_self: bool = sqlx::query_scalar("SELECT pg_backend_pid() = $1")
                    .bind(pid)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(|e| format!("停止に失敗しました: {e}"))?;
                if is_self {
                    return Err("一覧の取得に使っている接続自身は停止できません。".to_string());
                }
                let row = sqlx::query(sql)
                    .bind(pid)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(|e| {
                        let msg = e.to_string();
                        if msg.contains("42501") || msg.to_lowercase().contains("permission denied") {
                            "このセッションを停止する権限がありません（他ユーザーのセッションには pg_signal_backend ロール等が必要です）。".to_string()
                        } else {
                            format!("停止に失敗しました: {msg}")
                        }
                    })?;
                let ok: bool = row.try_get(0).unwrap_or(false);
                if ok {
                    Ok(format!("PID {process_id} の{what}しました。"))
                } else {
                    Err("停止できませんでした（そのセッションは既に終了しているか、権限がありません）。".to_string())
                }
            })
            .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kill_sql_is_numeric_only() {
        assert_eq!(kill_sql_mysql(42, false), "KILL QUERY 42");
        assert_eq!(kill_sql_mysql(42, true), "KILL CONNECTION 42");
    }

    #[test]
    fn idle_detection() {
        assert!(mysql_is_idle("Sleep"));
        assert!(!mysql_is_idle("Query"));
        assert!(pg_is_idle("idle"));
        assert!(!pg_is_idle("idle in transaction"));
        assert!(!pg_is_idle("active"));
    }
}

/// 実DBでの確認（KIRISQL_TEST_MYSQL_URL / KIRISQL_TEST_PG_URL があるときだけ動く）
#[cfg(test)]
mod real_db_tests {
    use super::*;
    use crate::db::{test_open_tab_conn, test_session_for_url, AppState};

    async fn wait_for<F: Fn(&ServerProcessList) -> bool>(state: &AppState, pid: &str, f: F) -> ServerProcessList {
        for _ in 0..50 {
            let l = list_server_processes(state, pid).await.expect("list");
            if f(&l) {
                return l;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("condition not met");
    }

    #[tokio::test]
    async fn mysql_list_and_kill_query() {
        let Ok(url) = std::env::var("KIRISQL_TEST_MYSQL_URL") else { return };
        let state = AppState::new();
        test_session_for_url(&state, "p", &url, false).await;
        let pool = sqlx::MySqlPool::connect(&url).await.unwrap();
        let mut victim = pool.acquire().await.unwrap();
        let victim_id: u64 = sqlx::query_scalar("SELECT CONNECTION_ID()").fetch_one(&mut *victim).await.unwrap();
        let sleeper = tokio::spawn(async move {
            sqlx::query_scalar::<_, i64>("SELECT SLEEP(30)").fetch_one(&mut *victim).await
        });
        let l = wait_for(&state, "p", |l| {
            l.processes.iter().any(|p| p.id == victim_id as i64 && p.query.as_deref().unwrap_or("").contains("SLEEP"))
        })
        .await;
        assert!(l.processes.iter().any(|p| p.is_self));
        let msg = kill_server_process(&state, "p", victim_id as i64, false).await.expect("kill");
        assert!(msg.contains("停止"));
        let res = tokio::time::timeout(Duration::from_secs(5), sleeper).await.expect("sleeper ended").unwrap();
        // KILL QUERY で SLEEP() は 1 を返して終わる（MySQL）か、エラーになる（MariaDB）
        assert!(res.map(|v| v == 1).unwrap_or(true));
    }

    #[tokio::test]
    async fn tab_connections_are_labelled() {
        for var in ["KIRISQL_TEST_MYSQL_URL", "KIRISQL_TEST_PG_URL"] {
            let Ok(url) = std::env::var(var) else { continue };
            let state = AppState::new();
            test_session_for_url(&state, "p", &url, false).await;
            test_open_tab_conn(&state, "p", "tab-1").await;
            let l = list_server_processes(&state, "p").await.expect("list");
            assert_eq!(
                l.processes.iter().filter(|p| p.tab_id.as_deref() == Some("tab-1")).count(),
                1,
                "{var}"
            );
        }
    }

    #[tokio::test]
    async fn mysql_kill_blocked_under_read_only() {
        let Ok(url) = std::env::var("KIRISQL_TEST_MYSQL_URL") else { return };
        let state = AppState::new();
        test_session_for_url(&state, "p", &url, true).await;
        let err = kill_server_process(&state, "p", 1, false).await.unwrap_err();
        assert!(err.contains("保護ロック"));
    }

    #[tokio::test]
    async fn pg_list_and_cancel_and_terminate() {
        let Ok(url) = std::env::var("KIRISQL_TEST_PG_URL") else { return };
        let state = AppState::new();
        test_session_for_url(&state, "p", &url, false).await;
        let pool = sqlx::PgPool::connect(&url).await.unwrap();
        let mut victim = pool.acquire().await.unwrap();
        let victim_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()").fetch_one(&mut *victim).await.unwrap();
        let sleeper = tokio::spawn(async move {
            let r = sqlx::query("SELECT pg_sleep(30)").execute(&mut *victim).await;
            (r, victim)
        });
        let l = wait_for(&state, "p", |l| {
            l.processes.iter().any(|p| p.id == victim_pid as i64 && p.command == "active")
        })
        .await;
        assert!(l.processes.iter().any(|p| p.is_self));
        kill_server_process(&state, "p", victim_pid as i64, false).await.expect("cancel");
        let (r, mut victim) = tokio::time::timeout(Duration::from_secs(5), sleeper).await.expect("ended").unwrap();
        assert!(r.is_err(), "pg_sleep should be cancelled");
        // 接続は残っている
        let one: i32 = sqlx::query_scalar("SELECT 1").fetch_one(&mut *victim).await.unwrap();
        assert_eq!(one, 1);
        kill_server_process(&state, "p", victim_pid as i64, true).await.expect("terminate");
        assert!(sqlx::query("SELECT 1").execute(&mut *victim).await.is_err());
        drop(victim);
        // 存在しない PID
        assert!(kill_server_process(&state, "p", 999_999, false).await.is_err());
        // 保護ロック中は止められない
        let state_ro = AppState::new();
        test_session_for_url(&state_ro, "p", &url, true).await;
        assert!(kill_server_process(&state_ro, "p", victim_pid as i64, false).await.unwrap_err().contains("保護ロック"));
    }
}
