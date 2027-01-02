use crate::models::{
    BatchExecutionResponse, BatchStatementItem, ColumnMeta, ConnectionProfile, DbEngine,
    DmlProgressEvent, EnvTag, ExplainResult, TlsMode, DumpProgressEvent, FileBatchExecutionResponse, FileBatchItemSummary,
    FileBatchProgressEvent, ForeignKeyMeta, HistoryEntry, IndexMeta, QueryResult, SchemaSnapshot,
    SqlErrorLocation, SqlProgressEvent, TableMeta, TriggerMeta,
};
use crate::sql_utils::{
    resolve_error_location, split_statements_with_spans_for_engine, sql_command_preview,
    validate_read_only_sql_for_engine, StatementSpan,
};
use crate::sql_utils::{
    detect_schema_change, detect_session_read_only_change, is_read_only_transaction_error, session_read_only_sql,
    SESSION_READ_ONLY_VIA_SQL_BLOCKED,
};
use crate::ssh::SshTunnelGuard;
use crate::storage;
use chrono::Local;
use rusqlite::Connection as SqliteConn;
use sqlx::mysql::{MySqlConnectOptions, MySqlConnection, MySqlPoolOptions, MySqlRow, MySqlSslMode};
use sqlx::postgres::{PgConnectOptions, PgConnection, PgPoolOptions, PgRow, PgSslMode};
use sqlx::{Column, Connection, MySqlPool, PgPool, Row, TypeInfo, ValueRef};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

pub struct PinnedMysqlConn {
    pub conn: MySqlConnection,
    pub in_transaction: bool,
}

pub struct PinnedPgConn {
    pub conn: PgConnection,
    pub in_transaction: bool,
}

pub enum DriverHandle {
    Mysql(MySqlPool),
    Postgres(PgPool),
    Sqlite(StdMutex<SqliteConn>),
}

pub struct ActiveSession {
    pub profile: ConnectionProfile,
    pub driver: DriverHandle,
    pub active_schema: String,
    pub available_schemas: Vec<String>,
    pub mysql_opts: Option<MySqlConnectOptions>,
    pub pg_opts: Option<PgConnectOptions>,
    pub tab_mysql_conns: HashMap<String, Arc<AsyncMutex<PinnedMysqlConn>>>,
    pub tab_pg_conns: HashMap<String, Arc<AsyncMutex<PinnedPgConn>>>,
    /// タブ接続のサーバー側ID (MySQL: CONNECTION_ID() / PostgreSQL: pg_backend_pid()) → タブID。
    /// 実行中クエリ一覧で「このアプリのどのタブか」を示すために使う。
    /// キャンセルでタブ接続を切り離した後もサーバー側でクエリが残ることがあるので、キャンセル時は消さない。
    pub tab_server_ids: HashMap<i64, String>,
    /// タブで `USE x` などを流して、接続の既定と違う DB を使っているときの DB 名（履歴に残すため）
    pub tab_schemas: HashMap<String, String>,
    pub _tunnel: Option<SshTunnelGuard>,
    /// TLS ハンドシェイク失敗により暗号化なしで接続している場合 true
    pub tls_disabled: bool,
}

pub const MAX_QUERY_RESULT_ROWS: usize = 10_000;

/// 画面から渡された取得上限を実際の上限に変換する。
/// 未指定なら既定の 10,000 件、0 なら上限なし（None）。
pub fn resolve_max_rows(requested: Option<u64>) -> Option<usize> {
    match requested {
        None => Some(MAX_QUERY_RESULT_ROWS),
        Some(0) => None,
        Some(n) => Some(usize::try_from(n).unwrap_or(usize::MAX)),
    }
}

/// TLS ハンドシェイク失敗時に「暗号化なし接続」へ自動で切り替えてよいかを判定する。
/// - 接続設定「TLS に失敗したら暗号化なしで再接続する」がオフなら常に拒否
/// - SSH トンネル経由なら経路が暗号化済みなので許可
/// - 本番 (prod) 環境タグの接続では、ダウングレード攻撃や設定ミスに気づけないため拒否
fn ensure_tls_fallback_allowed(profile: &ConnectionProfile, engine_label: &str, err: &str) -> Result<(), String> {
    // 証明書を検証する設定では、検証に失敗した（＝なりすましの可能性がある）接続を
    // 暗号化なしで迂回させない
    if profile.tls_mode.verifies() {
        return Err(format!(
            "{engine_label}接続エラー: TLS 接続またはサーバー証明書の検証に失敗しました。この接続は証明書を検証する設定のため、暗号化なし・検証なしでは接続しません。\n\
             自己署名証明書や社内 CA・クラウドの CA（AWS RDS など）を使うサーバーなら、接続設定で「CA 証明書ファイル」を指定してください。\n詳細: {err}"
        ));
    }
    if !profile.allow_tls_fallback {
        return Err(format!(
            "{engine_label}接続エラー: TLS ハンドシェイクに失敗しました。この接続は「TLS に失敗したら暗号化なしで再接続する」がオフのため、暗号化なしでは接続しません。サーバー側の TLS 設定を確認するか、接続設定でこの項目をオンにしてください。\n詳細: {err}"
        ));
    }
    if profile.use_ssh_tunnel {
        return Ok(());
    }
    if profile.environment == EnvTag::Prod {
        return Err(format!(
            "{engine_label}接続エラー: TLS ハンドシェイクに失敗しました。本番環境 (prod) の接続では暗号化なしの接続へ自動で切り替えません。SSH トンネルを使うか、サーバー側の TLS 設定を確認してください。\n詳細: {err}"
        ));
    }
    Ok(())
}

/// 接続エラーが TLS（ハンドシェイク・証明書・サーバーが TLS 非対応）によるものか
fn is_tls_error(err: &str) -> bool {
    let err_low = err.to_lowercase();
    err_low.contains("handshake")
        || err_low.contains("tls")
        || err_low.contains("ssl")
        || err_low.contains("alert")
        || err_low.contains("certificate")
}

/// CA 証明書ファイルのパス（~/ を展開）。空なら None。存在しなければエラー。
fn tls_ca_path(profile: &ConnectionProfile) -> Result<Option<std::path::PathBuf>, String> {
    let raw = profile.tls_ca_file.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    let path = match raw.strip_prefix("~/") {
        Some(rest) => dirs::home_dir().map(|h| h.join(rest)).unwrap_or_else(|| raw.into()),
        None => std::path::PathBuf::from(raw),
    };
    if !path.is_file() {
        return Err(format!("CA 証明書ファイルが見つかりません: {}", path.display()));
    }
    Ok(Some(path))
}

/// 実際に使う TLS モード。SSH トンネル経由では接続先が 127.0.0.1 になり証明書のホスト名と
/// 一致しないため、証明書は検証せず暗号化のみにする（DB までの経路は SSH で認証・暗号化される）。
/// その場合も「検証する」設定なので暗号化なしへの切り替えは行わない。
fn effective_tls_mode(profile: &ConnectionProfile) -> TlsMode {
    match profile.tls_mode {
        TlsMode::Verify if profile.use_ssh_tunnel => TlsMode::NoVerify,
        m => m,
    }
}

/// MySQL の TLS 設定。「検証しない」でも Preferred ではなく Required で接続する。
/// Preferred だとサーバーが TLS 非対応と答えたときに黙って暗号化なしで続行してしまい、
/// 本番ガードや「暗号化なしで再接続しない」設定を素通りするため。
fn apply_mysql_tls(opts: MySqlConnectOptions, profile: &ConnectionProfile) -> Result<MySqlConnectOptions, String> {
    let mode = match effective_tls_mode(profile) {
        TlsMode::NoVerify => MySqlSslMode::Required,
        TlsMode::Verify => MySqlSslMode::VerifyIdentity,
    };
    let mut opts = opts.ssl_mode(mode);
    if matches!(mode, MySqlSslMode::VerifyIdentity) {
        if let Some(ca) = tls_ca_path(profile)? {
            opts = opts.ssl_ca(ca);
        }
    }
    Ok(opts)
}

/// PostgreSQL の TLS 設定（考え方は apply_mysql_tls と同じ）
fn apply_pg_tls(opts: PgConnectOptions, profile: &ConnectionProfile) -> Result<PgConnectOptions, String> {
    let mode = match effective_tls_mode(profile) {
        TlsMode::NoVerify => PgSslMode::Require,
        TlsMode::Verify => PgSslMode::VerifyFull,
    };
    let mut opts = opts.ssl_mode(mode);
    if matches!(mode, PgSslMode::VerifyFull) {
        if let Some(ca) = tls_ca_path(profile)? {
            opts = opts.ssl_root_cert(ca);
        }
    }
    Ok(opts)
}

pub struct SqlCancelSignal {
    pub cancelled: AtomicBool,
    pub notify: tokio::sync::Notify,
}

impl SqlCancelSignal {
    pub fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        }
    }

    pub fn trigger(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

pub struct AppState {
    pub sessions: AsyncMutex<HashMap<String, Arc<AsyncMutex<ActiveSession>>>>,
    pub file_batch_cancel: Arc<AtomicBool>,
    pub sql_batch_cancels: AsyncMutex<HashMap<String, Arc<SqlCancelSignal>>>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            sessions: AsyncMutex::new(HashMap::new()),
            file_batch_cancel: Arc::new(AtomicBool::new(false)),
            sql_batch_cancels: AsyncMutex::new(HashMap::new()),
        }
    }
}

pub async fn cancel_sql_batch(state: &AppState, tab_id: &str) {
    let sig = state.sql_batch_cancels.lock().await.get(tab_id).cloned();
    if let Some(s) = sig {
        s.trigger();
    }
}

pub(crate) fn mysql_cell_to_string(row: &MySqlRow, idx: usize) -> Option<String> {
    let raw = row.try_get_raw(idx).ok()?;
    if raw.is_null() {
        return None;
    }
    let type_name = row.column(idx).type_info().name().to_uppercase();
    if let Ok(v) = row.try_get::<String, _>(idx) {
        return Some(v);
    }
    if type_name.contains("BOOL") {
        if let Ok(v) = row.try_get::<bool, _>(idx) {
            return Some(if v { "1" } else { "0" }.to_string());
        }
    }
    if let Ok(v) = row.try_get::<i64, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<u64, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<f64, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<sqlx::types::BigDecimal, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<chrono::NaiveDateTime, _>(idx) {
        return Some(v.format("%Y-%m-%d %H:%M:%S").to_string());
    }
    if let Ok(v) = row.try_get::<chrono::DateTime<chrono::Utc>, _>(idx) {
        return Some(v.format("%Y-%m-%d %H:%M:%S").to_string());
    }
    if let Ok(v) = row.try_get::<chrono::NaiveDate, _>(idx) {
        return Some(v.format("%Y-%m-%d").to_string());
    }
    if let Ok(v) = row.try_get::<chrono::NaiveTime, _>(idx) {
        return Some(v.format("%H:%M:%S").to_string());
    }
    if let Ok(v) = row.try_get::<serde_json::Value, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
        return Some(String::from_utf8_lossy(&bytes).to_string());
    }
    Some(String::new())
}

pub(crate) fn pg_cell_to_string(row: &PgRow, idx: usize) -> Option<String> {
    let raw = row.try_get_raw(idx).ok()?;
    if raw.is_null() {
        return None;
    }
    if let Ok(v) = row.try_get::<String, _>(idx) {
        return Some(v);
    }
    if let Ok(v) = row.try_get::<bool, _>(idx) {
        return Some(if v { "true" } else { "false" }.to_string());
    }
    if let Ok(v) = row.try_get::<i16, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<i32, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<i64, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<f32, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<f64, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<sqlx::types::BigDecimal, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<chrono::NaiveDateTime, _>(idx) {
        return Some(v.format("%Y-%m-%d %H:%M:%S").to_string());
    }
    if let Ok(v) = row.try_get::<chrono::DateTime<chrono::Utc>, _>(idx) {
        return Some(v.format("%Y-%m-%d %H:%M:%S").to_string());
    }
    if let Ok(v) = row.try_get::<chrono::NaiveDate, _>(idx) {
        return Some(v.format("%Y-%m-%d").to_string());
    }
    if let Ok(v) = row.try_get::<chrono::NaiveTime, _>(idx) {
        return Some(v.format("%H:%M:%S").to_string());
    }
    if let Ok(v) = row.try_get::<Uuid, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(v) = row.try_get::<serde_json::Value, _>(idx) {
        return Some(v.to_string());
    }
    if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
        return Some(String::from_utf8_lossy(&bytes).to_string());
    }
    Some(String::new())
}

fn mysql_stmt_returns_rows(sql: &str) -> bool {
    let trimmed = crate::sql_utils::strip_leading_comments(sql);
    let first = trimmed
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .next()
        .unwrap_or("")
        .to_uppercase();
    matches!(
        first.as_str(),
        "SELECT" | "WITH" | "SHOW" | "DESC" | "DESCRIBE" | "EXPLAIN" | "VALUES" | "TABLE" | "CHECK" | "ANALYZE" | "OPTIMIZE" | "REPAIR"
    )
}

fn pg_stmt_returns_rows(sql: &str) -> bool {
    let trimmed = crate::sql_utils::strip_leading_comments(sql);
    let upper = trimmed.to_uppercase();
    let first = upper
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .next()
        .unwrap_or("");
    matches!(first, "SELECT" | "WITH" | "SHOW" | "EXPLAIN" | "VALUES" | "TABLE")
        || upper.contains("RETURNING ")
}

fn update_tx_state_from_sql(sql: &str, in_tx: &mut bool) {
    let trimmed = crate::sql_utils::strip_leading_comments(sql);
    let compact: String = trimmed
        .split_whitespace()
        .take(4)
        .collect::<Vec<_>>()
        .join(" ")
        .to_uppercase();
    if compact.starts_with("START TRANSACTION")
        || compact == "BEGIN"
        || compact.starts_with("BEGIN ")
        || compact.starts_with("BEGIN;")
    {
        *in_tx = true;
    } else if compact.starts_with("COMMIT")
        || (compact.starts_with("ROLLBACK") && !compact.contains("TO "))
    {
        *in_tx = false;
    }
}

/// 1 回の結果セットで画面へ送るセル文字列の合計サイズの上限。
/// 「上限なし」でも、これを超えたらメモリ保護のため打ち切る（アプリが固まる・落ちるのを防ぐ）。
pub const MAX_RESULT_BYTES: usize = 512 * 1024 * 1024;

/// 結果セットを打ち切った理由
#[derive(Debug, Clone, Copy, PartialEq)]
enum RowCut {
    /// 取得上限の件数に達した
    Rows(usize),
    /// セルの合計サイズが MAX_RESULT_BYTES を超えた
    Bytes,
}

struct StreamedRows {
    /// 1 行も返らなかったときは None（呼び出し側で describe して列名を取る）
    columns: Option<Vec<String>>,
    /// 列の型名（columns と同じ並び）
    column_types: Vec<String>,
    rows: Vec<Vec<Option<String>>>,
    cut: Option<RowCut>,
}

/// 結果を 1 行ずつ受け取り、上限件数（または上限サイズ）に達したところで読むのをやめる。
/// fetch_all は全件をメモリに載せてから切り詰めるため、巨大なテーブルでは上限を付けていても固まっていた。
async fn stream_rows<'c, DB, X>(
    exec: X,
    sql: &str,
    max_rows: Option<usize>,
    max_bytes: usize,
    cell: fn(&DB::Row, usize) -> Option<String>,
) -> Result<StreamedRows, sqlx::Error>
where
    DB: sqlx::Database,
    X: sqlx::Executor<'c, Database = DB>,
    for<'q> &'q str: sqlx::Execute<'q, DB>,
{
    use futures_util::TryStreamExt;
    let mut stream = exec.fetch(sql);
    let mut columns: Option<Vec<String>> = None;
    let mut column_types: Vec<String> = Vec::new();
    let mut rows: Vec<Vec<Option<String>>> = Vec::new();
    let mut bytes: usize = 0;
    let mut cut = None;
    while let Some(r) = stream.try_next().await? {
        if let Some(cap) = max_rows {
            if rows.len() >= cap {
                cut = Some(RowCut::Rows(cap));
                break;
            }
        }
        let ncols = r.columns().len();
        if columns.is_none() {
            columns = Some(r.columns().iter().map(|c| c.name().to_string()).collect());
            column_types = r.columns().iter().map(|c| c.type_info().name().to_string()).collect();
        }
        let mut vals = Vec::with_capacity(ncols);
        for i in 0..ncols {
            let v = cell(&r, i);
            bytes += v.as_ref().map_or(0, |s| s.len()) + std::mem::size_of::<Option<String>>();
            vals.push(v);
        }
        rows.push(vals);
        if bytes > max_bytes {
            cut = Some(RowCut::Bytes);
            break;
        }
    }
    Ok(StreamedRows { columns, column_types, rows, cut })
}

/// データ差分などで、表全体をタブ接続から読み込む（画面には送らず Rust 側で使う）。
/// `on_progress` は読み込んだ行数を 5,000 行ごとに受け取る。`cancel` が立ったら途中でやめる。
/// 合計 `max_bytes` を超えたら、比較を誤らないよう打ち切らずにエラーにする。
pub(crate) async fn read_whole_query_on_tab(
    state: &AppState,
    profile_id: &str,
    tab_id: &str,
    sql: &str,
    max_bytes: usize,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(usize) + Send),
) -> Result<(Vec<String>, Vec<Vec<Option<String>>>), String> {
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let engine = arc.lock().await.profile.engine.clone();
    match engine {
        DbEngine::Mysql => {
            let m = get_or_open_tab_mysql(&arc, tab_id).await?;
            let mut g = m.lock().await;
            read_all_rows(&mut g.conn, sql, max_bytes, cancel, on_progress, mysql_cell_to_string).await
        }
        DbEngine::Postgresql => {
            let p = get_or_open_tab_pg(&arc, tab_id).await?;
            let mut g = p.lock().await;
            read_all_rows(&mut g.conn, sql, max_bytes, cancel, on_progress, pg_cell_to_string).await
        }
        DbEngine::Sqlite => {
            let sess = arc.lock().await;
            let DriverHandle::Sqlite(ref m) = sess.driver else {
                return Err("SQLite接続が見つかりません。".to_string());
            };
            let g = m.lock().map_err(|e| format!("SQLiteロックエラー: {e}"))?;
            let r = execute_single_sqlite(&g, sql, None);
            if r.is_error {
                return Err(r.status_message);
            }
            on_progress(r.rows.len());
            Ok((r.columns, std::sync::Arc::try_unwrap(r.rows.0).unwrap_or_else(|a| (*a).clone())))
        }
    }
}

async fn read_all_rows<'c, DB, X>(
    exec: X,
    sql: &str,
    max_bytes: usize,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(usize) + Send),
    cell: fn(&DB::Row, usize) -> Option<String>,
) -> Result<(Vec<String>, Vec<Vec<Option<String>>>), String>
where
    DB: sqlx::Database,
    X: sqlx::Executor<'c, Database = DB>,
    for<'q> &'q str: sqlx::Execute<'q, DB>,
{
    use futures_util::TryStreamExt;
    let mut stream = exec.fetch(sql);
    let mut columns: Vec<String> = Vec::new();
    let mut rows: Vec<Vec<Option<String>>> = Vec::new();
    let mut bytes: usize = 0;
    while let Some(r) = stream.try_next().await.map_err(|e| e.to_string())? {
        let ncols = r.columns().len();
        if rows.is_empty() {
            columns = r.columns().iter().map(|c| c.name().to_string()).collect();
        }
        let mut vals = Vec::with_capacity(ncols);
        for i in 0..ncols {
            let v = cell(&r, i);
            bytes += v.as_ref().map_or(0, |s| s.len()) + std::mem::size_of::<Option<String>>();
            vals.push(v);
        }
        rows.push(vals);
        if bytes > max_bytes {
            return Err(format!(
                "データ量が {} MB を超えたため比較できません。",
                max_bytes / 1024 / 1024
            ));
        }
        if rows.len() % 5000 == 0 {
            if cancel.load(Ordering::SeqCst) {
                return Err(CANCELLED_MSG.to_string());
            }
            on_progress(rows.len());
        }
    }
    on_progress(rows.len());
    Ok((columns, rows))
}

type TextRows = (Vec<String>, Vec<Vec<Option<String>>>);

/// 実行前の確認などで、少ない行をタブ接続から読む（文字列にして返す）
pub(crate) async fn read_rows_mysql(conn: &mut MySqlConnection, sql: &str) -> Result<TextRows, String> {
    let r = stream_rows(&mut *conn, sql, None, MAX_RESULT_BYTES, mysql_cell_to_string)
        .await
        .map_err(|e| e.to_string())?;
    Ok((r.columns.unwrap_or_default(), r.rows))
}

/// PostgreSQL のタブ接続から、ユーザーのトランザクションに影響を与えずに読む。
///
/// トランザクション中なら SAVEPOINT の中で、そうでなければ読み取り専用のトランザクションの中で読み、
/// どちらも必ず巻き戻す。読み取りに失敗しても、開いているトランザクションは中断状態にならない。
pub(crate) async fn read_rows_pg_guarded(
    conn: &mut PgConnection,
    sql: &str,
    timeout: Duration,
) -> Result<TextRows, String> {
    // トランザクション中かどうかは SAVEPOINT が通るかで確かめる（外なら 25P01 で失敗するだけ）
    let in_tx = match sqlx::Executor::execute(&mut *conn, "SAVEPOINT kiri_preview").await {
        Ok(_) => true,
        Err(e) if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("25P01") => false,
        Err(e) => return Err(e.to_string()),
    };
    if !in_tx {
        sqlx::Executor::execute(&mut *conn, "BEGIN").await.map_err(|e| e.to_string())?;
    }
    let guard = format!(
        "SET LOCAL transaction_read_only = on; SET LOCAL statement_timeout = {}",
        timeout.as_millis()
    );
    let result = match sqlx::Executor::execute(&mut *conn, guard.as_str()).await {
        Ok(_) => stream_rows(&mut *conn, sql, None, MAX_RESULT_BYTES, pg_cell_to_string).await,
        Err(e) => Err(e),
    };
    let undo = if in_tx {
        "ROLLBACK TO SAVEPOINT kiri_preview; RELEASE SAVEPOINT kiri_preview"
    } else {
        "ROLLBACK"
    };
    sqlx::Executor::execute(&mut *conn, undo).await.map_err(|e| e.to_string())?;
    let r = result.map_err(|e| e.to_string())?;
    Ok((r.columns.unwrap_or_default(), r.rows))
}

/// SQLite から読む。`timeout` を過ぎたら読むのをやめてエラーにする
pub(crate) fn read_rows_sqlite_timeout(conn: &SqliteConn, sql: &str, timeout: Duration) -> Result<TextRows, String> {
    let interrupt = conn.get_interrupt_handle();
    let (done, wait) = std::sync::mpsc::channel::<()>();
    let watcher = std::thread::spawn(move || {
        if wait.recv_timeout(timeout) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
            interrupt.interrupt();
        }
    });
    let r = execute_single_sqlite(conn, sql, None);
    drop(done);
    let _ = watcher.join();
    if r.is_error {
        return Err(r.status_message);
    }
    Ok((r.columns, std::sync::Arc::try_unwrap(r.rows.0).unwrap_or_else(|a| (*a).clone())))
}

/// read_whole_query_on_tab が中止されたときのエラー文言
pub(crate) const CANCELLED_MSG: &str = "中止しました";

/// 中止などで読みかけになったタブ接続を捨てる（次に使うときに開き直す）
pub(crate) async fn drop_tab_connection(state: &AppState, profile_id: &str, tab_id: &str) {
    if let Some(arc) = state.sessions.lock().await.get(profile_id).cloned() {
        let mut sess = arc.lock().await;
        sess.tab_mysql_conns.remove(tab_id);
        sess.tab_pg_conns.remove(tab_id);
    }
}

fn streamed_status_message(n: usize, cut: Option<RowCut>, ms: f64) -> String {
    match cut {
        Some(RowCut::Rows(cap)) => format!("{n} 件表示（上限 {cap} 件で打ち切り / {ms:.1} ms）"),
        Some(RowCut::Bytes) => format!(
            "{n} 件表示（データ量が {} MB を超えたためメモリ保護で打ち切り / {ms:.1} ms）",
            MAX_RESULT_BYTES / 1024 / 1024
        ),
        None => format!("{n} 件取得 ({ms:.1} ms)"),
    }
}

pub(crate) async fn execute_raw_mysql(
    conn: &mut MySqlConnection,
    sql: &str,
    max_rows: Option<usize>,
) -> QueryResult {
    let start = Instant::now();
    if mysql_stmt_returns_rows(sql) {
        match stream_rows(&mut *conn, sql, max_rows, MAX_RESULT_BYTES, mysql_cell_to_string).await {
            Ok(StreamedRows { columns, column_types, rows: out_rows, cut }) => {
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                let (cols, column_types): (Vec<String>, Vec<String>) = match columns {
                    Some(c) => (c, column_types),
                    None => match sqlx::Executor::describe(&mut *conn, sql).await {
                        Ok(desc) => (
                            desc.columns().iter().map(|c| c.name().to_string()).collect(),
                            desc.columns().iter().map(|c| c.type_info().name().to_string()).collect(),
                        ),
                        Err(_) => (Vec::new(), Vec::new()),
                    },
                };
                QueryResult {
                    status_message: streamed_status_message(out_rows.len(), cut, ms),
                    columns: cols,
                    rows: out_rows.into(),
                    affected_rows: None,
                    execution_time_ms: ms,
                    is_error: false,
                    truncated: cut.is_some(),
                    column_types,
                }
            }
            Err(e) => QueryResult {
                columns: Vec::new(),
                rows: Vec::new().into(),
                affected_rows: None,
                status_message: format!("SQL実行エラー: {e}"),
                execution_time_ms: start.elapsed().as_secs_f64() * 1000.0,
                is_error: true,
                truncated: false,
                column_types: Vec::new(),
            },
        }
    } else {
        match sqlx::Executor::execute(&mut *conn, sql).await {
            Ok(res) => {
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                let aff = res.rows_affected();
                let msg = if aff > 0 {
                    format!("{aff} 件反映 ({ms:.1} ms)")
                } else {
                    format!("実行完了 ({ms:.1} ms)")
                };
                QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new().into(),
                    affected_rows: Some(aff),
                    status_message: msg,
                    execution_time_ms: ms,
                    is_error: false,
                    truncated: false,
                    column_types: Vec::new(),
                }
            }
            Err(e) => QueryResult {
                columns: Vec::new(),
                rows: Vec::new().into(),
                affected_rows: None,
                status_message: format!("SQL実行エラー: {e}"),
                execution_time_ms: start.elapsed().as_secs_f64() * 1000.0,
                is_error: true,
                truncated: false,
                column_types: Vec::new(),
            },
        }
    }
}

async fn execute_single_mysql(pool: &MySqlPool, sql: &str) -> QueryResult {
    match pool.acquire().await {
        Ok(mut conn) => execute_raw_mysql(&mut conn, sql, None).await,
        Err(e) => QueryResult {
            columns: Vec::new(),
            rows: Vec::new().into(),
            affected_rows: None,
            status_message: format!("MySQL接続取得エラー: {e}"),
            execution_time_ms: 0.0,
            is_error: true,
            truncated: false,
            column_types: Vec::new(),
        },
    }
}

pub(crate) async fn execute_raw_pg(
    conn: &mut PgConnection,
    sql: &str,
    max_rows: Option<usize>,
) -> QueryResult {
    let start = Instant::now();
    if pg_stmt_returns_rows(sql) {
        match stream_rows(&mut *conn, sql, max_rows, MAX_RESULT_BYTES, pg_cell_to_string).await {
            Ok(StreamedRows { columns, column_types, rows: out_rows, cut }) => {
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                let (cols, column_types): (Vec<String>, Vec<String>) = match columns {
                    Some(c) => (c, column_types),
                    None => match sqlx::Executor::describe(&mut *conn, sql).await {
                        Ok(desc) => (
                            desc.columns().iter().map(|c| c.name().to_string()).collect(),
                            desc.columns().iter().map(|c| c.type_info().name().to_string()).collect(),
                        ),
                        Err(_) => (Vec::new(), Vec::new()),
                    },
                };
                QueryResult {
                    status_message: streamed_status_message(out_rows.len(), cut, ms),
                    columns: cols,
                    rows: out_rows.into(),
                    affected_rows: None,
                    execution_time_ms: ms,
                    is_error: false,
                    truncated: cut.is_some(),
                    column_types,
                }
            }
            Err(e) => QueryResult {
                columns: Vec::new(),
                rows: Vec::new().into(),
                affected_rows: None,
                status_message: format!("SQL実行エラー: {e}"),
                execution_time_ms: start.elapsed().as_secs_f64() * 1000.0,
                is_error: true,
                truncated: false,
                column_types: Vec::new(),
            },
        }
    } else {
        match sqlx::Executor::execute(&mut *conn, sql).await {
            Ok(res) => {
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                let aff = res.rows_affected();
                let msg = if aff > 0 {
                    format!("{aff} 件反映 ({ms:.1} ms)")
                } else {
                    format!("実行完了 ({ms:.1} ms)")
                };
                QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new().into(),
                    affected_rows: Some(aff),
                    status_message: msg,
                    execution_time_ms: ms,
                    is_error: false,
                    truncated: false,
                    column_types: Vec::new(),
                }
            }
            Err(e) => QueryResult {
                columns: Vec::new(),
                rows: Vec::new().into(),
                affected_rows: None,
                status_message: format!("SQL実行エラー: {e}"),
                execution_time_ms: start.elapsed().as_secs_f64() * 1000.0,
                is_error: true,
                truncated: false,
                column_types: Vec::new(),
            },
        }
    }
}

async fn execute_single_pg(pool: &PgPool, sql: &str) -> QueryResult {
    match pool.acquire().await {
        Ok(mut conn) => execute_raw_pg(&mut conn, sql, None).await,
        Err(e) => QueryResult {
            columns: Vec::new(),
            rows: Vec::new().into(),
            affected_rows: None,
            status_message: format!("PostgreSQL接続取得エラー: {e}"),
            execution_time_ms: 0.0,
            is_error: true,
            truncated: false,
            column_types: Vec::new(),
        },
    }
}

pub(crate) fn execute_single_sqlite(conn: &SqliteConn, sql: &str, max_rows: Option<usize>) -> QueryResult {
    let start = Instant::now();
    let trimmed = crate::sql_utils::strip_leading_comments(sql);
    let upper = trimmed.to_uppercase();
    let returns_rows = upper.starts_with("SELECT")
        || upper.starts_with("WITH")
        || upper.starts_with("PRAGMA")
        || upper.starts_with("EXPLAIN")
        || upper.starts_with("VALUES");

    if returns_rows {
        let mut stmt = match conn.prepare(sql) {
            Ok(s) => s,
            Err(e) => {
                return QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new().into(),
                    affected_rows: None,
                    status_message: format!("SQLiteエラー: {e}"),
                    execution_time_ms: start.elapsed().as_secs_f64() * 1000.0,
                    is_error: true,
                    truncated: false,
                    column_types: Vec::new(),
                };
            }
        };
        let cols: Vec<String> = stmt.column_names().into_iter().map(|s| s.to_string()).collect();
        // 宣言型（CREATE TABLE の型名）。式の列などは空文字（画面側で値を見て判断する）
        let column_types: Vec<String> =
            stmt.columns().iter().map(|c| c.decl_type().unwrap_or("").to_string()).collect();
        let col_count = cols.len();
        let rows_iter = stmt.query_map([], |row| {
            let mut vals = Vec::with_capacity(col_count);
            for i in 0..col_count {
                let v = match row.get_ref(i)? {
                    rusqlite::types::ValueRef::Null => None,
                    rusqlite::types::ValueRef::Integer(n) => Some(n.to_string()),
                    rusqlite::types::ValueRef::Real(f) => Some(f.to_string()),
                    rusqlite::types::ValueRef::Text(b) => {
                        Some(String::from_utf8_lossy(b).to_string())
                    }
                    rusqlite::types::ValueRef::Blob(b) => Some(format!("<BLOB {} bytes>", b.len())),
                };
                vals.push(v);
            }
            Ok(vals)
        });
        match rows_iter {
            Ok(iter) => {
                let mut out_rows = Vec::new();
                let mut truncated = false;
                for r in iter {
                    match r {
                        Ok(v) => {
                            if let Some(cap) = max_rows {
                                if out_rows.len() >= cap {
                                    truncated = true;
                                    break;
                                }
                            }
                            out_rows.push(v);
                        }
                        Err(e) => {
                            return QueryResult {
                                columns: Vec::new(),
                                rows: Vec::new().into(),
                                affected_rows: None,
                                status_message: format!("SQLite読取エラー: {e}"),
                                execution_time_ms: start.elapsed().as_secs_f64() * 1000.0,
                                is_error: true,
                                truncated: false,
                                column_types: Vec::new(),
                            };
                        }
                    }
                }
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                let msg = if truncated {
                    format!(
                        "{} 件表示（上限 {} 件で打ち切り / {:.1} ms）",
                        out_rows.len(),
                        max_rows.unwrap_or(out_rows.len()),
                        ms
                    )
                } else {
                    format!("{} 件取得 ({:.1} ms)", out_rows.len(), ms)
                };
                QueryResult {
                    columns: cols,
                    rows: out_rows.into(),
                    affected_rows: None,
                    status_message: msg,
                    execution_time_ms: ms,
                    is_error: false,
                    truncated,
                    column_types,
                }
            }
            Err(e) => QueryResult {
                columns: Vec::new(),
                rows: Vec::new().into(),
                affected_rows: None,
                status_message: format!("SQLiteエラー: {e}"),
                execution_time_ms: start.elapsed().as_secs_f64() * 1000.0,
                is_error: true,
                truncated: false,
                column_types: Vec::new(),
            },
        }
    } else {
        match conn.execute(sql, []) {
            Ok(aff) => {
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new().into(),
                    affected_rows: Some(aff as u64),
                    status_message: if aff > 0 {
                        format!("{aff} 件反映 ({ms:.1} ms)")
                    } else {
                        format!("実行完了 ({ms:.1} ms)")
                    },
                    execution_time_ms: ms,
                    is_error: false,
                    truncated: false,
                    column_types: Vec::new(),
                }
            }
            Err(e) => QueryResult {
                columns: Vec::new(),
                rows: Vec::new().into(),
                affected_rows: None,
                status_message: format!("SQLiteエラー: {e}"),
                execution_time_ms: start.elapsed().as_secs_f64() * 1000.0,
                is_error: true,
                truncated: false,
                column_types: Vec::new(),
            },
        }
    }
}

async fn fetch_mysql_schema(
    pool: &MySqlPool,
    configured_db: &str,
) -> Result<(Vec<String>, String, Vec<TableMeta>), String> {
    let sys: HashSet<&str> = ["information_schema", "performance_schema", "mysql", "sys"]
        .into_iter()
        .collect();
    let mut schemas = Vec::new();
    let db_res = execute_single_mysql(pool, "SHOW DATABASES;").await;
    if !db_res.is_error {
        for r in db_res.rows.iter().cloned() {
            if let Some(Some(name)) = r.first() {
                if !name.is_empty() && !sys.contains(name.to_lowercase().as_str()) {
                    schemas.push(name.clone());
                }
            }
        }
    }
    let active_schema = if !configured_db.trim().is_empty() {
        configured_db.trim().to_string()
    } else {
        schemas.first().cloned().unwrap_or_default()
    };
    if !active_schema.is_empty() {
        let esc = active_schema.replace('`', "``");
        let use_sql = format!("USE `{esc}`;");
        let _ = sqlx::Executor::execute(pool, use_sql.as_str()).await;
    }

    let where_clause = if !configured_db.trim().is_empty() {
        let esc = configured_db.trim().replace('\'', "''");
        format!("(TABLE_SCHEMA NOT IN ('information_schema','performance_schema','mysql','sys') OR TABLE_SCHEMA = '{esc}')")
    } else {
        "TABLE_SCHEMA NOT IN ('information_schema','performance_schema','mysql','sys')".to_string()
    };

    let t_res = execute_single_mysql(
        pool,
        &format!("SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_COMMENT FROM information_schema.TABLES WHERE {where_clause} ORDER BY TABLE_SCHEMA, TABLE_NAME;"),
    )
    .await;
    if t_res.is_error {
        return Err(t_res.status_message);
    }

    let c_res = execute_single_mysql(
        pool,
        &format!("SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, COLUMN_COMMENT FROM information_schema.COLUMNS WHERE {where_clause} ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION;"),
    )
    .await;

    let fk_res = execute_single_mysql(
        pool,
        &format!("SELECT TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE {where_clause} AND REFERENCED_TABLE_NAME IS NOT NULL;"),
    )
    .await;

    let mut cols_map: HashMap<String, Vec<ColumnMeta>> = HashMap::new();
    for r in c_res.rows.iter().cloned() {
        let sc = r.get(0).and_then(|x| x.clone()).unwrap_or_default();
        let tn = r.get(1).and_then(|x| x.clone()).unwrap_or_default();
        let cmt = r
            .get(7)
            .and_then(|x| x.clone())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        cols_map.entry(format!("{sc}.{tn}")).or_default().push(ColumnMeta {
            name: r.get(2).and_then(|x| x.clone()).unwrap_or_default(),
            data_type: r
                .get(3)
                .and_then(|x| x.clone())
                .unwrap_or_else(|| "varchar".to_string()),
            is_nullable: r.get(4).and_then(|x| x.as_deref()).unwrap_or("YES") == "YES",
            default_value: r.get(5).and_then(|x| x.clone()),
            is_primary_key: r.get(6).and_then(|x| x.as_deref()).unwrap_or("") == "PRI",
            logical_comment: cmt,
        });
    }

    let mut fk_map: HashMap<String, Vec<ForeignKeyMeta>> = HashMap::new();
    for r in fk_res.rows.iter().cloned() {
        let sc = r.get(0).and_then(|x| x.clone()).unwrap_or_default();
        let tn = r.get(1).and_then(|x| x.clone()).unwrap_or_default();
        fk_map
            .entry(format!("{sc}.{tn}"))
            .or_default()
            .push(ForeignKeyMeta {
                constraint_name: r.get(2).and_then(|x| x.clone()).unwrap_or_default(),
                source_column: r.get(3).and_then(|x| x.clone()).unwrap_or_default(),
                target_table: r.get(4).and_then(|x| x.clone()).unwrap_or_default(),
                target_column: r.get(5).and_then(|x| x.clone()).unwrap_or_default(),
            });
    }

    let mut tables = Vec::new();
    for r in t_res.rows.iter().cloned() {
        let sc = r.get(0).and_then(|x| x.clone()).unwrap_or_default();
        let Some(tn) = r.get(1).and_then(|x| x.clone()) else {
            continue;
        };
        let raw_type = r.get(2).and_then(|x| x.clone()).unwrap_or_default();
        let tp = if raw_type.to_uppercase().contains("VIEW") {
            "VIEW"
        } else {
            "TABLE"
        };
        let mut cmt = r
            .get(3)
            .and_then(|x| x.clone())
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if tp == "VIEW" && cmt.eq_ignore_ascii_case("VIEW") {
            cmt.clear();
        }
        if let Some(pos) = cmt.to_lowercase().find("; innodb free:") {
            cmt = cmt[..pos].trim().to_string();
        } else if cmt.to_lowercase().starts_with("innodb free:") {
            cmt.clear();
        }
        let key = format!("{sc}.{tn}");
        tables.push(TableMeta {
            schema: sc,
            name: tn,
            table_type: tp.to_string(),
            logical_comment: if cmt.is_empty() { None } else { Some(cmt) },
            columns: cols_map.remove(&key).unwrap_or_default(),
            foreign_keys: fk_map.remove(&key).unwrap_or_default(),
        });
    }

    Ok((schemas, active_schema, tables))
}

async fn fetch_pg_schema(pool: &PgPool) -> Result<(Vec<String>, String, Vec<TableMeta>), String> {
    let t_res = execute_single_pg(
        pool,
        "SELECT t.table_schema, t.table_name, t.table_type, obj_description(pgc.oid, 'pg_class') \
         FROM information_schema.tables t \
         LEFT JOIN pg_namespace nsp ON nsp.nspname = t.table_schema \
         LEFT JOIN pg_class pgc ON pgc.relname = t.table_name AND pgc.relnamespace = nsp.oid \
         WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema') \
         ORDER BY t.table_schema, t.table_name;",
    )
    .await;
    if t_res.is_error {
        return Err(t_res.status_message);
    }

    let c_res = execute_single_pg(
        pool,
        "SELECT c.table_schema, c.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default, col_description(pgc.oid, c.ordinal_position) \
         FROM information_schema.columns c \
         LEFT JOIN pg_namespace nsp ON nsp.nspname = c.table_schema \
         LEFT JOIN pg_class pgc ON pgc.relname = c.table_name AND pgc.relnamespace = nsp.oid \
         WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema') \
         ORDER BY c.table_schema, c.table_name, c.ordinal_position;",
    )
    .await;

    let pk_res = execute_single_pg(
        pool,
        "SELECT tc.table_schema, tc.table_name, kcu.column_name \
         FROM information_schema.table_constraints tc \
         JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
         WHERE tc.constraint_type = 'PRIMARY KEY';",
    )
    .await;

    let mut pk_set = HashSet::new();
    for r in pk_res.rows.iter().cloned() {
        let s = r.get(0).and_then(|x| x.as_deref()).unwrap_or("");
        let t = r.get(1).and_then(|x| x.as_deref()).unwrap_or("");
        let c = r.get(2).and_then(|x| x.as_deref()).unwrap_or("");
        pk_set.insert(format!("{s}.{t}.{c}"));
    }

    let mut cols_map: HashMap<String, Vec<ColumnMeta>> = HashMap::new();
    for r in c_res.rows.iter().cloned() {
        let s = r.get(0).and_then(|x| x.clone()).unwrap_or_else(|| "public".to_string());
        let t = r.get(1).and_then(|x| x.clone()).unwrap_or_default();
        let c = r.get(2).and_then(|x| x.clone()).unwrap_or_default();
        let pk = pk_set.contains(&format!("{s}.{t}.{c}"));
        cols_map.entry(format!("{s}.{t}")).or_default().push(ColumnMeta {
            name: c,
            data_type: r.get(3).and_then(|x| x.clone()).unwrap_or_else(|| "text".to_string()),
            is_nullable: r.get(4).and_then(|x| x.as_deref()).unwrap_or("YES") == "YES",
            default_value: r.get(5).and_then(|x| x.clone()),
            is_primary_key: pk,
            logical_comment: r
                .get(6)
                .and_then(|x| x.clone())
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
        });
    }

    let mut schemas = Vec::new();
    let mut seen = HashSet::new();
    let mut tables = Vec::new();
    for r in t_res.rows.iter().cloned() {
        let s = r.get(0).and_then(|x| x.clone()).unwrap_or_else(|| "public".to_string());
        let Some(t) = r.get(1).and_then(|x| x.clone()) else {
            continue;
        };
        if seen.insert(s.clone()) {
            schemas.push(s.clone());
        }
        let raw_type = r.get(2).and_then(|x| x.clone()).unwrap_or_default();
        let tp = if raw_type.to_uppercase().contains("VIEW") {
            "VIEW"
        } else {
            "TABLE"
        };
        let key = format!("{s}.{t}");
        tables.push(TableMeta {
            schema: s,
            name: t,
            table_type: tp.to_string(),
            logical_comment: r
                .get(3)
                .and_then(|x| x.clone())
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            columns: cols_map.remove(&key).unwrap_or_default(),
            foreign_keys: Vec::new(),
        });
    }
    if schemas.is_empty() {
        schemas.push("public".to_string());
    }
    Ok((schemas, "public".to_string(), tables))
}

fn fetch_sqlite_schema(conn: &SqliteConn) -> Result<(Vec<String>, String, Vec<TableMeta>), String> {
    let t_res = execute_single_sqlite(
        conn,
        "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name;",
        None,
    );
    if t_res.is_error {
        return Err(t_res.status_message);
    }
    let mut tables = Vec::new();
    for r in t_res.rows.iter().cloned() {
        let Some(name) = r.get(0).and_then(|x| x.clone()) else {
            continue;
        };
        let raw_type = r.get(1).and_then(|x| x.clone()).unwrap_or_default();
        let tp = if raw_type.eq_ignore_ascii_case("view") {
            "VIEW"
        } else {
            "TABLE"
        };
        let esc = name.replace('"', "\"\"");
        let col_res = execute_single_sqlite(conn, &format!("PRAGMA table_info(\"{esc}\");"), None);
        let mut columns = Vec::new();
        for cr in col_res.rows.iter().cloned() {
            columns.push(ColumnMeta {
                name: cr.get(1).and_then(|x| x.clone()).unwrap_or_default(),
                data_type: cr.get(2).and_then(|x| x.clone()).unwrap_or_else(|| "TEXT".to_string()),
                is_nullable: cr.get(3).and_then(|x| x.as_deref()).unwrap_or("0") == "0",
                default_value: cr.get(4).and_then(|x| x.clone()),
                is_primary_key: cr.get(5).and_then(|x| x.as_deref()).unwrap_or("0") != "0",
                logical_comment: None,
            });
        }
        let fk_res = execute_single_sqlite(conn, &format!("PRAGMA foreign_key_list(\"{esc}\");"), None);
        let mut fks = Vec::new();
        for fr in fk_res.rows.iter().cloned() {
            fks.push(ForeignKeyMeta {
                constraint_name: format!("fk_{}", fr.get(0).and_then(|x| x.as_deref()).unwrap_or("0")),
                source_column: fr.get(3).and_then(|x| x.clone()).unwrap_or_default(),
                target_table: fr.get(2).and_then(|x| x.clone()).unwrap_or_default(),
                target_column: fr.get(4).and_then(|x| x.clone()).unwrap_or_default(),
            });
        }
        tables.push(TableMeta {
            schema: "main".to_string(),
            name,
            table_type: tp.to_string(),
            logical_comment: None,
            columns,
            foreign_keys: fks,
        });
    }
    Ok((vec!["main".to_string()], "main".to_string(), tables))
}

/// Standalone connection test that never mutates `AppState::sessions` and immediately closes the connection and any temporary SSH tunnel.
pub async fn test_connection(profile: ConnectionProfile) -> Result<String, String> {
    let start = Instant::now();
    match profile.engine {
        DbEngine::Sqlite => {
            let path = if profile.sqlite_path.trim().is_empty() {
                ":memory:".to_string()
            } else {
                profile.sqlite_path.trim().to_string()
            };
            let conn = if path == ":memory:" {
                SqliteConn::open_in_memory().map_err(|e| format!("SQLite接続失敗: {e}"))?
            } else {
                SqliteConn::open(&path).map_err(|e| format!("SQLiteファイルを開けません: {e}"))?
            };
            let res = execute_single_sqlite(
                &conn,
                "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%';",
                None,
            );
            let cnt = res
                .rows
                .first()
                .and_then(|r| r.first())
                .and_then(|c| c.as_deref())
                .unwrap_or("0");
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            Ok(format!("接続成功 (SQLite / {cnt} テーブル確認 / {ms:.0} ms)"))
        }
        DbEngine::Mysql => {
            let orig_host = profile.host.trim();
            if orig_host.is_empty() {
                return Err("ホスト / IP を入力してください。".to_string());
            }
            let orig_port = if profile.port == 0 { 3306 } else { profile.port };
            let mut _tunnel: Option<SshTunnelGuard> = None;
            let (effective_host, effective_port) = if profile.use_ssh_tunnel {
                let g = SshTunnelGuard::start(
                    &profile.ssh_host,
                    profile.ssh_port,
                    &profile.ssh_user,
                    &profile.ssh_identity_file,
                    orig_host,
                    orig_port,
                )?;
                let lp = g.local_port;
                _tunnel = Some(g);
                ("127.0.0.1".to_string(), lp)
            } else {
                (orig_host.to_string(), orig_port)
            };
            let mut opts = MySqlConnectOptions::new()
                .host(&effective_host)
                .port(effective_port)
                .username(&profile.username)
                .password(&profile.password);
            if !profile.database.trim().is_empty() {
                opts = opts.database(profile.database.trim());
            }
            let opts = apply_mysql_tls(opts, &profile)?;
            let mut tls_plain = false;
            let mut conn = match tokio::time::timeout(
                Duration::from_secs(12),
                MySqlConnection::connect_with(&opts),
            )
            .await
            {
                Ok(Ok(c)) => c,
                Ok(Err(e)) => {
                    let is_tls_err = is_tls_error(&e.to_string());
                    if is_tls_err {
                        ensure_tls_fallback_allowed(&profile, "MySQL", &e.to_string())?;
                        tls_plain = true;
                        let plain_opts = opts.ssl_mode(MySqlSslMode::Disabled);
                        tokio::time::timeout(
                            Duration::from_secs(12),
                            MySqlConnection::connect_with(&plain_opts),
                        )
                        .await
                        .map_err(|_| "MySQL接続タイムアウト (12秒)".to_string())?
                        .map_err(|e2| format!("MySQL接続エラー (TLS非使用リトライ後): {e2}"))?
                    } else {
                        return Err(format!("MySQL接続エラー: {e}"));
                    }
                }
                Err(_) => return Err("MySQL接続タイムアウト (12秒)".to_string()),
            };
            let ver = execute_raw_mysql(&mut conn, "SELECT VERSION();", Some(1))
                .await
                .rows
                .first()
                .and_then(|r| r.first())
                .and_then(|c| c.clone())
                .unwrap_or_else(|| "MySQL".to_string());
            let _ = conn.close().await;
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            Ok(format!("接続成功 ({ver} / {ms:.0} ms){}", if tls_plain { " ※TLS に失敗したため暗号化なしで接続しました" } else { "" }))
        }
        DbEngine::Postgresql => {
            let orig_host = profile.host.trim();
            if orig_host.is_empty() {
                return Err("ホスト / IP を入力してください。".to_string());
            }
            let orig_port = if profile.port == 0 { 5432 } else { profile.port };
            let mut _tunnel: Option<SshTunnelGuard> = None;
            let (effective_host, effective_port) = if profile.use_ssh_tunnel {
                let g = SshTunnelGuard::start(
                    &profile.ssh_host,
                    profile.ssh_port,
                    &profile.ssh_user,
                    &profile.ssh_identity_file,
                    orig_host,
                    orig_port,
                )?;
                let lp = g.local_port;
                _tunnel = Some(g);
                ("127.0.0.1".to_string(), lp)
            } else {
                (orig_host.to_string(), orig_port)
            };
            let mut opts = PgConnectOptions::new()
                .host(&effective_host)
                .port(effective_port)
                .username(&profile.username)
                .password(&profile.password);
            if !profile.database.trim().is_empty() {
                opts = opts.database(profile.database.trim());
            }
            let opts = apply_pg_tls(opts, &profile)?;
            let mut tls_plain = false;
            let mut conn = match tokio::time::timeout(
                Duration::from_secs(12),
                PgConnection::connect_with(&opts),
            )
            .await
            {
                Ok(Ok(c)) => c,
                Ok(Err(e)) => {
                    let is_tls_err = is_tls_error(&e.to_string());
                    if is_tls_err {
                        ensure_tls_fallback_allowed(&profile, "PostgreSQL", &e.to_string())?;
                        tls_plain = true;
                        let plain_opts = opts.ssl_mode(PgSslMode::Disable);
                        tokio::time::timeout(
                            Duration::from_secs(12),
                            PgConnection::connect_with(&plain_opts),
                        )
                        .await
                        .map_err(|_| "PostgreSQL接続タイムアウト (12秒)".to_string())?
                        .map_err(|e2| format!("PostgreSQL接続エラー (TLS非使用リトライ後): {e2}"))?
                    } else {
                        return Err(format!("PostgreSQL接続エラー: {e}"));
                    }
                }
                Err(_) => return Err("PostgreSQL接続タイムアウト (12秒)".to_string()),
            };
            let ver = execute_raw_pg(&mut conn, "SHOW server_version;", Some(1))
                .await
                .rows
                .first()
                .and_then(|r| r.first())
                .and_then(|c| c.clone())
                .unwrap_or_else(|| "PostgreSQL".to_string());
            let _ = conn.close().await;
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            Ok(format!("接続成功 (PostgreSQL {ver} / {ms:.0} ms){}", if tls_plain { " ※TLS に失敗したため暗号化なしで接続しました" } else { "" }))
        }
    }
}

pub async fn connect_profile(
    state: &AppState,
    profile: ConnectionProfile,
) -> Result<SchemaSnapshot, String> {
    disconnect_profile(state, &profile.id).await;
    let mut tunnel: Option<SshTunnelGuard> = None;
    let effective_host;
    let effective_port;

    match profile.engine {
        DbEngine::Sqlite => {
            let path = if profile.sqlite_path.trim().is_empty() {
                ":memory:".to_string()
            } else {
                profile.sqlite_path.trim().to_string()
            };
            let conn = if path == ":memory:" {
                SqliteConn::open_in_memory().map_err(|e| format!("SQLite接続失敗: {e}"))?
            } else {
                SqliteConn::open(&path).map_err(|e| format!("SQLiteファイルを開けません: {e}"))?
            };
            if profile.is_read_only {
                let _ = conn.execute("PRAGMA query_only = ON;", []);
            }
            let (schemas, active, tables) = fetch_sqlite_schema(&conn)?;
            let (indexes, triggers) = fetch_sqlite_indexes_and_triggers(&conn);
            let session = Arc::new(AsyncMutex::new(ActiveSession {
                profile: profile.clone(),
                driver: DriverHandle::Sqlite(StdMutex::new(conn)),
                active_schema: active.clone(),
                available_schemas: schemas.clone(),
                mysql_opts: None,
                pg_opts: None,
                tab_mysql_conns: HashMap::new(),
                tab_pg_conns: HashMap::new(),
                tab_server_ids: HashMap::new(),
                tab_schemas: HashMap::new(),
                _tunnel: None,
                tls_disabled: false,
            }));
            state.sessions.lock().await.insert(profile.id.clone(), session);
            return Ok(SchemaSnapshot {
                profile_id: profile.id,
                active_schema: active,
                available_schemas: schemas,
                tables,
                indexes,
                triggers,
                is_read_only: profile.is_read_only,
                tls_disabled: false,
            });
        }
        DbEngine::Mysql => {
            let orig_host = profile.host.trim();
            if orig_host.is_empty() {
                return Err("ホスト / IP を入力してください。".to_string());
            }
            let orig_port = if profile.port == 0 { 3306 } else { profile.port };
            if profile.use_ssh_tunnel {
                let g = SshTunnelGuard::start(
                    &profile.ssh_host,
                    profile.ssh_port,
                    &profile.ssh_user,
                    &profile.ssh_identity_file,
                    orig_host,
                    orig_port,
                )?;
                effective_host = "127.0.0.1".to_string();
                effective_port = g.local_port;
                tunnel = Some(g);
            } else {
                effective_host = orig_host.to_string();
                effective_port = orig_port;
            }
            let mut opts = MySqlConnectOptions::new()
                .host(&effective_host)
                .port(effective_port)
                .username(&profile.username)
                .password(&profile.password);
            if !profile.database.trim().is_empty() {
                opts = opts.database(profile.database.trim());
            }
            let opts = apply_mysql_tls(opts, &profile)?;
            let mut tls_plain = false;
            let (pool, resolved_opts) = match MySqlPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(12))
                .connect_with(opts.clone())
                .await
            {
                Ok(p) => (p, opts),
                Err(e) => {
                    let is_tls_err = is_tls_error(&e.to_string());
                    if is_tls_err {
                        ensure_tls_fallback_allowed(&profile, "MySQL", &e.to_string())?;
                        tls_plain = true;
                        let plain_opts = opts.ssl_mode(MySqlSslMode::Disabled);
                        let p = MySqlPoolOptions::new()
                            .max_connections(1)
                            .acquire_timeout(Duration::from_secs(12))
                            .connect_with(plain_opts.clone())
                            .await
                            .map_err(|e2| format!("MySQL接続エラー (TLS非使用リトライ後): {e2}"))?;
                        (p, plain_opts)
                    } else {
                        return Err(format!("MySQL接続エラー: {e}"));
                    }
                }
            };

            let _ = sqlx::Executor::execute(&pool, "SET NAMES utf8mb4;").await;
            if profile.is_read_only {
                let _ = sqlx::Executor::execute(&pool, "SET SESSION TRANSACTION READ ONLY;").await;
            }
            let (schemas, active, tables) = fetch_mysql_schema(&pool, &profile.database).await?;
            let (indexes, triggers) = fetch_mysql_indexes_and_triggers(&pool, &active).await;
            let session = Arc::new(AsyncMutex::new(ActiveSession {
                profile: profile.clone(),
                driver: DriverHandle::Mysql(pool),
                active_schema: active.clone(),
                available_schemas: schemas.clone(),
                mysql_opts: Some(resolved_opts),
                pg_opts: None,
                tab_mysql_conns: HashMap::new(),
                tab_pg_conns: HashMap::new(),
                tab_server_ids: HashMap::new(),
                tab_schemas: HashMap::new(),
                _tunnel: tunnel,
                tls_disabled: tls_plain,
            }));
            state.sessions.lock().await.insert(profile.id.clone(), session);
            Ok(SchemaSnapshot {
                profile_id: profile.id,
                active_schema: active,
                available_schemas: schemas,
                tables,
                indexes,
                triggers,
                is_read_only: profile.is_read_only,
                tls_disabled: tls_plain,
            })
        }
        DbEngine::Postgresql => {
            let orig_host = profile.host.trim();
            if orig_host.is_empty() {
                return Err("ホスト / IP を入力してください。".to_string());
            }
            let orig_port = if profile.port == 0 { 5432 } else { profile.port };
            if profile.use_ssh_tunnel {
                let g = SshTunnelGuard::start(
                    &profile.ssh_host,
                    profile.ssh_port,
                    &profile.ssh_user,
                    &profile.ssh_identity_file,
                    orig_host,
                    orig_port,
                )?;
                effective_host = "127.0.0.1".to_string();
                effective_port = g.local_port;
                tunnel = Some(g);
            } else {
                effective_host = orig_host.to_string();
                effective_port = orig_port;
            }
            let mut opts = PgConnectOptions::new()
                .host(&effective_host)
                .port(effective_port)
                .username(&profile.username)
                .password(&profile.password);
            if !profile.database.trim().is_empty() {
                opts = opts.database(profile.database.trim());
            }
            let opts = apply_pg_tls(opts, &profile)?;
            let mut tls_plain = false;
            let (pool, resolved_opts) = match PgPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(12))
                .connect_with(opts.clone())
                .await
            {
                Ok(p) => (p, opts),
                Err(e) => {
                    let is_tls_err = is_tls_error(&e.to_string());
                    if is_tls_err {
                        ensure_tls_fallback_allowed(&profile, "PostgreSQL", &e.to_string())?;
                        tls_plain = true;
                        let plain_opts = opts.ssl_mode(PgSslMode::Disable);
                        let p = PgPoolOptions::new()
                            .max_connections(1)
                            .acquire_timeout(Duration::from_secs(12))
                            .connect_with(plain_opts.clone())
                            .await
                            .map_err(|e2| format!("PostgreSQL接続エラー (TLS非使用リトライ後): {e2}"))?;
                        (p, plain_opts)
                    } else {
                        return Err(format!("PostgreSQL接続エラー: {e}"));
                    }
                }
            };

            if profile.is_read_only {
                let _ = sqlx::Executor::execute(
                    &pool,
                    "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;",
                )
                .await;
            }
            let (schemas, active, tables) = fetch_pg_schema(&pool).await?;
            let (indexes, triggers) = fetch_pg_indexes_and_triggers(&pool).await;
            let session = Arc::new(AsyncMutex::new(ActiveSession {
                profile: profile.clone(),
                driver: DriverHandle::Postgres(pool),
                active_schema: active.clone(),
                available_schemas: schemas.clone(),
                mysql_opts: None,
                pg_opts: Some(resolved_opts),
                tab_mysql_conns: HashMap::new(),
                tab_pg_conns: HashMap::new(),
                tab_server_ids: HashMap::new(),
                tab_schemas: HashMap::new(),
                _tunnel: tunnel,
                tls_disabled: tls_plain,
            }));
            state.sessions.lock().await.insert(profile.id.clone(), session);
            Ok(SchemaSnapshot {
                profile_id: profile.id,
                active_schema: active,
                available_schemas: schemas,
                tables,
                indexes,
                triggers,
                is_read_only: profile.is_read_only,
                tls_disabled: tls_plain,
            })
        }
    }
}

pub async fn close_tab_connection(state: &AppState, profile_id: &str, tab_id: &str) {
    crate::result_store::release_tab(profile_id, tab_id);
    let arc = state.sessions.lock().await.get(profile_id).cloned();
    if let Some(arc) = arc {
        let (removed_mysql, removed_pg) = {
            let mut sess = arc.lock().await;
            (
                sess.tab_mysql_conns.remove(tab_id),
                sess.tab_pg_conns.remove(tab_id),
            )
        };
        {
            let mut sess = arc.lock().await;
            sess.tab_server_ids.retain(|_, t| t != tab_id);
            sess.tab_schemas.remove(tab_id);
        }
        if let Some(m) = removed_mysql {
            if let Ok(pinned) = Arc::try_unwrap(m) {
                let _ = pinned.into_inner().conn.close().await;
            }
        }
        if let Some(p) = removed_pg {
            if let Ok(pinned) = Arc::try_unwrap(p) {
                let _ = pinned.into_inner().conn.close().await;
            }
        }
    }
}

pub async fn disconnect_profile(state: &AppState, profile_id: &str) {
    crate::result_store::release_profile(profile_id);
    let removed = state.sessions.lock().await.remove(profile_id);
    if let Some(arc) = removed {
        let mut sess = arc.lock().await;
        // Cancel any in-flight SQL batch running on tabs belonging to this profile
        let tab_ids: Vec<String> = sess
            .tab_mysql_conns
            .keys()
            .chain(sess.tab_pg_conns.keys())
            .cloned()
            .collect();
        if !tab_ids.is_empty() {
            let cancels = state.sql_batch_cancels.lock().await;
            for tid in &tab_ids {
                if let Some(sig) = cancels.get(tid) {
                    sig.trigger();
                }
            }
        }
        let mysql_conns: Vec<_> = sess.tab_mysql_conns.drain().map(|(_, v)| v).collect();
        let pg_conns: Vec<_> = sess.tab_pg_conns.drain().map(|(_, v)| v).collect();
        for m in mysql_conns {
            if let Ok(pinned) = Arc::try_unwrap(m) {
                let _ = pinned.into_inner().conn.close().await;
            }
        }
        for p in pg_conns {
            if let Ok(pinned) = Arc::try_unwrap(p) {
                let _ = pinned.into_inner().conn.close().await;
            }
        }
        match &sess.driver {
            DriverHandle::Mysql(p) => p.close().await,
            DriverHandle::Postgres(p) => p.close().await,
            DriverHandle::Sqlite(_) => {}
        }
    }
}

pub async fn disconnect_all(state: &AppState) {
    let ids: Vec<String> = state.sessions.lock().await.keys().cloned().collect();
    for id in ids {
        disconnect_profile(state, &id).await;
    }
}

pub async fn refresh_schema(state: &AppState, profile_id: &str) -> Result<SchemaSnapshot, String> {
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let mut sess = arc.lock().await;
    let (schemas, active, tables, indexes, triggers) = match &sess.driver {
        DriverHandle::Mysql(p) => {
            let (s, a, t) = fetch_mysql_schema(p, &sess.active_schema).await?;
            let (ix, tr) = fetch_mysql_indexes_and_triggers(p, &a).await;
            (s, a, t, ix, tr)
        }
        DriverHandle::Postgres(p) => {
            let (s, a, t) = fetch_pg_schema(p).await?;
            let (ix, tr) = fetch_pg_indexes_and_triggers(p).await;
            (s, a, t, ix, tr)
        }
        DriverHandle::Sqlite(m) => {
            let guard = m.lock().map_err(|e| e.to_string())?;
            let (s, a, t) = fetch_sqlite_schema(&guard)?;
            let (ix, tr) = fetch_sqlite_indexes_and_triggers(&guard);
            (s, a, t, ix, tr)
        }
    };
    sess.available_schemas = schemas.clone();
    sess.active_schema = active.clone();
    Ok(SchemaSnapshot {
        profile_id: sess.profile.id.clone(),
        active_schema: active,
        available_schemas: schemas,
        tables,
        indexes,
        triggers,
        is_read_only: sess.profile.is_read_only,
        tls_disabled: sess.tls_disabled,
    })
}

async fn fetch_mysql_indexes_and_triggers(
    pool: &MySqlPool,
    active_schema: &str,
) -> (Vec<IndexMeta>, Vec<TriggerMeta>) {
    let mut indexes: Vec<IndexMeta> = Vec::new();
    let mut triggers: Vec<TriggerMeta> = Vec::new();

    let idx_sql = if active_schema.trim().is_empty() {
        "SELECT TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, NON_UNIQUE, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ',') 
         FROM information_schema.STATISTICS 
         WHERE TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys') 
         GROUP BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, NON_UNIQUE 
         ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME"
            .to_string()
    } else {
        format!(
            "SELECT TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, NON_UNIQUE, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ',') 
             FROM information_schema.STATISTICS 
             WHERE TABLE_SCHEMA = '{}' 
             GROUP BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, NON_UNIQUE 
             ORDER BY TABLE_NAME, INDEX_NAME",
            active_schema.replace('\'', "''")
        )
    };
    if let Ok(rows) = sqlx::query(&idx_sql).fetch_all(pool).await {
        for r in rows {
            let schema: String = r.try_get::<String, _>(0).unwrap_or_default();
            let table_name: String = r.try_get::<String, _>(1).unwrap_or_default();
            let name: String = r.try_get::<String, _>(2).unwrap_or_default();
            let non_unique: i64 = r.try_get::<i64, _>(3).unwrap_or(1);
            let cols_str: String = r.try_get::<String, _>(4).unwrap_or_default();
            let columns: Vec<String> = cols_str
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let is_unique = non_unique == 0;
            let ddl = format!(
                "CREATE {}INDEX `{}` ON `{}`.`{}` ({});",
                if is_unique { "UNIQUE " } else { "" },
                name,
                schema,
                table_name,
                columns.iter().map(|c| format!("`{c}`")).collect::<Vec<_>>().join(", ")
            );
            indexes.push(IndexMeta {
                schema,
                table_name,
                name,
                columns,
                is_unique,
                ddl,
            });
        }
    }

    let trg_sql = if active_schema.trim().is_empty() {
        "SELECT TRIGGER_SCHEMA, EVENT_OBJECT_TABLE, TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT 
         FROM information_schema.TRIGGERS 
         WHERE TRIGGER_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys') 
         ORDER BY TRIGGER_SCHEMA, EVENT_OBJECT_TABLE, TRIGGER_NAME"
            .to_string()
    } else {
        format!(
            "SELECT TRIGGER_SCHEMA, EVENT_OBJECT_TABLE, TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT 
             FROM information_schema.TRIGGERS 
             WHERE TRIGGER_SCHEMA = '{}' 
             ORDER BY EVENT_OBJECT_TABLE, TRIGGER_NAME",
            active_schema.replace('\'', "''")
        )
    };
    if let Ok(rows) = sqlx::query(&trg_sql).fetch_all(pool).await {
        for r in rows {
            let schema: String = r.try_get::<String, _>(0).unwrap_or_default();
            let table_name: String = r.try_get::<String, _>(1).unwrap_or_default();
            let name: String = r.try_get::<String, _>(2).unwrap_or_default();
            let timing: String = r.try_get::<String, _>(3).unwrap_or_default();
            let event: String = r.try_get::<String, _>(4).unwrap_or_default();
            let body: String = r.try_get::<String, _>(5).unwrap_or_default();
            let ddl = format!(
                "CREATE TRIGGER `{}` {} {} ON `{}` FOR EACH ROW\n{};",
                name, timing, event, table_name, body
            );
            triggers.push(TriggerMeta {
                schema,
                table_name,
                name,
                timing,
                event,
                ddl,
            });
        }
    }

    (indexes, triggers)
}

async fn fetch_pg_indexes_and_triggers(pool: &PgPool) -> (Vec<IndexMeta>, Vec<TriggerMeta>) {
    let mut indexes: Vec<IndexMeta> = Vec::new();
    let mut triggers: Vec<TriggerMeta> = Vec::new();

    let idx_sql = "SELECT schemaname, tablename, indexname, indexdef 
                   FROM pg_indexes 
                   WHERE schemaname NOT IN ('pg_catalog','information_schema') 
                   ORDER BY schemaname, tablename, indexname";
    if let Ok(rows) = sqlx::query(idx_sql).fetch_all(pool).await {
        for r in rows {
            let schema: String = r.try_get::<String, _>(0).unwrap_or_default();
            let table_name: String = r.try_get::<String, _>(1).unwrap_or_default();
            let name: String = r.try_get::<String, _>(2).unwrap_or_default();
            let ddl: String = r.try_get::<String, _>(3).unwrap_or_default();
            let is_unique = ddl.to_uppercase().contains("UNIQUE INDEX");
            let cols = ddl
                .rfind('(')
                .and_then(|s| ddl[s + 1..].find(')').map(|e| ddl[s + 1..s + 1 + e].to_string()))
                .unwrap_or_default()
                .split(',')
                .map(|c| c.trim().to_string())
                .filter(|c| !c.is_empty())
                .collect();
            indexes.push(IndexMeta {
                schema,
                table_name,
                name,
                columns: cols,
                is_unique,
                ddl,
            });
        }
    }

    let trg_sql = "SELECT trigger_schema, event_object_table, trigger_name, action_timing, event_manipulation, action_statement 
                   FROM information_schema.triggers 
                   WHERE trigger_schema NOT IN ('pg_catalog','information_schema') 
                   ORDER BY trigger_schema, event_object_table, trigger_name";
    if let Ok(rows) = sqlx::query(trg_sql).fetch_all(pool).await {
        for r in rows {
            let schema: String = r.try_get::<String, _>(0).unwrap_or_default();
            let table_name: String = r.try_get::<String, _>(1).unwrap_or_default();
            let name: String = r.try_get::<String, _>(2).unwrap_or_default();
            let timing: String = r.try_get::<String, _>(3).unwrap_or_default();
            let event: String = r.try_get::<String, _>(4).unwrap_or_default();
            let stmt: String = r.try_get::<String, _>(5).unwrap_or_default();
            let ddl = format!(
                "CREATE TRIGGER {} {} {} ON {}.{} {};",
                name, timing, event, schema, table_name, stmt
            );
            triggers.push(TriggerMeta {
                schema,
                table_name,
                name,
                timing,
                event,
                ddl,
            });
        }
    }

    (indexes, triggers)
}

fn fetch_sqlite_indexes_and_triggers(conn: &SqliteConn) -> (Vec<IndexMeta>, Vec<TriggerMeta>) {
    let mut indexes: Vec<IndexMeta> = Vec::new();
    let mut triggers: Vec<TriggerMeta> = Vec::new();

    if let Ok(mut stmt) = conn.prepare(
        "SELECT name, tbl_name, COALESCE(sql, '') FROM sqlite_master WHERE type = 'index' ORDER BY tbl_name, name",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        }) {
            for item in rows.flatten() {
                let (name, table_name, ddl) = item;
                let is_unique = ddl.to_uppercase().contains("UNIQUE");
                let mut cols: Vec<String> = Vec::new();
                if let Ok(mut info) = conn.prepare(&format!("PRAGMA index_info('{}')", name.replace('\'', "''"))) {
                    if let Ok(c_rows) = info.query_map([], |cr| cr.get::<_, String>(2)) {
                        for c in c_rows.flatten() {
                            cols.push(c);
                        }
                    }
                }
                indexes.push(IndexMeta {
                    schema: "main".to_string(),
                    table_name,
                    name,
                    columns: cols,
                    is_unique,
                    ddl,
                });
            }
        }
    }

    if let Ok(mut stmt) = conn.prepare(
        "SELECT name, tbl_name, COALESCE(sql, '') FROM sqlite_master WHERE type = 'trigger' ORDER BY tbl_name, name",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        }) {
            for item in rows.flatten() {
                let (name, table_name, ddl) = item;
                let up = ddl.to_uppercase();
                let timing = if up.contains("BEFORE") {
                    "BEFORE"
                } else if up.contains("INSTEAD OF") {
                    "INSTEAD OF"
                } else {
                    "AFTER"
                }
                .to_string();
                let event = if up.contains("DELETE") {
                    "DELETE"
                } else if up.contains("UPDATE") {
                    "UPDATE"
                } else {
                    "INSERT"
                }
                .to_string();
                triggers.push(TriggerMeta {
                    schema: "main".to_string(),
                    table_name,
                    name,
                    timing,
                    event,
                    ddl,
                });
            }
        }
    }

    (indexes, triggers)
}

pub async fn switch_schema(
    state: &AppState,
    profile_id: &str,
    schema_name: &str,
) -> Result<String, String> {
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let (mysql_tabs, pg_tabs) = {
        let mut sess = arc.lock().await;
        match &sess.driver {
            DriverHandle::Mysql(p) => {
                let esc = schema_name.replace('`', "``");
                let use_sql = format!("USE `{esc}`;");
                sqlx::Executor::execute(p, use_sql.as_str())
                    .await
                    .map_err(|e| format!("スキーマ切替エラー: {e}"))?;
            }
            DriverHandle::Postgres(p) => {
                let esc = schema_name.replace('"', "\"\"");
                let sp_sql = format!("SET search_path TO \"{esc}\";");
                sqlx::Executor::execute(p, sp_sql.as_str())
                    .await
                    .map_err(|e| format!("スキーマ切替エラー: {e}"))?;
            }
            DriverHandle::Sqlite(_) => {}
        }
        sess.active_schema = schema_name.to_string();
        sess.tab_schemas.clear();
        (
            sess.tab_mysql_conns.values().cloned().collect::<Vec<_>>(),
            sess.tab_pg_conns.values().cloned().collect::<Vec<_>>(),
        )
    };
    if !mysql_tabs.is_empty() {
        let esc = schema_name.replace('`', "``");
        let use_sql = format!("USE `{esc}`;");
        for m_arc in mysql_tabs {
            if let Ok(mut guard) = tokio::time::timeout(Duration::from_secs(2), m_arc.lock()).await
            {
                let _ = sqlx::Executor::execute(&mut guard.conn, use_sql.as_str()).await;
            }
        }
    }
    if !pg_tabs.is_empty() {
        let esc = schema_name.replace('"', "\"\"");
        let sp_sql = format!("SET search_path TO \"{esc}\";");
        for p_arc in pg_tabs {
            if let Ok(mut guard) = tokio::time::timeout(Duration::from_secs(2), p_arc.lock()).await
            {
                let _ = sqlx::Executor::execute(&mut guard.conn, sp_sql.as_str()).await;
            }
        }
    }
    Ok(schema_name.to_string())
}

pub async fn set_session_read_only(
    state: &AppState,
    profile_id: &str,
    is_read_only: bool,
) -> Result<bool, String> {
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let (mysql_tabs, pg_tabs) = {
        let sess = arc.lock().await;
        (
            sess.tab_mysql_conns.values().cloned().collect::<Vec<_>>(),
            sess.tab_pg_conns.values().cloned().collect::<Vec<_>>(),
        )
    };
    if !mysql_tabs.is_empty() {
        let stmt = if is_read_only {
            "SET SESSION TRANSACTION READ ONLY;"
        } else {
            "SET SESSION TRANSACTION READ WRITE;"
        };
        for m_arc in &mysql_tabs {
            let mut guard = tokio::time::timeout(Duration::from_secs(2), m_arc.lock())
                .await
                .map_err(|_| "SQL実行中のタブがあるため保護ロックを切り替えられません。完了後に再度お試しください。".to_string())?;
            if let Err(e) = sqlx::Executor::execute(&mut guard.conn, stmt).await {
                let msg = e.to_string();
                if msg.contains("1568") || msg.to_lowercase().contains("transaction in progress") {
                    return Err("トランザクション進行中のタブがあるため保護ロックを切り替えられません。COMMIT または ROLLBACK してから再度お試しください。".to_string());
                }
                return Err(format!("保護ロック切替エラー (MySQL): {msg}"));
            }
        }
    }
    if !pg_tabs.is_empty() {
        let stmt = if is_read_only {
            "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;"
        } else {
            "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE;"
        };
        for p_arc in &pg_tabs {
            let mut guard = tokio::time::timeout(Duration::from_secs(2), p_arc.lock())
                .await
                .map_err(|_| "SQL実行中のタブがあるため保護ロックを切り替えられません。完了後に再度お試しください。".to_string())?;
            if let Err(e) = sqlx::Executor::execute(&mut guard.conn, stmt).await {
                return Err(format!("保護ロック切替エラー (PostgreSQL): {e}"));
            }
        }
    }

    let mut sess = arc.lock().await;
    match &sess.driver {
        DriverHandle::Mysql(p) => {
            let stmt = if is_read_only {
                "SET SESSION TRANSACTION READ ONLY;"
            } else {
                "SET SESSION TRANSACTION READ WRITE;"
            };
            sqlx::Executor::execute(p, stmt)
                .await
                .map_err(|e| format!("保護ロック切替エラー (MySQL): {e}"))?;
        }
        DriverHandle::Postgres(p) => {
            let stmt = if is_read_only {
                "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;"
            } else {
                "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE;"
            };
            sqlx::Executor::execute(p, stmt)
                .await
                .map_err(|e| format!("保護ロック切替エラー (PostgreSQL): {e}"))?;
        }
        DriverHandle::Sqlite(m) => {
            let guard = m.lock().map_err(|e| format!("SQLiteロックエラー: {e}"))?;
            let stmt = if is_read_only {
                "PRAGMA query_only = ON;"
            } else {
                "PRAGMA query_only = OFF;"
            };
            guard
                .execute(stmt, [])
                .map_err(|e| format!("保護ロック切替エラー (SQLite): {e}"))?;
        }
    }
    sess.profile.is_read_only = is_read_only;
    Ok(is_read_only)
}

pub async fn fetch_table_ddl(
    state: &AppState,
    profile_id: &str,
    schema: &str,
    table_name: &str,
) -> Result<String, String> {
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let sess = arc.lock().await;
    match &sess.driver {
        DriverHandle::Mysql(p) => {
            let q = if schema.is_empty() {
                format!("SHOW CREATE TABLE `{}`;", table_name.replace('`', "``"))
            } else {
                format!(
                    "SHOW CREATE TABLE `{}`.`{}`;",
                    schema.replace('`', "``"),
                    table_name.replace('`', "``")
                )
            };
            let res = execute_single_mysql(p, &q).await;
            if let Some(row) = res.rows.first() {
                if let Some(Some(ddl)) = row.get(1) {
                    return Ok(ddl.clone());
                }
            }
            Ok(format!("-- DDLを取得できませんでした: {schema}.{table_name}"))
        }
        DriverHandle::Sqlite(m) => {
            let guard = m.lock().map_err(|e| e.to_string())?;
            let esc = table_name.replace('\'', "''");
            let res = execute_single_sqlite(
                &guard,
                &format!("SELECT sql FROM sqlite_master WHERE name = '{esc}' LIMIT 1;"),
                None,
            );
            if let Some(row) = res.rows.first() {
                if let Some(Some(ddl)) = row.first() {
                    return Ok(ddl.clone());
                }
            }
            Ok(format!("-- DDLなし: {table_name}"))
        }
        DriverHandle::Postgres(p) => Ok(build_pg_table_ddl(p, schema, table_name).await),
    }
}

async fn build_pg_table_ddl(pool: &PgPool, schema: &str, table_name: &str) -> String {
    let sc = if schema.trim().is_empty() { "public" } else { schema.trim() };
    let esc_sc = sc.replace('\'', "''");
    let esc_tn = table_name.replace('\'', "''");
    let q_ident = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
    let fq = format!("{}.{}", q_ident(sc), q_ident(table_name));

    let col_res = execute_single_pg(
        pool,
        &format!(
            "SELECT column_name, udt_name, character_maximum_length, numeric_precision, numeric_scale, is_nullable, column_default \
             FROM information_schema.columns \
             WHERE table_schema = '{esc_sc}' AND table_name = '{esc_tn}' \
             ORDER BY ordinal_position;"
        ),
    )
    .await;
    if col_res.is_error || col_res.rows.is_empty() {
        return format!("-- DDLを取得できませんでした: {sc}.{table_name}");
    }

    let pk_res = execute_single_pg(
        pool,
        &format!(
            "SELECT kcu.column_name \
             FROM information_schema.table_constraints tc \
             JOIN information_schema.key_column_usage kcu \
               ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
             WHERE tc.constraint_type = 'PRIMARY KEY' \
               AND tc.table_schema = '{esc_sc}' AND tc.table_name = '{esc_tn}' \
             ORDER BY kcu.ordinal_position;"
        ),
    )
    .await;
    let pk_cols: Vec<String> = pk_res
        .rows
        .iter()
        .filter_map(|r| r.first().and_then(|c| c.clone()))
        .collect();

    let mut defs: Vec<String> = Vec::new();
    for r in col_res.rows.iter() {
        let col_name = r.get(0).and_then(|x| x.as_deref()).unwrap_or("");
        let udt = r.get(1).and_then(|x| x.as_deref()).unwrap_or("text");
        let char_len = r.get(2).and_then(|x| x.as_deref());
        let num_prec = r.get(3).and_then(|x| x.as_deref());
        let num_scale = r.get(4).and_then(|x| x.as_deref());
        let nullable = r.get(5).and_then(|x| x.as_deref()).unwrap_or("YES") == "YES";
        let default_val = r.get(6).and_then(|x| x.as_deref());

        let mut dtype = match udt {
            "int2" => "smallint".to_string(),
            "int4" => "integer".to_string(),
            "int8" => "bigint".to_string(),
            "float4" => "real".to_string(),
            "float8" => "double precision".to_string(),
            "bool" => "boolean".to_string(),
            "varchar" => match char_len {
                Some(l) => format!("varchar({l})"),
                None => "varchar".to_string(),
            },
            "bpchar" => match char_len {
                Some(l) => format!("char({l})"),
                None => "char".to_string(),
            },
            "numeric" => match (num_prec, num_scale) {
                (Some(p), Some(s)) => format!("numeric({p},{s})"),
                (Some(p), None) => format!("numeric({p})"),
                _ => "numeric".to_string(),
            },
            other => other.to_string(),
        };
        if !nullable {
            dtype.push_str(" NOT NULL");
        }
        if let Some(def) = default_val {
            if !def.trim().is_empty() {
                dtype.push_str(&format!(" DEFAULT {def}"));
            }
        }
        defs.push(format!("    {} {}", q_ident(col_name), dtype));
    }
    if !pk_cols.is_empty() {
        let pk_list = pk_cols.iter().map(|c| q_ident(c)).collect::<Vec<_>>().join(", ");
        defs.push(format!("    PRIMARY KEY ({pk_list})"));
    }
    format!("CREATE TABLE {fq} (\n{}\n);", defs.join(",\n"))
}

fn blocked_result(msg: &str) -> QueryResult {
    QueryResult {
        columns: Vec::new(),
        rows: Vec::new().into(),
        affected_rows: None,
        status_message: msg.to_string(),
        execution_time_ms: 0.0,
        is_error: true,
        truncated: false,
        column_types: Vec::new(),
    }
}

const RO_TX_RESET_OK: &str = "\n※ 保護ロックは OFF ですが、このタブの接続が読み取り専用になっていました（以前に SET SESSION TRANSACTION READ ONLY などを実行した可能性があります）。接続を読み書き可能に戻したので、もう一度実行してください。";
const RO_TX_RESET_NG: &str = "\n※ 保護ロックは OFF ですが、このタブの接続が読み取り専用トランザクション中です（START TRANSACTION READ ONLY など）。ROLLBACK または COMMIT でトランザクションを終えてから再実行してください。解消しない場合はタブを閉じて開き直すか、再接続してください。";

/// タブ固定の MySQL 接続で 1 文を実行する。保護ロックの状態 (`lock_on`) と接続の実状態を一致させる:
/// - ロック OFF でセッションを読み取り専用にする SQL はブロックする
/// - ロック OFF なのに「READ ONLY transaction」エラーが出たら、接続を READ WRITE に戻して案内を付ける
pub(crate) async fn run_pinned_mysql_statement(
    pinned: &mut PinnedMysqlConn,
    sql: &str,
    max_rows: Option<usize>,
    lock_on: bool,
) -> QueryResult {
    if !lock_on && detect_session_read_only_change(sql, &DbEngine::Mysql) == Some(true) {
        return blocked_result(SESSION_READ_ONLY_VIA_SQL_BLOCKED);
    }
    let mut r = execute_raw_mysql(&mut pinned.conn, sql, max_rows).await;
    if !r.is_error {
        update_tx_state_from_sql(sql, &mut pinned.in_transaction);
    } else if !lock_on && is_read_only_transaction_error(&r.status_message) {
        // READ ONLY で始めたトランザクション中はセッション設定を変えても解消しないので、終了を案内する
        let reset_ok = !pinned.in_transaction
            && sqlx::Executor::execute(
                &mut pinned.conn,
                session_read_only_sql(&DbEngine::Mysql, false),
            )
            .await
            .is_ok();
        r.status_message
            .push_str(if reset_ok { RO_TX_RESET_OK } else { RO_TX_RESET_NG });
    }
    r
}

/// PostgreSQL 版。挙動は [`run_pinned_mysql_statement`] と同じ。
pub(crate) async fn run_pinned_pg_statement(
    pinned: &mut PinnedPgConn,
    sql: &str,
    max_rows: Option<usize>,
    lock_on: bool,
) -> QueryResult {
    if !lock_on && detect_session_read_only_change(sql, &DbEngine::Postgresql) == Some(true) {
        return blocked_result(SESSION_READ_ONLY_VIA_SQL_BLOCKED);
    }
    let mut r = execute_raw_pg(&mut pinned.conn, sql, max_rows).await;
    if !r.is_error {
        update_tx_state_from_sql(sql, &mut pinned.in_transaction);
    } else if !lock_on && is_read_only_transaction_error(&r.status_message) {
        // READ ONLY で始めたトランザクション中はセッション設定を変えても解消しないので、終了を案内する
        let reset_ok = !pinned.in_transaction
            && sqlx::Executor::execute(
                &mut pinned.conn,
                session_read_only_sql(&DbEngine::Postgresql, false),
            )
            .await
            .is_ok();
        r.status_message
            .push_str(if reset_ok { RO_TX_RESET_OK } else { RO_TX_RESET_NG });
    }
    r
}

async fn open_fresh_tab_mysql_conn(
    opts: &MySqlConnectOptions,
    active_schema: &str,
    is_ro: bool,
) -> Result<MySqlConnection, String> {
    let mut conn = MySqlConnection::connect_with(opts)
        .await
        .map_err(|e| format!("接続が切断されました (MySQL再接続失敗): {e}"))?;
    let _ = sqlx::Executor::execute(&mut conn, "SET NAMES utf8mb4;").await;
    if !active_schema.trim().is_empty() {
        let esc = active_schema.replace('`', "``");
        let use_sql = format!("USE `{esc}`;");
        let _ = sqlx::Executor::execute(&mut conn, use_sql.as_str()).await;
    }
    // 保護ロックの状態をタブ接続に明示的に反映する。OFF のときも READ WRITE を明示し、
    // サーバー側の既定値 (transaction_read_only = ON など) に引きずられないようにする。
    let _ = sqlx::Executor::execute(&mut conn, session_read_only_sql(&DbEngine::Mysql, is_ro)).await;
    Ok(conn)
}

/// タブ接続のサーバー側ID。取れなくても実行には影響しないので None で続ける。
async fn mysql_connection_id(conn: &mut MySqlConnection) -> Option<i64> {
    let row = sqlx::Executor::fetch_one(&mut *conn, "SELECT CONNECTION_ID()").await.ok()?;
    mysql_cell_to_string(&row, 0)?.parse().ok()
}

async fn pg_backend_pid(conn: &mut PgConnection) -> Option<i64> {
    let row = sqlx::Executor::fetch_one(&mut *conn, "SELECT pg_backend_pid()").await.ok()?;
    row.try_get::<i32, _>(0).ok().map(i64::from)
}

async fn remember_tab_server_id(sess_arc: &Arc<AsyncMutex<ActiveSession>>, tab_id: &str, id: Option<i64>) {
    let mut sess = sess_arc.lock().await;
    // つなぎ直した接続は、接続の既定の DB に戻っている
    sess.tab_schemas.remove(tab_id);
    if let Some(id) = id {
        sess.tab_server_ids.retain(|_, t| t != tab_id);
        sess.tab_server_ids.insert(id, tab_id.to_string());
    }
}

pub(crate) async fn get_or_open_tab_mysql(
    sess_arc: &Arc<AsyncMutex<ActiveSession>>,
    tab_id: &str,
) -> Result<Arc<AsyncMutex<PinnedMysqlConn>>, String> {
    let (existing, opts, active_schema, is_ro) = {
        let sess = sess_arc.lock().await;
        (
            sess.tab_mysql_conns.get(tab_id).cloned(),
            sess.mysql_opts.clone(),
            sess.active_schema.clone(),
            sess.profile.is_read_only,
        )
    };
    let opts = opts.ok_or_else(|| "MySQL接続設定が見つかりません。".to_string())?;
    if let Some(conn_arc) = existing {
        let mut guard = conn_arc.lock().await;
        let alive = tokio::time::timeout(Duration::from_secs(3), guard.conn.ping())
            .await
            .map(|r| r.is_ok())
            .unwrap_or(false);
        if alive {
            drop(guard);
            return Ok(conn_arc);
        }
        // Connection dropped while idle: transparently re-open on the same tab
        let mut fresh = open_fresh_tab_mysql_conn(&opts, &active_schema, is_ro).await?;
        let server_id = mysql_connection_id(&mut fresh).await;
        guard.conn = fresh;
        guard.in_transaction = false;
        drop(guard);
        remember_tab_server_id(sess_arc, tab_id, server_id).await;
        return Ok(conn_arc);
    }
    let mut conn = open_fresh_tab_mysql_conn(&opts, &active_schema, is_ro).await?;
    let server_id = mysql_connection_id(&mut conn).await;
    remember_tab_server_id(sess_arc, tab_id, server_id).await;
    let conn_arc = Arc::new(AsyncMutex::new(PinnedMysqlConn {
        conn,
        in_transaction: false,
    }));
    sess_arc
        .lock()
        .await
        .tab_mysql_conns
        .insert(tab_id.to_string(), conn_arc.clone());
    Ok(conn_arc)
}

async fn open_fresh_tab_pg_conn(
    opts: &PgConnectOptions,
    active_schema: &str,
    is_ro: bool,
) -> Result<PgConnection, String> {
    let mut conn = PgConnection::connect_with(opts)
        .await
        .map_err(|e| format!("接続が切断されました (PostgreSQL再接続失敗): {e}"))?;
    if !active_schema.trim().is_empty() {
        let esc = active_schema.replace('"', "\"\"");
        let sp_sql = format!("SET search_path TO \"{esc}\";");
        let _ = sqlx::Executor::execute(&mut conn, sp_sql.as_str()).await;
    }
    let _ = sqlx::Executor::execute(
        &mut conn,
        session_read_only_sql(&DbEngine::Postgresql, is_ro),
    )
    .await;
    Ok(conn)
}

pub(crate) async fn get_or_open_tab_pg(
    sess_arc: &Arc<AsyncMutex<ActiveSession>>,
    tab_id: &str,
) -> Result<Arc<AsyncMutex<PinnedPgConn>>, String> {
    let (existing, opts, active_schema, is_ro) = {
        let sess = sess_arc.lock().await;
        (
            sess.tab_pg_conns.get(tab_id).cloned(),
            sess.pg_opts.clone(),
            sess.active_schema.clone(),
            sess.profile.is_read_only,
        )
    };
    let opts = opts.ok_or_else(|| "PostgreSQL接続設定が見つかりません。".to_string())?;
    if let Some(conn_arc) = existing {
        let mut guard = conn_arc.lock().await;
        let alive = tokio::time::timeout(Duration::from_secs(3), guard.conn.ping())
            .await
            .map(|r| r.is_ok())
            .unwrap_or(false);
        if alive {
            drop(guard);
            return Ok(conn_arc);
        }
        let mut fresh = open_fresh_tab_pg_conn(&opts, &active_schema, is_ro).await?;
        let server_id = pg_backend_pid(&mut fresh).await;
        guard.conn = fresh;
        guard.in_transaction = false;
        drop(guard);
        remember_tab_server_id(sess_arc, tab_id, server_id).await;
        return Ok(conn_arc);
    }
    let mut conn = open_fresh_tab_pg_conn(&opts, &active_schema, is_ro).await?;
    let server_id = pg_backend_pid(&mut conn).await;
    remember_tab_server_id(sess_arc, tab_id, server_id).await;
    let conn_arc = Arc::new(AsyncMutex::new(PinnedPgConn {
        conn,
        in_transaction: false,
    }));
    sess_arc
        .lock()
        .await
        .tab_pg_conns
        .insert(tab_id.to_string(), conn_arc.clone());
    Ok(conn_arc)
}

/// Authoritatively probe whether a MySQL / MariaDB connection currently has an active transaction.
/// - MySQL 8.0 / 8.4+: `performance_schema.events_transactions_current` with `PS_CURRENT_THREAD_ID()`.
/// - MariaDB fallback: `SELECT @@in_transaction;`.
/// - Returns `None` (unknown) if both probes error so we never falsely report closed.
async fn probe_mysql_transaction_state(conn: &mut MySqlConnection) -> Option<bool> {
    if let Ok(rows) = sqlx::Executor::fetch_all(
        &mut *conn,
        "SELECT COUNT(*) FROM performance_schema.events_transactions_current WHERE THREAD_ID = PS_CURRENT_THREAD_ID() AND STATE = 'ACTIVE';",
    )
    .await
    {
        if let Some(row) = rows.first() {
            if let Some(val) = mysql_cell_to_string(row, 0) {
                if let Ok(cnt) = val.trim().parse::<i64>() {
                    return Some(cnt > 0);
                }
            }
        }
    }
    if let Ok(rows) = sqlx::Executor::fetch_all(&mut *conn, "SELECT @@in_transaction;").await {
        if let Some(row) = rows.first() {
            if let Some(val) = mysql_cell_to_string(row, 0) {
                let t = val.trim();
                if t == "1" || t.eq_ignore_ascii_case("true") {
                    return Some(true);
                }
                if t == "0" || t.eq_ignore_ascii_case("false") {
                    return Some(false);
                }
            }
        }
    }
    None
}

async fn probe_pg_transaction_state(
    conn: &mut PgConnection,
    heuristic_in_tx: bool,
) -> Option<bool> {
    match sqlx::Executor::fetch_all(&mut *conn, "SELECT txid_current_if_assigned() IS NOT NULL;").await {
        Ok(rows) => {
            if let Some(row) = rows.first() {
                if let Some(val) = pg_cell_to_string(row, 0) {
                    if val.eq_ignore_ascii_case("true") {
                        return Some(true);
                    }
                    if val.eq_ignore_ascii_case("false") {
                        return Some(heuristic_in_tx);
                    }
                }
            }
            Some(heuristic_in_tx)
        }
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("25P02") || msg.to_lowercase().contains("current transaction is aborted") {
                Some(true)
            } else {
                None
            }
        }
    }
}

/// タイムアウトの待ち。None なら永遠に終わらない（select! の分岐を無効にするため）
async fn sleep_or_forever(d: Option<Duration>) {
    match d {
        Some(d) => tokio::time::sleep(d).await,
        None => std::future::pending::<()>().await,
    }
}

pub async fn execute_sql_batch(
    app: &AppHandle,
    state: &AppState,
    profile_id: &str,
    tab_id: &str,
    full_text: &str,
    selected_start: Option<usize>,
    selected_end: Option<usize>,
    mode: &str,
    stop_on_error: bool,
    rollback_on_error: bool,
    max_rows: Option<usize>,
    statement_timeout: Option<Duration>,
) -> Result<BatchExecutionResponse, String> {
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。接続先を選んでから実行してください。".to_string())?;

    let (profile_name, engine, is_read_only) = {
        let sess = arc.lock().await;
        (
            sess.profile.name.clone(),
            sess.profile.engine.clone(),
            sess.profile.is_read_only,
        )
    };

    let spans = resolve_target_spans(full_text, selected_start, selected_end, mode, &engine);

    if spans.is_empty() {
        return Err("実行対象のSQL文がありません。".to_string());
    }

    let cancel_sig = Arc::new(SqlCancelSignal::new());
    state
        .sql_batch_cancels
        .lock()
        .await
        .insert(tab_id.to_string(), cancel_sig.clone());

    let total_count = spans.len();
    let mut items = Vec::with_capacity(total_count);
    let mut completed_logs: Vec<String> = Vec::new();
    let mut total_ms = 0.0;
    let mut first_error: Option<SqlErrorLocation> = None;
    let mut stopped_at_index: Option<usize> = None;
    let mut in_transaction = false;
    let mut transaction_state = "closed".to_string();
    let mut auto_rolled_back = false;
    let mut aborted = false;
    let mut dropped_pinned_on_cancel = false;
    let mut timed_out = false;

    // Acquire tab-pinned connection for MySQL / PostgreSQL so temporary tables, @vars, autocommit, and transactions persist across runs
    let pinned_mysql = if engine == DbEngine::Mysql {
        Some(get_or_open_tab_mysql(&arc, tab_id).await?)
    } else {
        None
    };
    let pinned_pg = if engine == DbEngine::Postgresql {
        Some(get_or_open_tab_pg(&arc, tab_id).await?)
    } else {
        None
    };

    // 履歴に残す DB 名。タブで USE などを流していればその DB、そうでなければ接続の既定の DB
    let mut schema = {
        let sess = arc.lock().await;
        sess.tab_schemas.get(tab_id).cloned().unwrap_or_else(|| sess.active_schema.clone())
    };
    // 文ごとに書くと、多くの文を流したときに遅くなるので、1 秒ごとにまとめて書く
    let mut history: Vec<HistoryEntry> = Vec::new();
    let mut history_flushed = Instant::now();

    for (idx, span) in spans.iter().enumerate() {
        if cancel_sig.is_cancelled() {
            aborted = true;
            stopped_at_index = Some(idx + 1);
            completed_logs.push(format!(
                "[中断] #{} / {} 文目の実行前にユーザー操作で中断しました。\n",
                idx + 1,
                total_count
            ));
            break;
        }

        let preview = sql_command_preview(&span.statement, 96);
        let _ = app.emit(
            "sql-progress",
            SqlProgressEvent {
                tab_id: tab_id.to_string(),
                current_index: idx,
                total_count,
                preview: preview.clone(),
                completed_logs: completed_logs.clone(),
                done: false,
            },
        );

        let ro_err = if is_read_only {
            validate_read_only_sql_for_engine(&span.statement, &engine).err()
        } else {
            None
        };

        let res_opt: Option<QueryResult> = if let Some(msg) = ro_err {
            Some(QueryResult {
                columns: Vec::new(),
                rows: Vec::new().into(),
                affected_rows: None,
                status_message: msg,
                execution_time_ms: 0.0,
                is_error: true,
                truncated: false,
                column_types: Vec::new(),
            })
        } else if let Some(ref m_arc) = pinned_mysql {
            let mut guard = m_arc.lock().await;
            let fut = run_pinned_mysql_statement(&mut guard, &span.statement, max_rows, is_read_only);
            tokio::select! {
                r = fut => {
                    in_transaction = guard.in_transaction;
                    Some(r)
                }
                _ = cancel_sig.notify.notified() => {
                    None
                }
                _ = sleep_or_forever(statement_timeout) => {
                    timed_out = true;
                    None
                }
            }
        } else if let Some(ref p_arc) = pinned_pg {
            let mut guard = p_arc.lock().await;
            let fut = run_pinned_pg_statement(&mut guard, &span.statement, max_rows, is_read_only);
            tokio::select! {
                r = fut => {
                    in_transaction = guard.in_transaction;
                    Some(r)
                }
                _ = cancel_sig.notify.notified() => {
                    None
                }
                _ = sleep_or_forever(statement_timeout) => {
                    timed_out = true;
                    None
                }
            }
        } else {
            let sess = arc.lock().await;
            let r = match &sess.driver {
                DriverHandle::Sqlite(ref m) => match m.lock() {
                    Ok(g) => {
                        let qr = execute_single_sqlite(&g, &span.statement, max_rows);
                        in_transaction = !g.is_autocommit();
                        qr
                    }
                    Err(e) => QueryResult {
                        columns: Vec::new(),
                        rows: Vec::new().into(),
                        affected_rows: None,
                        status_message: format!("SQLiteロックエラー: {e}"),
                        execution_time_ms: 0.0,
                        is_error: true,
                        truncated: false,
                        column_types: Vec::new(),
                    },
                },
                _ => run_driver_sql(&sess.driver, &span.statement).await,
            };
            Some(r)
        };

        let Some(res) = res_opt else {
            // Cancelled mid-query: drop the wedged pinned connection so the next query reconnects cleanly
            aborted = true;
            stopped_at_index = Some(idx + 1);
            dropped_pinned_on_cancel = true;
            {
                let mut sess = arc.lock().await;
                sess.tab_mysql_conns.remove(tab_id);
                sess.tab_pg_conns.remove(tab_id);
            }
            in_transaction = false;
            transaction_state = "closed".to_string();
            let (log_reason, status_message) = if timed_out {
                let secs = statement_timeout.map(|d| d.as_secs()).unwrap_or(0);
                (
                    format!("{secs} 秒のタイムアウトに達した"),
                    format!("{secs} 秒経っても終わらなかったため待つのをやめ、タブ接続をリセットしました（設定画面のタイムアウト）。更新系SQLはサーバー側で最後まで実行されている場合があります"),
                )
            } else {
                (
                    "キャンセルされた".to_string(),
                    "ユーザー操作により実行を中断しました（タブ接続をリセット済み）".to_string(),
                )
            };
            completed_logs.push(format!(
                "[中断] #{} / {} 文目の実行中に{}ためタブ接続をリセットしました。\n",
                idx + 1,
                total_count,
                log_reason
            ));
            items.push(BatchStatementItem {
                result_id: None,
                schema: None,
                sql: span.statement.clone(),
                preview,
                result: QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new().into(),
                    affected_rows: None,
                    status_message,
                    execution_time_ms: 0.0,
                    is_error: true,
                    truncated: false,
                    column_types: Vec::new(),
                },
            });
            break;
        };

        total_ms += res.execution_time_ms;
        completed_logs.push(format!(
            "[SQL #{}/{}] {}\n  -> {}\n",
            idx + 1,
            total_count,
            preview,
            res.status_message
        ));

        history.push(HistoryEntry {
            id: Uuid::new_v4().to_string(),
            timestamp: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            profile_name: profile_name.clone(),
            profile_id: Some(profile_id.to_string()),
            schema: (!schema.is_empty()).then(|| schema.clone()),
            run_count: 1,
            engine: engine.clone(),
            sql: crate::sql_utils::mask_sensitive_sql_for_history(&span.statement),
            status: res.status_message.clone(),
            is_error: res.is_error,
            execution_time_ms: res.execution_time_ms,
        });
        if history_flushed.elapsed() > Duration::from_secs(1) {
            storage::append_history(std::mem::take(&mut history));
            history_flushed = Instant::now();
        }
        if !res.is_error {
            if let Some(next) = detect_schema_change(&span.statement, &engine) {
                arc.lock().await.tab_schemas.insert(tab_id.to_string(), next.clone());
                schema = next;
            }
        }

        let is_err = res.is_error;
        if is_err && first_error.is_none() {
            first_error = resolve_error_location(
                full_text,
                span.start_char,
                span.end_char,
                &res.status_message,
            );
        }

        items.push(BatchStatementItem {
            sql: span.statement.clone(),
            preview,
            result: res,
            result_id: None,
            schema: Some(schema.clone()),
        });

        if is_err && stop_on_error {
            stopped_at_index = Some(idx + 1);
            break;
        }
    }

    storage::append_history(history);
    state.sql_batch_cancels.lock().await.remove(tab_id);

    // Query authoritative transaction status from the pinned connection (unless dropped on cancel)
    if !dropped_pinned_on_cancel {
        if let Some(ref m_arc) = pinned_mysql {
            let mut guard = m_arc.lock().await;
            match probe_mysql_transaction_state(&mut guard.conn).await {
                Some(true) => {
                    guard.in_transaction = true;
                    in_transaction = true;
                    transaction_state = "open".to_string();
                }
                Some(false) => {
                    guard.in_transaction = false;
                    in_transaction = false;
                    transaction_state = "closed".to_string();
                }
                None => {
                    in_transaction = false;
                    transaction_state = "unknown".to_string();
                }
            }
            if stopped_at_index.is_some()
                && rollback_on_error
                && (transaction_state == "open" || transaction_state == "unknown")
            {
                let rb = execute_raw_mysql(&mut guard.conn, "ROLLBACK;", None).await;
                if !rb.is_error {
                    guard.in_transaction = false;
                    in_transaction = false;
                    transaction_state = "closed".to_string();
                    auto_rolled_back = true;
                }
            }
        } else if let Some(ref p_arc) = pinned_pg {
            let mut guard = p_arc.lock().await;
            let h_in_tx = guard.in_transaction;
            match probe_pg_transaction_state(&mut guard.conn, h_in_tx).await {
                Some(true) => {
                    guard.in_transaction = true;
                    in_transaction = true;
                    transaction_state = "open".to_string();
                }
                Some(false) => {
                    guard.in_transaction = false;
                    in_transaction = false;
                    transaction_state = "closed".to_string();
                }
                None => {
                    in_transaction = false;
                    transaction_state = "unknown".to_string();
                }
            }
            if stopped_at_index.is_some()
                && rollback_on_error
                && (transaction_state == "open" || transaction_state == "unknown")
            {
                let rb = execute_raw_pg(&mut guard.conn, "ROLLBACK;", None).await;
                if !rb.is_error {
                    guard.in_transaction = false;
                    in_transaction = false;
                    transaction_state = "closed".to_string();
                    auto_rolled_back = true;
                }
            }
        } else if engine == DbEngine::Sqlite {
            let sess = arc.lock().await;
            if let DriverHandle::Sqlite(ref m) = sess.driver {
                if let Ok(g) = m.lock() {
                    in_transaction = !g.is_autocommit();
                    transaction_state = if in_transaction { "open" } else { "closed" }.to_string();
                    if stopped_at_index.is_some() && rollback_on_error && in_transaction {
                        if g.execute("ROLLBACK;", []).is_ok() {
                            in_transaction = false;
                            transaction_state = "closed".to_string();
                            auto_rolled_back = true;
                        }
                    }
                }
            }
        }
    }

    if let Some(stop_idx) = stopped_at_index {
        if !aborted {
            if auto_rolled_back {
                completed_logs.push(format!(
                    "[自動ROLLBACK] #{} / {} 文目でエラー停止したため ROLLBACK を実行しました。\n",
                    stop_idx, total_count
                ));
            } else if transaction_state == "open" {
                completed_logs.push(format!(
                    "[警告] #{} / {} 文目でエラー停止しました。トランザクションが開いたままです（未コミット）。COMMIT または ROLLBACK を実行してください。\n",
                    stop_idx, total_count
                ));
            } else if transaction_state == "unknown" {
                completed_logs.push(format!(
                    "[注意] #{} / {} 文目でエラー停止しました。トランザクション状態は不明です（判定クエリ取得不可）。必要に応じて ROLLBACK を実行してください。\n",
                    stop_idx, total_count
                ));
            } else {
                completed_logs.push(format!(
                    "[停止] #{} / {} 文目でエラー停止しました（トランザクションは開いていません）。\n",
                    stop_idx, total_count
                ));
            }
        }
    }

    let _ = app.emit(
        "sql-progress",
        SqlProgressEvent {
            tab_id: tab_id.to_string(),
            current_index: total_count,
            total_count,
            preview: String::new(),
            completed_logs,
            done: true,
        },
    );

    // 表になった結果は Rust 側にも残し、コピー・ファイル出力で行を送り返さずに済むようにする（行は共有でコピーしない）
    let stored: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, it)| !it.result.is_error && !it.result.columns.is_empty())
        .map(|(i, _)| i)
        .collect();
    let ids = crate::result_store::replace_tab(
        profile_id,
        tab_id,
        stored
            .iter()
            .map(|&i| {
                let r = &items[i].result;
                (r.columns.clone(), r.column_types.clone(), r.rows.clone())
            })
            .collect(),
    );
    for (i, id) in stored.into_iter().zip(ids) {
        items[i].result_id = Some(id);
    }

    Ok(BatchExecutionResponse {
        items,
        total_ms,
        first_error,
        total_statements: total_count,
        stopped_at_index,
        in_transaction,
        transaction_state,
        auto_rolled_back,
        aborted,
    })
}

pub async fn execute_sql_files_batch(
    app: &AppHandle,
    state: &AppState,
    profile_id: &str,
    tab_id: &str,
    file_paths: Vec<String>,
    stop_on_error: bool,
    rollback_on_error: bool,
    job_id: String,
) -> Result<FileBatchExecutionResponse, String> {
    if file_paths.is_empty() {
        return Err("実行対象のSQLファイルが選択されていません。".to_string());
    }
    state.file_batch_cancel.store(false, Ordering::SeqCst);

    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。接続先を選んでから実行してください。".to_string())?;

    let (engine, is_read_only) = {
        let sess = arc.lock().await;
        (sess.profile.engine.clone(), sess.profile.is_read_only)
    };

    let pinned_mysql = if engine == DbEngine::Mysql {
        Some(get_or_open_tab_mysql(&arc, tab_id).await?)
    } else {
        None
    };
    let pinned_pg = if engine == DbEngine::Postgresql {
        Some(get_or_open_tab_pg(&arc, tab_id).await?)
    } else {
        None
    };

    let total_files = file_paths.len();
    let mut summaries: Vec<FileBatchItemSummary> = file_paths
        .iter()
        .map(|p| {
            let path_obj = Path::new(p);
            let name = path_obj
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| p.clone());
            let size_bytes = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
            FileBatchItemSummary {
                path: p.clone(),
                name,
                size_bytes,
                status: "pending".to_string(),
                statements_total: 0,
                statements_executed: 0,
                affected_rows: 0,
                elapsed_ms: 0.0,
                stopped_at_statement: None,
                error_message: None,
            }
        })
        .collect();

    let mut total_ms = 0.0;
    let mut total_affected_rows: u64 = 0;
    let mut stopped_at_file_index: Option<usize> = None;
    let mut stopped_at_statement: Option<usize> = None;
    let mut aborted = false;

    'file_loop: for f_idx in 0..total_files {
        if state.file_batch_cancel.load(Ordering::SeqCst) {
            aborted = true;
            summaries[f_idx].status = "aborted".to_string();
            break;
        }

        let file_path = summaries[f_idx].path.clone();
        let file_name = summaries[f_idx].name.clone();
        let bytes = match std::fs::read(&file_path) {
            Ok(b) => b,
            Err(e) => {
                summaries[f_idx].status = "error".to_string();
                summaries[f_idx].error_message = Some(format!("ファイル読込失敗: {e}"));
                stopped_at_file_index = Some(f_idx + 1);
                if stop_on_error {
                    break;
                }
                continue;
            }
        };
        let slice = if bytes.len() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF
        {
            &bytes[3..]
        } else {
            &bytes[..]
        };
        let content = String::from_utf8_lossy(slice);
        let spans = split_statements_with_spans_for_engine(&content, &engine);
        let stmt_total = spans.len();
        summaries[f_idx].statements_total = stmt_total;

        let file_start = Instant::now();
        let mut file_affected: u64 = 0;
        let mut file_executed: usize = 0;
        let mut file_failed = false;

        let emit_step = if stmt_total > 400 {
            20
        } else if stmt_total > 100 {
            5
        } else {
            1
        };

        for (s_idx, span) in spans.iter().enumerate() {
            if state.file_batch_cancel.load(Ordering::SeqCst) {
                aborted = true;
                summaries[f_idx].status = "aborted".to_string();
                summaries[f_idx].statements_executed = file_executed;
                summaries[f_idx].affected_rows = file_affected;
                summaries[f_idx].elapsed_ms = file_start.elapsed().as_secs_f64() * 1000.0;
                total_ms += summaries[f_idx].elapsed_ms;
                break 'file_loop;
            }

            if s_idx == 0 || s_idx + 1 == stmt_total || s_idx % emit_step == 0 {
                let _ = app.emit(
                    "file-batch-progress",
                    FileBatchProgressEvent {
                        job_id: job_id.clone(),
                        current_file_index: f_idx,
                        total_files,
                        current_file_name: file_name.clone(),
                        current_stmt_index: s_idx,
                        total_stmts_in_file: stmt_total,
                        preview: sql_command_preview(&span.statement, 80),
                        done: false,
                    },
                );
            }

            let res = if is_read_only {
                match validate_read_only_sql_for_engine(&span.statement, &engine) {
                    Ok(()) => {
                        if let Some(ref m_arc) = pinned_mysql {
                            let mut guard = m_arc.lock().await;
                            run_pinned_mysql_statement(&mut guard, &span.statement, None, is_read_only).await
                        } else if let Some(ref p_arc) = pinned_pg {
                            let mut guard = p_arc.lock().await;
                            run_pinned_pg_statement(&mut guard, &span.statement, None, is_read_only).await
                        } else {
                            let sess = arc.lock().await;
                            run_driver_sql(&sess.driver, &span.statement).await
                        }
                    }
                    Err(msg) => QueryResult {
                        columns: Vec::new(),
                        rows: Vec::new().into(),
                        affected_rows: None,
                        status_message: msg,
                        execution_time_ms: 0.0,
                        is_error: true,
                        truncated: false,
                        column_types: Vec::new(),
                    },
                }
            } else if let Some(ref m_arc) = pinned_mysql {
                let mut guard = m_arc.lock().await;
                run_pinned_mysql_statement(&mut guard, &span.statement, None, is_read_only).await
            } else if let Some(ref p_arc) = pinned_pg {
                let mut guard = p_arc.lock().await;
                run_pinned_pg_statement(&mut guard, &span.statement, None, is_read_only).await
            } else {
                let sess = arc.lock().await;
                run_driver_sql(&sess.driver, &span.statement).await
            };

            if res.is_error {
                file_failed = true;
                summaries[f_idx].status = "error".to_string();
                summaries[f_idx].stopped_at_statement = Some(s_idx + 1);
                summaries[f_idx].error_message = Some(res.status_message);
                if stop_on_error {
                    stopped_at_file_index = Some(f_idx + 1);
                    stopped_at_statement = Some(s_idx + 1);
                    break;
                }
            } else {
                file_executed += 1;
                if let Some(aff) = res.affected_rows {
                    file_affected += aff;
                    total_affected_rows += aff;
                }
            }
        }

        let elapsed = file_start.elapsed().as_secs_f64() * 1000.0;
        total_ms += elapsed;
        summaries[f_idx].statements_executed = file_executed;
        summaries[f_idx].affected_rows = file_affected;
        summaries[f_idx].elapsed_ms = elapsed;
        if !file_failed {
            summaries[f_idx].status = "ok".to_string();
        }
        if file_failed && stop_on_error {
            break;
        }
    }

    // Authoritative transaction state probe & optional auto-ROLLBACK
    let mut in_transaction = false;
    let mut transaction_state = "closed".to_string();
    let mut auto_rolled_back = false;
    let had_stop = stopped_at_file_index.is_some() || aborted;

    if let Some(ref m_arc) = pinned_mysql {
        let mut guard = m_arc.lock().await;
        match probe_mysql_transaction_state(&mut guard.conn).await {
            Some(true) => {
                guard.in_transaction = true;
                in_transaction = true;
                transaction_state = "open".to_string();
            }
            Some(false) => {
                guard.in_transaction = false;
                in_transaction = false;
                transaction_state = "closed".to_string();
            }
            None => {
                in_transaction = false;
                transaction_state = "unknown".to_string();
            }
        }
        if had_stop
            && rollback_on_error
            && (transaction_state == "open" || transaction_state == "unknown")
        {
            let rb = execute_raw_mysql(&mut guard.conn, "ROLLBACK;", None).await;
            if !rb.is_error {
                guard.in_transaction = false;
                in_transaction = false;
                transaction_state = "closed".to_string();
                auto_rolled_back = true;
            }
        }
    } else if let Some(ref p_arc) = pinned_pg {
        let mut guard = p_arc.lock().await;
        let h_in_tx = guard.in_transaction;
        match probe_pg_transaction_state(&mut guard.conn, h_in_tx).await {
            Some(true) => {
                guard.in_transaction = true;
                in_transaction = true;
                transaction_state = "open".to_string();
            }
            Some(false) => {
                guard.in_transaction = false;
                in_transaction = false;
                transaction_state = "closed".to_string();
            }
            None => {
                in_transaction = false;
                transaction_state = "unknown".to_string();
            }
        }
        if had_stop
            && rollback_on_error
            && (transaction_state == "open" || transaction_state == "unknown")
        {
            let rb = execute_raw_pg(&mut guard.conn, "ROLLBACK;", None).await;
            if !rb.is_error {
                guard.in_transaction = false;
                in_transaction = false;
                transaction_state = "closed".to_string();
                auto_rolled_back = true;
            }
        }
    } else if engine == DbEngine::Sqlite {
        let sess = arc.lock().await;
        if let DriverHandle::Sqlite(ref m) = sess.driver {
            if let Ok(g) = m.lock() {
                in_transaction = !g.is_autocommit();
                transaction_state = if in_transaction { "open" } else { "closed" }.to_string();
                if had_stop && rollback_on_error && in_transaction {
                    if g.execute("ROLLBACK;", []).is_ok() {
                        in_transaction = false;
                        transaction_state = "closed".to_string();
                        auto_rolled_back = true;
                    }
                }
            }
        }
    }

    let _ = app.emit(
        "file-batch-progress",
        FileBatchProgressEvent {
            job_id,
            current_file_index: total_files,
            total_files,
            current_file_name: String::new(),
            current_stmt_index: 0,
            total_stmts_in_file: 0,
            preview: String::new(),
            done: true,
        },
    );

    Ok(FileBatchExecutionResponse {
        files: summaries,
        total_ms,
        total_affected_rows,
        stopped_at_file_index,
        stopped_at_statement,
        in_transaction,
        transaction_state,
        auto_rolled_back,
        aborted,
    })
}

/// 選択範囲・キャレット位置・実行モードから、実際に実行する文を決める。
/// 実行（execute_sql_batch）と実行前の確認ダイアログ（resolve_sql_targets）の両方がこれを使い、
/// 「確認した SQL」と「流れる SQL」が食い違わないようにする。
pub fn resolve_target_spans(
    full_text: &str,
    selected_start: Option<usize>,
    selected_end: Option<usize>,
    mode: &str,
    engine: &DbEngine,
) -> Vec<StatementSpan> {
    if let (Some(s), Some(e)) = (selected_start, selected_end) {
        let chars: Vec<char> = full_text.chars().collect();
        if e > s && e <= chars.len() {
            let sel_str: String = chars[s..e].iter().collect();
            if mode == "procedure" {
                return vec![StatementSpan {
                    statement: sel_str.trim().to_string(),
                    start_char: s,
                    end_char: e,
                }];
            }
            return split_statements_with_spans_for_engine(&sel_str, engine)
                .into_iter()
                .map(|sp| StatementSpan {
                    statement: sp.statement,
                    start_char: s + sp.start_char,
                    end_char: s + sp.end_char,
                })
                .collect();
        }
    }
    resolve_spans_for_mode(full_text, selected_start.unwrap_or(0), mode, engine)
}

fn resolve_spans_for_mode(
    full_text: &str,
    cursor: usize,
    mode: &str,
    engine: &DbEngine,
) -> Vec<StatementSpan> {
    let trimmed = full_text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if mode == "procedure" {
        return vec![StatementSpan {
            statement: trimmed.to_string(),
            start_char: 0,
            end_char: full_text.chars().count(),
        }];
    }
    let all = split_statements_with_spans_for_engine(full_text, engine);
    if all.is_empty() {
        return Vec::new();
    }
    match mode {
        "all" => all,
        "from_caret" => {
            let idx = all
                .iter()
                .position(|s| cursor <= s.end_char)
                .unwrap_or(all.len() - 1);
            all[idx..].to_vec()
        }
        _ => {
            let idx = all
                .iter()
                .position(|s| cursor <= s.end_char)
                .unwrap_or(all.len() - 1);
            vec![all[idx].clone()]
        }
    }
}

async fn run_driver_sql(driver: &DriverHandle, sql: &str) -> QueryResult {
    match driver {
        DriverHandle::Mysql(p) => execute_single_mysql(p, sql).await,
        DriverHandle::Postgres(p) => execute_single_pg(p, sql).await,
        DriverHandle::Sqlite(m) => match m.lock() {
            Ok(guard) => execute_single_sqlite(&guard, sql, None),
            Err(e) => QueryResult {
                columns: Vec::new(),
                rows: Vec::new().into(),
                affected_rows: None,
                status_message: format!("SQLiteロックエラー: {e}"),
                execution_time_ms: 0.0,
                is_error: true,
                truncated: false,
                column_types: Vec::new(),
            },
        },
    }
}

pub async fn execute_dml_batch(
    app: &AppHandle,
    state: &AppState,
    profile_id: &str,
    statements: Vec<String>,
    job_id: Option<String>,
) -> Result<usize, String> {
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let sess = arc.lock().await;
    if sess.profile.is_read_only {
        return Err("読み取り専用保護ロックが有効なため変更をコミットできません。".to_string());
    }
    let count = statements.len();
    let jid = job_id.unwrap_or_default();

    let emit_prog = |idx: usize, preview: String, done: bool| {
        if !jid.is_empty() {
            let _ = app.emit(
                "dml-progress",
                DmlProgressEvent {
                    job_id: jid.clone(),
                    current_index: idx,
                    total_count: count,
                    preview,
                    done,
                },
            );
        }
    };

    match &sess.driver {
        DriverHandle::Mysql(pool) => {
            let mut conn = pool
                .acquire()
                .await
                .map_err(|e| format!("MySQL接続取得エラー: {e}"))?;
            let begin_res = execute_raw_mysql(&mut conn, "BEGIN;", None).await;
            if begin_res.is_error {
                return Err(begin_res.status_message);
            }
            for (idx, stmt) in statements.iter().enumerate() {
                emit_prog(idx, sql_command_preview(stmt, 72), false);
                let r = execute_raw_mysql(&mut conn, stmt, None).await;
                if r.is_error {
                    let _ = execute_raw_mysql(&mut conn, "ROLLBACK;", None).await;
                    emit_prog(idx, String::new(), true);
                    return Err(r.status_message);
                }
            }
            let commit_res = execute_raw_mysql(&mut conn, "COMMIT;", None).await;
            if commit_res.is_error {
                let _ = execute_raw_mysql(&mut conn, "ROLLBACK;", None).await;
                emit_prog(count, String::new(), true);
                return Err(commit_res.status_message);
            }
        }
        DriverHandle::Postgres(pool) => {
            let mut conn = pool
                .acquire()
                .await
                .map_err(|e| format!("PostgreSQL接続取得エラー: {e}"))?;
            let begin_res = execute_raw_pg(&mut conn, "BEGIN;", None).await;
            if begin_res.is_error {
                return Err(begin_res.status_message);
            }
            for (idx, stmt) in statements.iter().enumerate() {
                emit_prog(idx, sql_command_preview(stmt, 72), false);
                let r = execute_raw_pg(&mut conn, stmt, None).await;
                if r.is_error {
                    let _ = execute_raw_pg(&mut conn, "ROLLBACK;", None).await;
                    emit_prog(idx, String::new(), true);
                    return Err(r.status_message);
                }
            }
            let commit_res = execute_raw_pg(&mut conn, "COMMIT;", None).await;
            if commit_res.is_error {
                let _ = execute_raw_pg(&mut conn, "ROLLBACK;", None).await;
                emit_prog(count, String::new(), true);
                return Err(commit_res.status_message);
            }
        }
        DriverHandle::Sqlite(m) => {
            let guard = m.lock().map_err(|e| format!("SQLiteロックエラー: {e}"))?;
            let begin_res = execute_single_sqlite(&guard, "BEGIN;", None);
            if begin_res.is_error {
                return Err(begin_res.status_message);
            }
            for (idx, stmt) in statements.iter().enumerate() {
                emit_prog(idx, sql_command_preview(stmt, 72), false);
                let r = execute_single_sqlite(&guard, stmt, None);
                if r.is_error {
                    let _ = execute_single_sqlite(&guard, "ROLLBACK;", None);
                    emit_prog(idx, String::new(), true);
                    return Err(r.status_message);
                }
            }
            let commit_res = execute_single_sqlite(&guard, "COMMIT;", None);
            if commit_res.is_error {
                let _ = execute_single_sqlite(&guard, "ROLLBACK;", None);
                emit_prog(count, String::new(), true);
                return Err(commit_res.status_message);
            }
        }
    }

    emit_prog(count, String::new(), true);
    Ok(count)
}

pub async fn execute_explain(
    state: &AppState,
    profile_id: &str,
    sql: &str,
) -> Result<ExplainResult, String> {
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let sess = arc.lock().await;
    let spans = split_statements_with_spans_for_engine(sql, &sess.profile.engine);
    if spans.is_empty() {
        return Err("EXPLAIN 対象のSQLがありません。".to_string());
    }
    if spans.len() > 1 {
        return Err("EXPLAIN は1文ずつ実行してください（複文は安全のため対象外です）。".to_string());
    }
    let single_sql = spans[0].statement.trim();
    if sess.profile.is_read_only {
        validate_read_only_sql_for_engine(single_sql, &sess.profile.engine)?;
    }
    let explain_sql = match sess.profile.engine {
        DbEngine::Sqlite => format!("EXPLAIN QUERY PLAN {single_sql}"),
        DbEngine::Mysql | DbEngine::Postgresql => format!("EXPLAIN {single_sql}"),
    };
    if sess.profile.is_read_only {
        validate_read_only_sql_for_engine(&explain_sql, &sess.profile.engine)?;
    }
    let result = run_driver_sql(&sess.driver, &explain_sql).await;
    if result.is_error {
        return Ok(ExplainResult { result, plan_format: None, plan_json: None });
    }
    // ツリー表示用の JSON 計画。取れなくても（古いサーバー等）表形式だけで表示できるので失敗は無視する。
    let json_explain = json_explain_sql(&sess.profile.engine, single_sql);
    let mut plan_format = None;
    let mut plan_json = None;
    if let Some((fmt, jsql)) = json_explain {
        let allowed = !sess.profile.is_read_only
            || validate_read_only_sql_for_engine(&jsql, &sess.profile.engine).is_ok();
        if allowed {
            let jr = run_driver_sql(&sess.driver, &jsql).await;
            if let Some(text) = first_cell_json(&jr) {
                plan_format = Some(fmt.to_string());
                plan_json = Some(text);
            }
        }
    }
    Ok(ExplainResult { result, plan_format, plan_json })
}

/// ツリー表示用に JSON 形式の実行計画を取る SQL（SQLite は表形式から組み立てるので None）
fn json_explain_sql(engine: &DbEngine, single_sql: &str) -> Option<(&'static str, String)> {
    match engine {
        DbEngine::Sqlite => None,
        DbEngine::Mysql => Some(("mysql", format!("EXPLAIN FORMAT=JSON {single_sql}"))),
        DbEngine::Postgresql => Some(("postgresql", format!("EXPLAIN (FORMAT JSON) {single_sql}"))),
    }
}

/// EXPLAIN (JSON) の結果の 1 行目 1 列目を、JSON として読めるときだけ返す。
fn first_cell_json(r: &QueryResult) -> Option<String> {
    if r.is_error {
        return None;
    }
    let text = r.rows.first()?.first()?.as_ref()?.trim().to_string();
    serde_json::from_str::<serde_json::Value>(&text).ok()?;
    Some(text)
}

pub async fn generate_sql_dump(
    app: &AppHandle,
    state: &AppState,
    profile_id: &str,
    tables: Vec<(String, String)>, // (schema, table_name)
    include_structure: bool,
    include_data: bool,
    include_drop: bool,
    disable_fk: bool,
    wrap_transaction: bool,
    bulk_insert: bool,
    output_path: String,
) -> Result<String, String> {
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let sess = arc.lock().await;
    let engine = sess.profile.engine.clone();
    let mut out = String::new();
    out.push_str(&format!(
        "-- KiriSQL SQL Dump ({:?})\n-- Profile: {}\n-- Generated: {}\n\n",
        engine,
        sess.profile.name,
        Local::now().format("%Y-%m-%d %H:%M:%S")
    ));
    if engine == DbEngine::Mysql {
        out.push_str("SET NAMES utf8mb4;\n");
        if disable_fk {
            out.push_str("SET FOREIGN_KEY_CHECKS = 0;\n");
        }
    } else if engine == DbEngine::Sqlite && disable_fk {
        out.push_str("PRAGMA foreign_keys = OFF;\n");
    }
    if wrap_transaction {
        out.push_str("BEGIN;\n");
    }
    out.push('\n');

    let q_ident = |s: &str| -> String {
        if engine == DbEngine::Mysql {
            format!("`{}`", s.replace('`', "``"))
        } else {
            format!("\"{}\"", s.replace('"', "\"\""))
        }
    };
    let q_tbl = |sc: &str, tn: &str| -> String {
        if !sc.is_empty() && sc != "main" {
            format!("{}.{}", q_ident(sc), q_ident(tn))
        } else {
            q_ident(tn)
        }
    };
    let esc_val = |v: &Option<String>| -> String {
        match v {
            None => "NULL".to_string(),
            Some(s) => {
                if engine == DbEngine::Mysql {
                    format!(
                        "'{}'",
                        s.replace('\\', "\\\\")
                            .replace('\'', "\\'")
                            .replace('\r', "\\r")
                            .replace('\n', "\\n")
                    )
                } else {
                    format!("'{}'", s.replace('\'', "''"))
                }
            }
        }
    };

    let mut total_rows: usize = 0;
    let total_tables = tables.len();
    for (idx, (sc, tn)) in tables.iter().enumerate() {
        let fq = q_tbl(sc, tn);
        let _ = app.emit(
            "dump-progress",
            DumpProgressEvent {
                current_index: idx,
                total_tables,
                current_table: if sc.is_empty() || sc == "main" {
                    tn.clone()
                } else {
                    format!("{sc}.{tn}")
                },
                exported_rows: total_rows,
                done: false,
            },
        );
        out.push_str(&format!("-- ----------------------------------------\n-- Table: {fq}\n-- ----------------------------------------\n"));
        if include_drop {
            out.push_str(&format!("DROP TABLE IF EXISTS {fq};\n"));
        }
        if include_structure {
            let ddl = match &sess.driver {
                DriverHandle::Mysql(p) => {
                    let r = execute_single_mysql(p, &format!("SHOW CREATE TABLE {fq};")).await;
                    r.rows
                        .first()
                        .and_then(|row| row.get(1))
                        .and_then(|c| c.clone())
                        .map(|d| format!("{d};\n"))
                        .unwrap_or_default()
                }
                DriverHandle::Sqlite(m) => m
                    .lock()
                    .ok()
                    .and_then(|g| {
                        let r = execute_single_sqlite(
                            &g,
                            &format!(
                                "SELECT sql FROM sqlite_master WHERE name = '{}' LIMIT 1;",
                                tn.replace('\'', "''")
                            ),
                            None,
                        );
                        r.rows
                            .first()
                            .and_then(|row| row.first())
                            .and_then(|c| c.clone())
                            .map(|d| format!("{d};\n"))
                    })
                    .unwrap_or_default(),
                DriverHandle::Postgres(p) => {
                    let d = build_pg_table_ddl(p, sc, tn).await;
                    format!("{d}\n")
                }
            };
            if !ddl.is_empty() {
                out.push_str(&ddl);
                out.push('\n');
            }
        }
        if include_data {
            let data_res = run_driver_sql(&sess.driver, &format!("SELECT * FROM {fq};")).await;
            if !data_res.is_error && !data_res.rows.is_empty() && !data_res.columns.is_empty() {
                total_rows += data_res.rows.len();
                let col_list = data_res
                    .columns
                    .iter()
                    .map(|c| q_ident(c))
                    .collect::<Vec<_>>()
                    .join(", ");
                if bulk_insert {
                    for chunk in data_res.rows.chunks(200) {
                        let tuples = chunk
                            .iter()
                            .map(|row| {
                                let vals = (0..data_res.columns.len())
                                    .map(|i| esc_val(row.get(i).unwrap_or(&None)))
                                    .collect::<Vec<_>>()
                                    .join(", ");
                                format!("    ({vals})")
                            })
                            .collect::<Vec<_>>()
                            .join(",\n");
                        out.push_str(&format!("INSERT INTO {fq} ({col_list}) VALUES\n{tuples};\n"));
                    }
                } else {
                    for row in data_res.rows.iter() {
                        let vals = (0..data_res.columns.len())
                            .map(|i| esc_val(row.get(i).unwrap_or(&None)))
                            .collect::<Vec<_>>()
                            .join(", ");
                        out.push_str(&format!("INSERT INTO {fq} ({col_list}) VALUES ({vals});\n"));
                    }
                }
                out.push('\n');
            }
        }
    }

    if wrap_transaction {
        out.push_str("COMMIT;\n");
    }
    if engine == DbEngine::Mysql && disable_fk {
        out.push_str("SET FOREIGN_KEY_CHECKS = 1;\n");
    } else if engine == DbEngine::Sqlite && disable_fk {
        out.push_str("PRAGMA foreign_keys = ON;\n");
    }

    std::fs::write(&output_path, out).map_err(|e| format!("ダンプ保存エラー: {e}"))?;
    let _ = app.emit(
        "dump-progress",
        DumpProgressEvent {
            current_index: total_tables,
            total_tables,
            current_table: String::new(),
            exported_rows: total_rows,
            done: true,
        },
    );
    Ok(format!(
        "{} テーブル ({} 行) を書き出しました。",
        tables.len(),
        total_rows
    ))
}

/// 実 DB を使う再現テスト。接続先は環境変数で与え、未設定ならスキップする（本番 DB には向けないこと）。
///   KIRISQL_TEST_MYSQL_URL=mysql://user:pass@127.0.0.1:3306/kiri_test
///   KIRISQL_TEST_PG_URL=postgres://user:pass@127.0.0.1:5432/kiri_test
#[cfg(test)]
mod read_only_session_tests {
    use super::*;
    use std::str::FromStr;

    async fn mysql_conn(is_ro: bool) -> Option<PinnedMysqlConn> {
        let url = std::env::var("KIRISQL_TEST_MYSQL_URL").ok()?;
        let opts = MySqlConnectOptions::from_str(&url).expect("invalid KIRISQL_TEST_MYSQL_URL");
        let conn = open_fresh_tab_mysql_conn(&opts, "", is_ro).await.expect("connect");
        Some(PinnedMysqlConn { conn, in_transaction: false })
    }

    async fn pg_conn(is_ro: bool) -> Option<PinnedPgConn> {
        let url = std::env::var("KIRISQL_TEST_PG_URL").ok()?;
        let opts = PgConnectOptions::from_str(&url).expect("invalid KIRISQL_TEST_PG_URL");
        let conn = open_fresh_tab_pg_conn(&opts, "", is_ro).await.expect("connect");
        Some(PinnedPgConn { conn, in_transaction: false })
    }

    /// 結果に列の型名が付くこと（画面の右寄せ・コピーで文字列型の列を数値扱いしないため）
    #[tokio::test]
    async fn result_carries_column_types() {
        use crate::column_types::{column_kind, ColumnKind};
        if let Some(mut c) = mysql_conn(false).await {
            for sql in [
                "DROP TABLE IF EXISTS kiri_type_test",
                "CREATE TABLE kiri_type_test (customer_no VARCHAR(10), code CHAR(6), qty INT UNSIGNED, price DECIMAL(10,2), ratio DOUBLE, born DATE, flag TINYINT(1))",
                "INSERT INTO kiri_type_test VALUES ('030028', '100041', 3, 1.50, 0.5, '2020-01-01', 1)",
            ] {
                let r = run_pinned_mysql_statement(&mut c, sql, None, false).await;
                assert!(!r.is_error, "{sql}: {}", r.status_message);
            }
            for sql in ["SELECT * FROM kiri_type_test", "SELECT * FROM kiri_type_test WHERE 1 = 0"] {
                let r = execute_raw_mysql(&mut c.conn, sql, None).await;
                assert!(!r.is_error, "{}", r.status_message);
                eprintln!("mysql {sql}: {:?}", r.column_types);
                let kinds: Vec<ColumnKind> = r.column_types.iter().map(|t| column_kind(t)).collect();
                use ColumnKind::*;
                assert_eq!(kinds, vec![Other, Other, Numeric, Numeric, Numeric, Other, Other], "{sql}");
            }
            let _ = run_pinned_mysql_statement(&mut c, "DROP TABLE kiri_type_test", None, false).await;
        } else {
            eprintln!("KIRISQL_TEST_MYSQL_URL 未設定のためスキップ");
        }
        if let Some(mut c) = pg_conn(false).await {
            let sql = "SELECT '030028'::varchar AS customer_no, '100041'::char(6) AS code, 1::int4 AS a, 2::int8 AS b, \
                       1.5::numeric AS c, 0.5::float8 AS d, 'x'::text AS e, now() AS f, true AS g";
            for q in [sql.to_string(), format!("{sql} WHERE false")] {
                let r = execute_raw_pg(&mut c.conn, &q, None).await;
                assert!(!r.is_error, "{}", r.status_message);
                eprintln!("pg: {:?}", r.column_types);
                let kinds: Vec<ColumnKind> = r.column_types.iter().map(|t| column_kind(t)).collect();
                use ColumnKind::*;
                assert_eq!(kinds, vec![Other, Other, Numeric, Numeric, Numeric, Numeric, Other, Other, Other], "{q}");
            }
        } else {
            eprintln!("KIRISQL_TEST_PG_URL 未設定のためスキップ");
        }
    }

    #[test]
    fn sqlite_result_carries_declared_types() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE t (customer_no VARCHAR(10), qty INTEGER); INSERT INTO t VALUES ('100041', 3);")
            .unwrap();
        let r = execute_single_sqlite(&conn, "SELECT customer_no, qty, qty + 1 AS q2 FROM t", None);
        assert!(!r.is_error, "{}", r.status_message);
        assert_eq!(r.column_types, vec!["VARCHAR(10)".to_string(), "INTEGER".to_string(), String::new()]);
    }

    #[tokio::test]
    async fn mysql_update_recovers_from_leftover_read_only_session() {
        let Some(mut c) = mysql_conn(false).await else {
            eprintln!("KIRISQL_TEST_MYSQL_URL 未設定のためスキップ");
            return;
        };
        let setup = [
            "DROP TABLE IF EXISTS kiri_ro_test",
            "CREATE TABLE kiri_ro_test (id INT PRIMARY KEY, v INT)",
            "INSERT INTO kiri_ro_test VALUES (1, 0)",
        ];
        for sql in setup {
            let r = run_pinned_mysql_statement(&mut c, sql, None, false).await;
            assert!(!r.is_error, "{sql}: {}", r.status_message);
        }
        let upd = "UPDATE kiri_ro_test SET v = v + 1 WHERE id = 1";

        // 1) 再現: 修正前のアプリでは通ってしまっていた READ ONLY のセッション設定が接続に残っている状態
        let r = execute_raw_mysql(&mut c.conn, "SET SESSION TRANSACTION READ ONLY", None).await;
        assert!(!r.is_error, "{}", r.status_message);
        let r = run_pinned_mysql_statement(&mut c, upd, None, false).await;
        assert!(r.is_error);
        assert!(r.status_message.contains("1792"), "{}", r.status_message);
        assert!(r.status_message.contains("読み書き可能に戻した"), "{}", r.status_message);
        // 自動で READ WRITE に戻っているので、再実行すれば通る
        let r = run_pinned_mysql_statement(&mut c, upd, None, false).await;
        assert!(!r.is_error, "{}", r.status_message);

        // 2) 保護ロック OFF のままセッションを読み取り専用にする SQL はブロックされ、UPDATE はそのまま通る
        let r = run_pinned_mysql_statement(&mut c, "SET SESSION TRANSACTION READ ONLY;", None, false).await;
        assert!(r.is_error);
        assert_eq!(r.status_message, SESSION_READ_ONLY_VIA_SQL_BLOCKED);
        let r = run_pinned_mysql_statement(&mut c, upd, None, false).await;
        assert!(!r.is_error, "{}", r.status_message);

        // 3) START TRANSACTION READ ONLY 中は ROLLBACK を案内し、終了後は通る
        assert!(!run_pinned_mysql_statement(&mut c, "START TRANSACTION READ ONLY", None, false).await.is_error);
        assert!(c.in_transaction);
        let r = run_pinned_mysql_statement(&mut c, upd, None, false).await;
        assert!(r.is_error);
        assert!(r.status_message.contains("ROLLBACK"), "{}", r.status_message);
        assert!(!run_pinned_mysql_statement(&mut c, "ROLLBACK", None, false).await.is_error);
        let r = run_pinned_mysql_statement(&mut c, upd, None, false).await;
        assert!(!r.is_error, "{}", r.status_message);

        let _ = run_pinned_mysql_statement(&mut c, "DROP TABLE kiri_ro_test", None, false).await;
    }

    #[tokio::test]
    async fn mysql_lock_on_connection_stays_read_only() {
        let Some(mut c) = mysql_conn(true).await else {
            eprintln!("KIRISQL_TEST_MYSQL_URL 未設定のためスキップ");
            return;
        };
        // ロック ON の接続は DB 側でも書き込みを拒否し、自動で READ WRITE に戻したりしない
        for _ in 0..2 {
            let r = run_pinned_mysql_statement(&mut c, "CREATE TABLE kiri_ro_lock_test (id INT)", None, true).await;
            assert!(r.is_error);
            assert!(r.status_message.contains("1792"), "{}", r.status_message);
            assert!(!r.status_message.contains("読み書き可能に戻した"), "{}", r.status_message);
        }
    }

    #[tokio::test]
    async fn pg_update_recovers_from_leftover_read_only_session() {
        let Some(mut c) = pg_conn(false).await else {
            eprintln!("KIRISQL_TEST_PG_URL 未設定のためスキップ");
            return;
        };
        for sql in [
            "DROP TABLE IF EXISTS kiri_ro_test",
            "CREATE TABLE kiri_ro_test (id INT PRIMARY KEY, v INT)",
            "INSERT INTO kiri_ro_test VALUES (1, 0)",
        ] {
            let r = run_pinned_pg_statement(&mut c, sql, None, false).await;
            assert!(!r.is_error, "{sql}: {}", r.status_message);
        }
        let upd = "UPDATE kiri_ro_test SET v = v + 1 WHERE id = 1";

        let r = execute_raw_pg(&mut c.conn, "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY", None).await;
        assert!(!r.is_error, "{}", r.status_message);
        let r = run_pinned_pg_statement(&mut c, upd, None, false).await;
        assert!(r.is_error);
        assert!(r.status_message.contains("読み書き可能に戻した"), "{}", r.status_message);
        let r = run_pinned_pg_statement(&mut c, upd, None, false).await;
        assert!(!r.is_error, "{}", r.status_message);

        let r = run_pinned_pg_statement(&mut c, "SET default_transaction_read_only = on", None, false).await;
        assert_eq!(r.status_message, SESSION_READ_ONLY_VIA_SQL_BLOCKED);
        let r = run_pinned_pg_statement(&mut c, upd, None, false).await;
        assert!(!r.is_error, "{}", r.status_message);

        let _ = run_pinned_pg_statement(&mut c, "DROP TABLE kiri_ro_test", None, false).await;
    }
}

#[cfg(test)]
mod tls_fallback_tests {
    use super::*;

    fn profile(json: &str) -> ConnectionProfile {
        serde_json::from_str(json).expect("profile json")
    }

    #[test]
    fn legacy_profile_without_setting_still_allows_fallback() {
        let p = profile(r#"{"id":"a","name":"dev","engine":"mysql","environment":"dev"}"#);
        assert!(p.allow_tls_fallback);
        assert!(ensure_tls_fallback_allowed(&p, "MySQL", "handshake").is_ok());
    }

    #[test]
    fn fallback_is_refused_when_setting_is_off() {
        let p = profile(r#"{"id":"a","name":"dev","engine":"mysql","environment":"dev","allowTlsFallback":false}"#);
        let err = ensure_tls_fallback_allowed(&p, "MySQL", "handshake").unwrap_err();
        assert!(err.contains("暗号化なしでは接続しません"), "{err}");
    }

    #[test]
    fn prod_never_falls_back_even_if_setting_is_on() {
        let p = profile(r#"{"id":"a","name":"p","engine":"postgresql","environment":"prod","allowTlsFallback":true}"#);
        assert!(ensure_tls_fallback_allowed(&p, "PostgreSQL", "tls").is_err());
    }

    #[test]
    fn ssh_tunnel_allows_fallback_even_for_prod() {
        let p = profile(r#"{"id":"a","name":"p","engine":"mysql","environment":"prod","useSshTunnel":true}"#);
        assert!(ensure_tls_fallback_allowed(&p, "MySQL", "tls").is_ok());
    }

    #[test]
    fn setting_off_wins_over_ssh_tunnel() {
        let p = profile(r#"{"id":"a","name":"p","engine":"mysql","environment":"dev","allowTlsFallback":false,"useSshTunnel":true}"#);
        assert!(ensure_tls_fallback_allowed(&p, "MySQL", "tls").is_err());
    }

    #[test]
    fn legacy_profile_defaults_to_no_verify() {
        let p = profile(r#"{"id":"a","name":"dev","engine":"mysql"}"#);
        assert_eq!(p.tls_mode, TlsMode::NoVerify);
        assert_eq!(p.tls_ca_file, "");
    }

    #[test]
    fn verifying_modes_never_fall_back_to_plaintext() {
        // SSH トンネル・フォールバック許可・開発タグでも、検証モードなら迂回しない
        let p = profile(r#"{"id":"a","name":"d","engine":"postgresql","environment":"dev","allowTlsFallback":true,"useSshTunnel":true,"tlsMode":"verify"}"#);
        let err = ensure_tls_fallback_allowed(&p, "PostgreSQL", "invalid peer certificate").unwrap_err();
        assert!(err.contains("CA 証明書ファイル"), "{err}");
    }

    #[test]
    fn verify_over_ssh_tunnel_encrypts_without_cert_check() {
        let p = profile(r#"{"id":"a","name":"d","engine":"mysql","tlsMode":"verify","useSshTunnel":true}"#);
        assert_eq!(effective_tls_mode(&p), TlsMode::NoVerify);
        let p = profile(r#"{"id":"a","name":"d","engine":"mysql","tlsMode":"verify"}"#);
        assert_eq!(effective_tls_mode(&p), TlsMode::Verify);
    }

    #[test]
    fn missing_ca_file_is_reported() {
        let p = profile(r#"{"id":"a","name":"d","engine":"mysql","tlsMode":"verify","tlsCaFile":"/nonexistent/kiri-ca.pem"}"#);
        let err = apply_mysql_tls(MySqlConnectOptions::new(), &p).unwrap_err();
        assert!(err.contains("見つかりません"), "{err}");
    }

    #[test]
    fn server_without_tls_counts_as_tls_error() {
        // MySQL / PostgreSQL ともに Required/Require でサーバーが TLS 非対応のときの sqlx のメッセージ
        assert!(is_tls_error("error occurred while attempting to establish a TLS connection: server does not support TLS"));
        assert!(!is_tls_error("Access denied for user 'root'@'localhost' (using password: YES)"));
    }
}

/// 実 DB で TLS の扱いを確かめるテスト（KIRISQL_TEST_TLS=1 のときだけ動く。本番 DB には向けないこと）。
///   KIRISQL_TEST_TLS_MYSQL_PLAIN=host:port  TLS 非対応の MySQL/MariaDB（ユーザー kiri / kiripw）
///   KIRISQL_TEST_TLS_MYSQL=host:port        TLS 対応の MySQL/MariaDB
///   KIRISQL_TEST_TLS_PG=host:port           TLS 対応の PostgreSQL
///   KIRISQL_TEST_TLS_CA=/path/ca.pem        上の2台のサーバー証明書を発行した CA
///   KIRISQL_TEST_TLS_HOST=db.kiri.test      証明書のホスト名（127.0.0.1 に解決されること）
#[cfg(test)]
mod tls_real_db_tests {
    use super::*;

    fn env(k: &str) -> Option<String> {
        if std::env::var("KIRISQL_TEST_TLS").ok().as_deref() != Some("1") {
            return None;
        }
        std::env::var(k).ok()
    }

    fn prof(engine: &str, addr: &str, extra: &str) -> ConnectionProfile {
        let (host, port) = addr.rsplit_once(':').unwrap();
        serde_json::from_str(&format!(
            r#"{{"id":"t","name":"t","engine":"{engine}","host":"{host}","port":{port},"username":"kiri","password":"kiripw"{extra}}}"#
        ))
        .unwrap()
    }

    #[tokio::test]
    async fn plaintext_server_goes_through_the_guard() {
        let Some(addr) = env("KIRISQL_TEST_TLS_MYSQL_PLAIN") else { return };
        // 開発タグ・フォールバック許可: 暗号化なしで接続し、そのことを知らせる
        let ok = test_connection(prof("mysql", &addr, r#","environment":"dev""#)).await.unwrap();
        assert!(ok.contains("暗号化なしで接続しました"), "{ok}");
        // 本番タグ: 以前は Preferred で黙って平文接続していた。今は拒否する
        let err = test_connection(prof("mysql", &addr, r#","environment":"prod""#)).await.unwrap_err();
        assert!(err.contains("本番環境"), "{err}");
        // フォールバック不許可
        let err = test_connection(prof("mysql", &addr, r#","allowTlsFallback":false"#)).await.unwrap_err();
        assert!(err.contains("暗号化なしでは接続しません"), "{err}");
        // 検証モード
        let err = test_connection(prof("mysql", &addr, r#","tlsMode":"verify""#)).await.unwrap_err();
        assert!(err.contains("証明書を検証する設定"), "{err}");
    }

    async fn check_tls_server(engine: &str, addr: &str) {
        let ca = env("KIRISQL_TEST_TLS_CA").unwrap();
        let host = env("KIRISQL_TEST_TLS_HOST").unwrap();
        let port = addr.rsplit_once(':').unwrap().1;
        let by_name = format!("{host}:{port}");
        let ca_json = format!(r#","tlsCaFile":"{ca}""#);

        // 検証しない: 自己署名（未知の CA）でも暗号化してつながる
        let ok = test_connection(prof(engine, addr, r#","environment":"prod""#)).await.unwrap();
        assert!(!ok.contains("暗号化なし"), "{ok}");
        // 検証する・CA ファイルなし: OS の認証局では検証できないので失敗（平文にもならない）
        let err = test_connection(prof(engine, &by_name, r#","tlsMode":"verify""#)).await.unwrap_err();
        assert!(err.contains("証明書を検証する設定"), "{err}");
        // 検証する・CA ファイルあり・IP で接続: 証明書の名前と一致しないので失敗
        let err = test_connection(prof(engine, addr, &format!(r#","tlsMode":"verify"{ca_json}"#))).await.unwrap_err();
        assert!(err.contains("証明書を検証する設定"), "{err}");
        // 証明書の名前で接続すれば成功
        let ok = test_connection(prof(engine, &by_name, &format!(r#","tlsMode":"verify"{ca_json}"#))).await.unwrap();
        assert!(!ok.contains("暗号化なし"), "{ok}");
    }

    #[tokio::test]
    async fn mysql_certificate_verification() {
        let Some(addr) = env("KIRISQL_TEST_TLS_MYSQL") else { return };
        check_tls_server("mysql", &addr).await;
    }

    #[tokio::test]
    async fn pg_certificate_verification() {
        let Some(addr) = env("KIRISQL_TEST_TLS_PG") else { return };
        check_tls_server("postgresql", &addr).await;
    }
}

#[cfg(test)]
mod max_rows_tests {
    use super::*;

    #[test]
    fn resolve_max_rows_defaults_and_unlimited() {
        assert_eq!(resolve_max_rows(None), Some(MAX_QUERY_RESULT_ROWS));
        assert_eq!(resolve_max_rows(Some(0)), None);
        assert_eq!(resolve_max_rows(Some(100_000)), Some(100_000));
    }
}

/// 取得上限・メモリ保護での打ち切りを実 DB で確認する（KIRISQL_TEST_MYSQL_URL / KIRISQL_TEST_PG_URL が無ければスキップ）
#[cfg(test)]
mod stream_rows_tests {
    use super::*;
    use std::str::FromStr;

    const SERIES_MYSQL: &str = "WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 50000) SELECT n, REPEAT('x', 100) AS pad FROM s";
    const SERIES_PG: &str = "SELECT n, repeat('x', 100) AS pad FROM generate_series(1, 50000) AS n";

    #[tokio::test]
    async fn mysql_stops_at_cap_and_connection_stays_usable() {
        let Ok(url) = std::env::var("KIRISQL_TEST_MYSQL_URL") else {
            eprintln!("KIRISQL_TEST_MYSQL_URL 未設定のためスキップ");
            return;
        };
        let opts = MySqlConnectOptions::from_str(&url).unwrap();
        let mut conn = open_fresh_tab_mysql_conn(&opts, "", false).await.expect("connect");
        let _ = sqlx::Executor::execute(&mut conn, "SET SESSION cte_max_recursion_depth = 100000").await;
        let _ = sqlx::Executor::execute(&mut conn, "SET SESSION max_recursive_iterations = 100000").await;

        let r = execute_raw_mysql(&mut conn, SERIES_MYSQL, Some(1_000)).await;
        assert!(!r.is_error, "{}", r.status_message);
        assert_eq!(r.rows.len(), 1_000);
        assert!(r.truncated);
        assert_eq!(r.columns, vec!["n".to_string(), "pad".to_string()]);

        // 途中で読むのをやめた後も、同じ接続で次のクエリが正しく動く
        let r2 = execute_raw_mysql(&mut conn, "SELECT 42 AS x", Some(10)).await;
        assert!(!r2.is_error, "{}", r2.status_message);
        assert_eq!(*r2.rows, vec![vec![Some("42".to_string())]]);

        // ちょうど上限件数なら打ち切り扱いにしない
        let r3 = execute_raw_mysql(&mut conn, "SELECT 1 UNION ALL SELECT 2", Some(2)).await;
        assert_eq!(r3.rows.len(), 2);
        assert!(!r3.truncated);

        // 0 行でも列名が取れる
        let r4 = execute_raw_mysql(&mut conn, "SELECT 1 AS a FROM DUAL WHERE 1 = 0", None).await;
        assert!(!r4.is_error, "{}", r4.status_message);
        assert_eq!(r4.columns, vec!["a".to_string()]);

        // メモリ保護の打ち切り（サイズ上限を小さくして確認）
        let s = stream_rows(&mut conn, SERIES_MYSQL, None, 100_000, mysql_cell_to_string)
            .await
            .unwrap();
        assert_eq!(s.cut, Some(RowCut::Bytes));
        assert!(s.rows.len() < 50_000);
        let r5 = execute_raw_mysql(&mut conn, "SELECT 7", None).await;
        assert_eq!(*r5.rows, vec![vec![Some("7".to_string())]]);
    }

    #[tokio::test]
    async fn pg_stops_at_cap_and_connection_stays_usable() {
        let Ok(url) = std::env::var("KIRISQL_TEST_PG_URL") else {
            eprintln!("KIRISQL_TEST_PG_URL 未設定のためスキップ");
            return;
        };
        let opts = PgConnectOptions::from_str(&url).unwrap();
        let mut conn = open_fresh_tab_pg_conn(&opts, "", false).await.expect("connect");

        let r = execute_raw_pg(&mut conn, SERIES_PG, Some(1_000)).await;
        assert!(!r.is_error, "{}", r.status_message);
        assert_eq!(r.rows.len(), 1_000);
        assert!(r.truncated);

        let r2 = execute_raw_pg(&mut conn, "SELECT 42 AS x", Some(10)).await;
        assert!(!r2.is_error, "{}", r2.status_message);
        assert_eq!(*r2.rows, vec![vec![Some("42".to_string())]]);

        let r3 = execute_raw_pg(&mut conn, "SELECT 1 UNION ALL SELECT 2", Some(2)).await;
        assert_eq!(r3.rows.len(), 2);
        assert!(!r3.truncated);

        let r4 = execute_raw_pg(&mut conn, "SELECT 1 AS a WHERE false", None).await;
        assert!(!r4.is_error, "{}", r4.status_message);
        assert_eq!(r4.columns, vec!["a".to_string()]);

        let s = stream_rows(&mut conn, SERIES_PG, None, 100_000, pg_cell_to_string).await.unwrap();
        assert_eq!(s.cut, Some(RowCut::Bytes));
        let r5 = execute_raw_pg(&mut conn, "SELECT 7", None).await;
        assert_eq!(*r5.rows, vec![vec![Some("7".to_string())]]);

        // 取り出し途中で止めた後のトランザクションも正しく動く
        let b = execute_raw_pg(&mut conn, "BEGIN", None).await;
        assert!(!b.is_error);
        let r6 = execute_raw_pg(&mut conn, SERIES_PG, Some(5)).await;
        assert_eq!(r6.rows.len(), 5);
        let c = execute_raw_pg(&mut conn, "COMMIT", None).await;
        assert!(!c.is_error, "{}", c.status_message);
    }
}

/// テスト用: URL からセッションを1つ登録する（接続プール + 保護ロック状態のみ）
#[cfg(test)]
pub(crate) async fn test_session_for_url(state: &AppState, profile_id: &str, url: &str, is_read_only: bool) {
    let engine = if url.starts_with("postgres") { "postgresql" } else { "mysql" };
    let profile: ConnectionProfile = serde_json::from_value(serde_json::json!({
        "id": profile_id, "name": "test", "engine": engine, "isReadOnly": is_read_only,
    }))
    .expect("profile");
    let driver = if engine == "mysql" {
        DriverHandle::Mysql(MySqlPoolOptions::new().max_connections(2).connect(url).await.expect("mysql"))
    } else {
        DriverHandle::Postgres(PgPoolOptions::new().max_connections(2).connect(url).await.expect("pg"))
    };
    let sess = ActiveSession {
        profile,
        driver,
        active_schema: String::new(),
        available_schemas: vec![],
        mysql_opts: (engine == "mysql").then(|| url.parse::<MySqlConnectOptions>().expect("opts")),
        pg_opts: (engine != "mysql").then(|| url.parse::<PgConnectOptions>().expect("opts")),
        tab_mysql_conns: HashMap::new(),
        tab_pg_conns: HashMap::new(),
        tab_server_ids: HashMap::new(),
        tab_schemas: HashMap::new(),
        _tunnel: None,
        tls_disabled: false,
    };
    state.sessions.lock().await.insert(profile_id.to_string(), Arc::new(AsyncMutex::new(sess)));
}

/// テスト用: タブ接続を開く（実行中クエリ一覧のタブ判定の確認用）
#[cfg(test)]
pub(crate) async fn test_open_tab_conn(state: &AppState, profile_id: &str, tab_id: &str) {
    let arc = state.sessions.lock().await.get(profile_id).cloned().expect("session");
    let is_mysql = matches!(arc.lock().await.driver, DriverHandle::Mysql(_));
    if is_mysql {
        get_or_open_tab_mysql(&arc, tab_id).await.expect("tab mysql");
    } else {
        get_or_open_tab_pg(&arc, tab_id).await.expect("tab pg");
    }
}

/// JSON 形式の EXPLAIN が実 DB で取れることを確認する（KIRISQL_TEST_MYSQL_URL / KIRISQL_TEST_PG_URL が無ければスキップ）
#[cfg(test)]
mod explain_json_tests {
    use super::*;
    use std::str::FromStr;

    #[tokio::test]
    async fn mysql_json_plan_is_returned() {
        let Ok(url) = std::env::var("KIRISQL_TEST_MYSQL_URL") else {
            eprintln!("KIRISQL_TEST_MYSQL_URL 未設定のためスキップ");
            return;
        };
        let pool = MySqlPoolOptions::new()
            .connect_with(MySqlConnectOptions::from_str(&url).unwrap())
            .await
            .expect("connect");
        let (fmt, sql) = json_explain_sql(&DbEngine::Mysql, "SELECT 1 FROM information_schema.tables WHERE table_name = 'x'").unwrap();
        assert_eq!(fmt, "mysql");
        let r = execute_single_mysql(&pool, &sql).await;
        let text = first_cell_json(&r).unwrap_or_else(|| panic!("no json: {}", r.status_message));
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(v.get("query_block").is_some(), "{text}");
    }

    #[tokio::test]
    async fn pg_json_plan_is_returned() {
        let Ok(url) = std::env::var("KIRISQL_TEST_PG_URL") else {
            eprintln!("KIRISQL_TEST_PG_URL 未設定のためスキップ");
            return;
        };
        let pool = PgPoolOptions::new()
            .connect_with(PgConnectOptions::from_str(&url).unwrap())
            .await
            .expect("connect");
        let (fmt, sql) = json_explain_sql(&DbEngine::Postgresql, "SELECT * FROM pg_class WHERE relname = 'x'").unwrap();
        assert_eq!(fmt, "postgresql");
        let r = execute_single_pg(&pool, &sql).await;
        let text = first_cell_json(&r).unwrap_or_else(|| panic!("no json: {}", r.status_message));
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(v[0].get("Plan").is_some(), "{text}");
    }

    #[test]
    fn first_cell_json_rejects_non_json() {
        let mk = |cell: &str| QueryResult {
            columns: vec!["EXPLAIN".into()],
            rows: vec![vec![Some(cell.to_string())]].into(),
            affected_rows: None,
            status_message: String::new(),
            execution_time_ms: 0.0,
            is_error: false,
            truncated: false,
            column_types: Vec::new(),
        };
        assert!(first_cell_json(&mk("{\"query_block\":{}}")).is_some());
        assert!(first_cell_json(&mk("-> Table scan on t")).is_none());
        assert!(json_explain_sql(&DbEngine::Sqlite, "SELECT 1").is_none());
    }
}

#[cfg(test)]
mod target_spans_tests {
    use super::*;

    const SQL: &str = "SELECT '顧客' FROM a;\nUPDATE b SET x = 1 WHERE id = 1;\nDELETE FROM c;\n";

    fn targets(start: Option<usize>, end: Option<usize>, mode: &str) -> Vec<String> {
        resolve_target_spans(SQL, start, end, mode, &DbEngine::Mysql)
            .into_iter()
            .map(|s| s.statement)
            .collect()
    }

    fn char_pos(needle: &str) -> usize {
        SQL[..SQL.find(needle).unwrap()].chars().count()
    }

    #[test]
    fn caret_mode_targets_only_the_statement_under_the_caret() {
        let caret = Some(char_pos("b SET"));
        assert_eq!(targets(caret, None, "caret"), ["UPDATE b SET x = 1 WHERE id = 1"]);
        assert_eq!(
            targets(caret, None, "from_caret"),
            ["UPDATE b SET x = 1 WHERE id = 1", "DELETE FROM c"]
        );
        assert_eq!(targets(caret, None, "all").len(), 3);
        assert_eq!(targets(caret, None, "procedure"), [SQL.trim()]);
    }

    #[test]
    fn selection_wins_over_mode() {
        let (s, e) = (Some(char_pos("DELETE")), Some(char_pos("DELETE") + "DELETE FROM c;".len()));
        for mode in ["caret", "from_caret", "all"] {
            assert_eq!(targets(s, e, mode), ["DELETE FROM c"], "{mode}");
        }
        assert_eq!(targets(s, e, "procedure"), ["DELETE FROM c;"]);
    }
}
