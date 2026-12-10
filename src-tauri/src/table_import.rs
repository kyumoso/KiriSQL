//! CSV / Excel を既存テーブルへ直接取り込む。
//!
//! - ファイル読み込み: CSV/TSV は文字コード (UTF-8 / UTF-16 / Shift_JIS) を判別して文字列で返す。
//!   Excel (.xlsx / .xlsm / .xls / .ods) は全シートを文字列の表にして返す。
//! - 取り込み: 列名と行 (NULL は None) を受け取り、1 トランザクションでまとめて INSERT する。
//!   値はすべてバインド変数で渡す (SQL 文字列に値を埋め込まない)。
//!   失敗したまとまりはセーブポイントまで戻して 1 行ずつやり直し、どの行が失敗したかを返す。
//!   「エラー行をスキップ」なら失敗行だけ飛ばして残りをコミット、そうでなければ全体をロールバックする。

use crate::db::{AppState, DriverHandle};
use crate::models::DbEngine;
use rusqlite::Connection as SqliteConn;
use serde::{Deserialize, Serialize};
use sqlx::pool::PoolConnection;
use sqlx::{Executor, MySql, Postgres, Row};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use tauri::{AppHandle, Emitter};

// MARK: - ファイル読み込み

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSheet {
    pub name: String,
    pub rows: Vec<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSource {
    /// "text" (CSV/TSV) または "workbook" (Excel)
    pub kind: String,
    pub text: Option<String>,
    /// 判別した文字コード (text のとき)
    pub encoding: Option<String>,
    pub sheets: Vec<ImportSheet>,
}

const WORKBOOK_EXTS: [&str; 5] = ["xlsx", "xlsm", "xlsb", "xls", "ods"];

pub fn load_import_file(path: &str) -> Result<ImportSource, String> {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if WORKBOOK_EXTS.contains(&ext.as_str()) {
        let sheets = read_workbook(path)?;
        return Ok(ImportSource {
            kind: "workbook".into(),
            text: None,
            encoding: None,
            sheets,
        });
    }
    let bytes = std::fs::read(path).map_err(|e| format!("ファイル読込失敗: {e}"))?;
    let (text, encoding) = decode_text(&bytes);
    Ok(ImportSource {
        kind: "text".into(),
        text: Some(text),
        encoding: Some(encoding.into()),
        sheets: vec![],
    })
}

/// BOM → UTF-8 として正しいか → Shift_JIS の順に判別して文字列にする。
/// 日本語版 Excel の「CSV (コンマ区切り)」は Shift_JIS (CP932) で保存されるため。
pub fn decode_text(bytes: &[u8]) -> (String, &'static str) {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (String::from_utf8_lossy(&bytes[3..]).into_owned(), "UTF-8 (BOM)");
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (s, _, _) = encoding_rs::UTF_16LE.decode(bytes);
        return (s.into_owned(), "UTF-16LE");
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (s, _, _) = encoding_rs::UTF_16BE.decode(bytes);
        return (s.into_owned(), "UTF-16BE");
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return (s.to_string(), "UTF-8");
    }
    let (s, _, _) = encoding_rs::SHIFT_JIS.decode(bytes);
    (s.into_owned(), "Shift_JIS")
}

fn read_workbook(path: &str) -> Result<Vec<ImportSheet>, String> {
    use calamine::{open_workbook_auto, Reader};
    let mut wb = open_workbook_auto(path).map_err(|e| format!("Excel ファイルを開けません: {e}"))?;
    let names = wb.sheet_names().to_vec();
    let mut out = Vec::new();
    for name in names {
        let range = match wb.worksheet_range(&name) {
            Ok(r) => r,
            // グラフシートなど表でないシートは飛ばす
            Err(_) => continue,
        };
        let rows: Vec<Vec<String>> = range
            .rows()
            .map(|r| r.iter().map(excel_cell_to_string).collect())
            .collect();
        out.push(ImportSheet { name, rows });
    }
    if out.is_empty() {
        return Err("読み込めるシートがありません".into());
    }
    Ok(out)
}

/// Excel のセルを DB に渡す文字列にする。日付は ISO 形式、整数値の小数点 (.0) は落とす。
pub fn excel_cell_to_string(c: &calamine::Data) -> String {
    use calamine::Data;
    match c {
        Data::Empty => String::new(),
        Data::String(s) => s.clone(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => format_excel_number(*f),
        Data::Bool(b) => if *b { "true".into() } else { "false".into() },
        Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("#{e:?}"),
        Data::DateTime(dt) => {
            let Some(ndt) = dt.as_datetime() else {
                return format_excel_number(dt.as_f64());
            };
            // Excel の時刻は浮動小数で持つため 12:29:59.9999 のようになる。秒に丸める
            let ndt = ndt + chrono::Duration::milliseconds(500);
            let time = ndt.format("%H:%M:%S").to_string();
            if dt.is_duration() || dt.as_f64() < 1.0 {
                time
            } else if time == "00:00:00" {
                ndt.format("%Y-%m-%d").to_string()
            } else {
                ndt.format("%Y-%m-%d %H:%M:%S").to_string()
            }
        }
    }
}

fn format_excel_number(f: f64) -> String {
    if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e15 {
        format!("{}", f as i64)
    } else {
        // Rust の f64 表示は元の値に戻る最短表記 (0.1 は 0.1 のまま)
        format!("{f}")
    }
}

// MARK: - 取り込み

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportRowError {
    /// 渡された rows 内の位置 (0 始まり)
    pub row_index: usize,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    /// コミットされた行数 (ロールバックしたら 0)
    pub inserted: usize,
    /// 失敗した行の総数
    pub failed_count: usize,
    /// 失敗した行 (先頭 MAX_REPORTED_ERRORS 件)
    pub errors: Vec<ImportRowError>,
    /// 全体をロールバックした (エラーで中止 or 中断)
    pub rolled_back: bool,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgressEvent {
    pub job_id: String,
    pub processed: usize,
    pub total: usize,
    pub failed: usize,
}

const MAX_REPORTED_ERRORS: usize = 1000;
/// 1 文あたりの最大行数・最大バインド数 (MySQL / PostgreSQL のプレースホルダ上限 65535 未満)
const MAX_ROWS_PER_STMT: usize = 500;
const MAX_PARAMS_PER_STMT: usize = 30_000;

fn cancel_flags() -> &'static StdMutex<HashMap<String, Arc<AtomicBool>>> {
    static FLAGS: OnceLock<StdMutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    FLAGS.get_or_init(|| StdMutex::new(HashMap::new()))
}

pub fn cancel_import(job_id: &str) {
    if let Some(f) = cancel_flags().lock().unwrap().get(job_id) {
        f.store(true, Ordering::SeqCst);
    }
}

pub fn quote_ident(name: &str, engine: &DbEngine) -> String {
    match engine {
        DbEngine::Mysql => format!("`{}`", name.replace('`', "``")),
        _ => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}

fn qualified_table(schema: &str, table: &str, engine: &DbEngine) -> String {
    if schema.is_empty() {
        quote_ident(table, engine)
    } else {
        format!("{}.{}", quote_ident(schema, engine), quote_ident(table, engine))
    }
}

/// 取り込み先。BEGIN / SAVEPOINT などの制御文と、複数行 INSERT を実行できればよい。
trait ImportTarget {
    async fn exec(&mut self, sql: &str) -> Result<(), String>;
    async fn insert(&mut self, rows: &[Vec<Option<String>>]) -> Result<(), String>;
}

struct MysqlTarget {
    conn: PoolConnection<MySql>,
    head: String,
    ncols: usize,
}

impl ImportTarget for MysqlTarget {
    async fn exec(&mut self, sql: &str) -> Result<(), String> {
        (&mut *self.conn).execute(sql).await.map(|_| ()).map_err(|e| e.to_string())
    }
    async fn insert(&mut self, rows: &[Vec<Option<String>>]) -> Result<(), String> {
        let tuple = format!("({})", vec!["?"; self.ncols].join(", "));
        let sql = format!("{} VALUES {}", self.head, vec![tuple; rows.len()].join(", "));
        let mut q = sqlx::query(&sql);
        for r in rows {
            for v in r {
                q = q.bind(v.clone());
            }
        }
        q.execute(&mut *self.conn).await.map(|_| ()).map_err(|e| e.to_string())
    }
}

struct PgTarget {
    conn: PoolConnection<Postgres>,
    head: String,
    /// 列の型 (CAST 先)。文字列で送った値をサーバー側で列の型へ変換させる
    col_types: Vec<String>,
}

impl ImportTarget for PgTarget {
    async fn exec(&mut self, sql: &str) -> Result<(), String> {
        (&mut *self.conn).execute(sql).await.map(|_| ()).map_err(|e| e.to_string())
    }
    async fn insert(&mut self, rows: &[Vec<Option<String>>]) -> Result<(), String> {
        let mut n = 0;
        let tuples: Vec<String> = rows
            .iter()
            .map(|_| {
                let cells: Vec<String> = self
                    .col_types
                    .iter()
                    .map(|t| {
                        n += 1;
                        format!("CAST(${n} AS {t})")
                    })
                    .collect();
                format!("({})", cells.join(", "))
            })
            .collect();
        let sql = format!("{} VALUES {}", self.head, tuples.join(", "));
        let mut q = sqlx::query(&sql);
        for r in rows {
            for v in r {
                q = q.bind(v.clone());
            }
        }
        q.execute(&mut *self.conn).await.map(|_| ()).map_err(|e| e.to_string())
    }
}

struct SqliteTarget<'a> {
    conn: &'a SqliteConn,
    head: String,
    ncols: usize,
}

impl ImportTarget for SqliteTarget<'_> {
    async fn exec(&mut self, sql: &str) -> Result<(), String> {
        self.conn.execute_batch(sql).map_err(|e| e.to_string())
    }
    async fn insert(&mut self, rows: &[Vec<Option<String>>]) -> Result<(), String> {
        let tuple = format!("({})", vec!["?"; self.ncols].join(", "));
        let sql = format!("{} VALUES {}", self.head, vec![tuple; rows.len()].join(", "));
        let params = rows.iter().flat_map(|r| r.iter());
        self.conn
            .execute(&sql, rusqlite::params_from_iter(params))
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

/// 取り込み本体。どの DB でも同じ手順:
/// BEGIN → まとまりごとに SAVEPOINT + INSERT → 失敗したら SAVEPOINT へ戻して 1 行ずつ → COMMIT
async fn run_import<T: ImportTarget>(
    target: &mut T,
    rows: &[Vec<Option<String>>],
    skip_errors: bool,
    chunk_rows: usize,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(usize, usize),
) -> Result<ImportReport, String> {
    let mut report = ImportReport::default();
    target.exec("BEGIN").await?;
    let mut processed = 0usize;
    let mut inserted = 0usize;

    for chunk in rows.chunks(chunk_rows.max(1)) {
        if cancel.load(Ordering::SeqCst) {
            let _ = target.exec("ROLLBACK").await;
            report.cancelled = true;
            report.rolled_back = true;
            return Ok(report);
        }
        let base = processed;
        target.exec("SAVEPOINT kiri_import_chunk").await?;
        match target.insert(chunk).await {
            Ok(()) => {
                target.exec("RELEASE SAVEPOINT kiri_import_chunk").await?;
                inserted += chunk.len();
            }
            Err(_) => {
                target.exec("ROLLBACK TO SAVEPOINT kiri_import_chunk").await?;
                // どの行が悪いのか 1 行ずつやり直して特定する
                for (i, row) in chunk.iter().enumerate() {
                    target.exec("SAVEPOINT kiri_import_row").await?;
                    match target.insert(std::slice::from_ref(row)).await {
                        Ok(()) => {
                            target.exec("RELEASE SAVEPOINT kiri_import_row").await?;
                            inserted += 1;
                        }
                        Err(msg) => {
                            target.exec("ROLLBACK TO SAVEPOINT kiri_import_row").await?;
                            report.failed_count += 1;
                            if report.errors.len() < MAX_REPORTED_ERRORS {
                                report.errors.push(ImportRowError {
                                    row_index: base + i,
                                    message: msg,
                                });
                            }
                            if !skip_errors {
                                let _ = target.exec("ROLLBACK").await;
                                report.rolled_back = true;
                                return Ok(report);
                            }
                        }
                    }
                }
                target.exec("RELEASE SAVEPOINT kiri_import_chunk").await?;
            }
        }
        processed += chunk.len();
        on_progress(processed, report.failed_count);
    }

    if let Err(e) = target.exec("COMMIT").await {
        let _ = target.exec("ROLLBACK").await;
        return Err(format!("コミットに失敗しました: {e}"));
    }
    report.inserted = inserted;
    Ok(report)
}

fn chunk_rows_for(ncols: usize) -> usize {
    (MAX_PARAMS_PER_STMT / ncols.max(1)).clamp(1, MAX_ROWS_PER_STMT)
}

#[allow(clippy::too_many_arguments)]
pub async fn import_table_rows(
    app: &AppHandle,
    state: &AppState,
    profile_id: &str,
    job_id: &str,
    schema: &str,
    table: &str,
    columns: Vec<String>,
    rows: Vec<Vec<Option<String>>>,
    skip_errors: bool,
) -> Result<ImportReport, String> {
    if columns.is_empty() {
        return Err("取り込む列がありません".into());
    }
    if let Some((i, _)) = rows.iter().enumerate().find(|(_, r)| r.len() != columns.len()) {
        return Err(format!("{} 行目の値の数が列数と合いません", i + 1));
    }
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let sess = arc.lock().await;
    if sess.profile.is_read_only {
        return Err("保護ロックが有効なため取り込みできません。ロックを外してからやり直してください。".into());
    }
    let engine = sess.profile.engine.clone();

    let cancel = Arc::new(AtomicBool::new(false));
    cancel_flags()
        .lock()
        .unwrap()
        .insert(job_id.to_string(), cancel.clone());
    let total = rows.len();
    let jid = job_id.to_string();
    let progress = |processed: usize, failed: usize| {
        let _ = app.emit(
            "table-import-progress",
            ImportProgressEvent { job_id: jid.clone(), processed, total, failed },
        );
    };

    let qtable = qualified_table(schema, table, &engine);
    let col_list = columns
        .iter()
        .map(|c| quote_ident(c, &engine))
        .collect::<Vec<_>>()
        .join(", ");
    let head = format!("INSERT INTO {qtable} ({col_list})");
    let chunk = chunk_rows_for(columns.len());

    let result = match &sess.driver {
        DriverHandle::Mysql(pool) => {
            let pool = pool.clone();
            drop(sess);
            let conn = pool.acquire().await.map_err(|e| format!("MySQL接続取得エラー: {e}"))?;
            let mut t = MysqlTarget { conn, head, ncols: columns.len() };
            run_import(&mut t, &rows, skip_errors, chunk, &cancel, progress).await
        }
        DriverHandle::Postgres(pool) => {
            let pool = pool.clone();
            drop(sess);
            let mut conn = pool
                .acquire()
                .await
                .map_err(|e| format!("PostgreSQL接続取得エラー: {e}"))?;
            let col_types = pg_column_types(&mut conn, &qtable, &columns).await?;
            let mut t = PgTarget { conn, head, col_types };
            run_import(&mut t, &rows, skip_errors, chunk, &cancel, progress).await
        }
        DriverHandle::Sqlite(m) => {
            let guard = m.lock().map_err(|e| format!("SQLiteロックエラー: {e}"))?;
            let mut t = SqliteTarget { conn: &guard, head, ncols: columns.len() };
            // SQLite の実装は待ちが発生しない (同期処理) ので、その場で完了まで進める
            futures_util::FutureExt::now_or_never(run_import(
                &mut t, &rows, skip_errors, chunk, &cancel, progress,
            ))
            .unwrap_or_else(|| Err("SQLite 取り込みが完了しませんでした".into()))
        }
    };
    cancel_flags().lock().unwrap().remove(job_id);
    result
}

/// 列ごとの型名 (typmod なし)。varchar(10) の長さ超過などは CAST で切り詰めず、代入時のエラーにするため
async fn pg_column_types(
    conn: &mut PoolConnection<Postgres>,
    qtable: &str,
    columns: &[String],
) -> Result<Vec<String>, String> {
    let rows = sqlx::query(
        "SELECT a.attname::text, format_type(a.atttypid, NULL) FROM pg_attribute a \
         WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped",
    )
    .bind(qtable)
    .fetch_all(&mut **conn)
    .await
    .map_err(|e| format!("列の型を取得できません: {e}"))?;
    let map: HashMap<String, String> = rows
        .iter()
        .map(|r| (r.get::<String, _>(0), r.get::<String, _>(1)))
        .collect();
    columns
        .iter()
        .map(|c| {
            map.get(c)
                .cloned()
                .ok_or_else(|| format!("列 {c} がテーブルにありません"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(v: &[&[Option<&str>]]) -> Vec<Vec<Option<String>>> {
        v.iter()
            .map(|r| r.iter().map(|c| c.map(|s| s.to_string())).collect())
            .collect()
    }

    #[test]
    fn decodes_utf8_and_shift_jis() {
        assert_eq!(decode_text("a,あ".as_bytes()), ("a,あ".to_string(), "UTF-8"));
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend_from_slice("x".as_bytes());
        assert_eq!(decode_text(&bom).1, "UTF-8 (BOM)");
        let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode("名前,東京");
        assert_eq!(decode_text(&sjis), ("名前,東京".to_string(), "Shift_JIS"));
    }

    #[test]
    fn formats_excel_numbers() {
        assert_eq!(format_excel_number(42.0), "42");
        assert_eq!(format_excel_number(0.1), "0.1");
        assert_eq!(format_excel_number(-3.5), "-3.5");
    }

    #[test]
    fn reads_xlsx_cells_as_text() {
        use rust_xlsxwriter::{ExcelDateTime, Format, Workbook};
        let path = std::env::temp_dir().join(format!("kiri_imp_{}.xlsx", std::process::id()));
        let mut wb = Workbook::new();
        let ws = wb.add_worksheet().set_name("顧客").unwrap();
        let datefmt = Format::new().set_num_format("yyyy/mm/dd");
        let dtfmt = Format::new().set_num_format("yyyy/mm/dd hh:mm:ss");
        ws.write_string(0, 0, "コード").unwrap();
        ws.write_string(0, 1, "金額").unwrap();
        ws.write_string(0, 2, "日付").unwrap();
        ws.write_string(0, 3, "日時").unwrap();
        ws.write_string(1, 0, "0012").unwrap();
        ws.write_number(1, 1, 1500.0).unwrap();
        ws.write_datetime_with_format(1, 2, &ExcelDateTime::from_ymd(2024, 3, 9).unwrap(), &datefmt).unwrap();
        ws.write_datetime_with_format(1, 3, &ExcelDateTime::parse_from_str("2024-03-09 13:05:07").unwrap(), &dtfmt).unwrap();
        ws.write_number(2, 1, 0.25).unwrap();
        wb.add_worksheet().set_name("空").unwrap();
        wb.save(&path).unwrap();
        let src = load_import_file(path.to_str().unwrap()).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(src.kind, "workbook");
        assert_eq!(src.sheets[0].name, "顧客");
        assert_eq!(src.sheets[0].rows[1], vec!["0012", "1500", "2024-03-09", "2024-03-09 13:05:07"]);
        assert_eq!(src.sheets[0].rows[2][1], "0.25");
    }

    #[test]
    fn chunk_size_respects_param_limit() {
        assert_eq!(chunk_rows_for(3), 500);
        assert_eq!(chunk_rows_for(200), 150);
        assert_eq!(chunk_rows_for(100_000), 1);
    }

    fn sqlite_db() -> SqliteConn {
        let c = SqliteConn::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT);
             INSERT INTO t VALUES (1, 'existing', NULL);",
        )
        .unwrap();
        c
    }

    fn run_sqlite(c: &SqliteConn, data: &[Vec<Option<String>>], skip: bool, chunk: usize) -> ImportReport {
        let mut t = SqliteTarget {
            conn: c,
            head: "INSERT INTO \"main\".\"t\" (\"id\", \"name\", \"note\")".into(),
            ncols: 3,
        };
        let cancel = AtomicBool::new(false);
        futures_util::FutureExt::now_or_never(run_import(&mut t, data, skip, chunk, &cancel, |_, _| {}))
            .unwrap()
            .unwrap()
    }

    fn count(c: &SqliteConn) -> i64 {
        c.query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn sqlite_skip_errors_keeps_good_rows() {
        let c = sqlite_db();
        let data = rows(&[
            &[Some("2"), Some("a"), None],
            &[Some("1"), Some("dup"), None], // 主キー重複
            &[Some("3"), None, None],        // NOT NULL 違反
            &[Some("4"), Some("it's"), Some("x")],
        ]);
        let r = run_sqlite(&c, &data, true, 2);
        assert_eq!(r.inserted, 2);
        assert_eq!(r.failed_count, 2);
        assert_eq!(r.errors.iter().map(|e| e.row_index).collect::<Vec<_>>(), vec![1, 2]);
        assert!(!r.rolled_back);
        assert_eq!(count(&c), 3);
        let name: String = c.query_row("SELECT name FROM t WHERE id = 4", [], |r| r.get(0)).unwrap();
        assert_eq!(name, "it's");
    }

    #[test]
    fn sqlite_all_or_nothing_rolls_back() {
        let c = sqlite_db();
        let data = rows(&[
            &[Some("2"), Some("a"), None],
            &[Some("3"), Some("b"), None],
            &[Some("1"), Some("dup"), None],
        ]);
        let r = run_sqlite(&c, &data, false, 500);
        assert!(r.rolled_back);
        assert_eq!(r.inserted, 0);
        assert_eq!(r.errors[0].row_index, 2);
        assert_eq!(count(&c), 1);
    }

    #[test]
    fn sqlite_cancel_rolls_back() {
        let c = sqlite_db();
        let data = rows(&[&[Some("2"), Some("a"), None], &[Some("3"), Some("b"), None]]);
        let mut t = SqliteTarget { conn: &c, head: "INSERT INTO t (id, name, note)".into(), ncols: 3 };
        let cancel = AtomicBool::new(false);
        let r = futures_util::FutureExt::now_or_never(run_import(&mut t, &data, true, 1, &cancel, |_, _| {
            cancel.store(true, Ordering::SeqCst)
        }))
        .unwrap()
        .unwrap();
        assert!(r.cancelled && r.rolled_back);
        assert_eq!(count(&c), 1);
    }

    /// 実 DB での確認。KIRISQL_TEST_MYSQL_URL / KIRISQL_TEST_PG_URL が無ければ何もしない
    #[tokio::test]
    async fn real_db_import() {
        if let Ok(url) = std::env::var("KIRISQL_TEST_MYSQL_URL") {
            let pool = sqlx::MySqlPool::connect(&url).await.unwrap();
            sqlx::raw_sql(
                "DROP TABLE IF EXISTS kiri_imp; CREATE TABLE kiri_imp (id INT PRIMARY KEY, name VARCHAR(5) NOT NULL, amount DECIMAL(10,2), d DATE, flag TINYINT(1)) ENGINE=InnoDB",
            )
            .execute(&pool)
            .await
            .unwrap();
            let conn = pool.acquire().await.unwrap();
            let mut t = MysqlTarget {
                conn,
                head: "INSERT INTO `kiri_imp` (`id`, `name`, `amount`, `d`, `flag`)".into(),
                ncols: 5,
            };
            let data = rows(&[
                &[Some("1"), Some("あいう"), Some("12.5"), Some("2024-01-05"), Some("1")],
                &[Some("x"), Some("bad"), None, None, None],          // 数値でない
                &[Some("3"), Some("toolong"), None, None, None],      // 長さ超過
                &[Some("4"), Some("o'k\\"), None, Some("2024/2/3"), Some("0")],
            ]);
            let cancel = AtomicBool::new(false);
            let r = run_import(&mut t, &data, true, 500, &cancel, |_, _| {}).await.unwrap();
            assert_eq!((r.inserted, r.failed_count), (2, 2), "{r:?}");
            let got: Vec<(i32, String)> = sqlx::query_as("SELECT id, name FROM kiri_imp ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(got, vec![(1, "あいう".into()), (4, "o'k\\".into())]);
        }
        if let Ok(url) = std::env::var("KIRISQL_TEST_PG_URL") {
            let pool = sqlx::PgPool::connect(&url).await.unwrap();
            sqlx::raw_sql(
                "DROP TABLE IF EXISTS kiri_imp; CREATE TABLE kiri_imp (id int PRIMARY KEY, name varchar(5) NOT NULL, amount numeric(10,2), d date, flag boolean, j jsonb, s serial)",
            )
            .execute(&pool)
            .await
            .unwrap();
            let mut conn = pool.acquire().await.unwrap();
            let cols: Vec<String> = ["id", "name", "amount", "d", "flag", "j"].iter().map(|s| s.to_string()).collect();
            let col_types = pg_column_types(&mut conn, "\"public\".\"kiri_imp\"", &cols).await.unwrap();
            assert_eq!(col_types[1], "character varying");
            let mut t = PgTarget {
                conn,
                head: "INSERT INTO \"public\".\"kiri_imp\" (\"id\", \"name\", \"amount\", \"d\", \"flag\", \"j\")".into(),
                col_types,
            };
            let data = rows(&[
                &[Some("1"), Some("あいう"), Some("12.5"), Some("2024-01-05"), Some("true"), Some("{\"a\":1}")],
                &[Some("x"), Some("bad"), None, None, None, None],
                &[Some("3"), Some("toolong"), None, None, None, None],
                &[Some("4"), Some("o'k"), None, Some("2024/2/3"), Some("0"), None],
            ]);
            let cancel = AtomicBool::new(false);
            let r = run_import(&mut t, &data, true, 500, &cancel, |_, _| {}).await.unwrap();
            assert_eq!((r.inserted, r.failed_count), (2, 2), "{r:?}");
            let j: serde_json::Value = sqlx::query_scalar("SELECT j FROM kiri_imp WHERE id = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(j["a"], 1);
            // 全件ロールバック
            let data = rows(&[
                &[Some("10"), Some("a"), None, None, None, None],
                &[Some("1"), Some("dup"), None, None, None, None],
            ]);
            let r = run_import(&mut t, &data, false, 500, &cancel, |_, _| {}).await.unwrap();
            assert!(r.rolled_back);
            let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM kiri_imp").fetch_one(&pool).await.unwrap();
            assert_eq!(n, 2);
        }
    }
}
