//! テーブル間データ差分。
//!
//! 以前は両方のテーブルの全行を画面側 (WebView) へ送り、TypeScript で突き合わせていた。
//! 10 万行同士だと、行の受け渡しだけで 0.5 秒ほどと数十 MB のメモリを使っていたため、
//! 取得・比較・同期 SQL の生成を Rust 側で行い、画面には表示する先頭の差分と件数だけを返す。
//! 同期 SQL の全文は Rust 側に残し、反映 (execute_dml_batch) やコピーのときだけ使う。
//!
//! 比較の規則とエラー文言は以前の src/dataDiff.ts の computeDataDiff と同じ。

use crate::db::{self, AppState};
use crate::models::DbEngine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

pub type Row = Vec<Option<String>>;

/// 比較の片側（列名と行）
#[derive(Debug, Clone, Default)]
pub struct DiffSide {
    pub columns: Vec<String>,
    pub rows: Vec<Row>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiffEntry {
    pub kind: &'static str,
    pub key: String,
    pub src_row: Option<Row>,
    pub tgt_row: Option<Row>,
    pub changed_cols: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DiffOutcome {
    pub columns: Vec<String>,
    pub diffs: Vec<DiffEntry>,
    pub stmts: Vec<String>,
}

/// MySQL はバックスラッシュと改行もエスケープする（excelClipboard.ts の escapeSqlStringLiteral と同じ）
pub fn escape_sql_string_literal(val: &str, engine: &DbEngine) -> String {
    let mut out = String::with_capacity(val.len() + 2);
    out.push('\'');
    for ch in val.chars() {
        match ch {
            '\'' => out.push_str("''"),
            '\\' if *engine == DbEngine::Mysql => out.push_str("\\\\"),
            '\r' if *engine == DbEngine::Mysql => out.push_str("\\r"),
            '\n' if *engine == DbEngine::Mysql => out.push_str("\\n"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

/// excelClipboard.ts の quoteIdent と同じ
pub fn quote_ident(name: &str, engine: &DbEngine) -> String {
    if *engine == DbEngine::Mysql {
        format!("`{}`", name.replace('`', "``"))
    } else {
        format!("\"{}\"", name.replace('"', "\"\""))
    }
}

/// 比較元（正）と比較先の行を主キーで突き合わせ、差分と、比較先を比較元にそろえる同期 SQL を作る。
/// 行の対応が確実に取れないとき（主キーなし・列不足・キー重複）は、誤った UPDATE / DELETE を出さないよう
/// 比較そのものをエラーにする。
pub fn compute_data_diff(
    src: &DiffSide,
    tgt: &DiffSide,
    pk_cols: &[String],
    engine: &DbEngine,
    q_tgt: &str,
) -> Result<DiffOutcome, String> {
    if pk_cols.is_empty() {
        return Err("比較元に主キーがないため比較できません（行の対応が取れず、誤った同期SQLになるため）。".to_string());
    }
    let cols = &src.columns;

    // 比較先の列を比較元の列名に合わせて並べ直す（列順が違うテーブルでも正しく比べるため）
    let mut tgt_idx_by_name: HashMap<String, usize> = HashMap::new();
    for (i, c) in tgt.columns.iter().enumerate() {
        tgt_idx_by_name.insert(c.to_lowercase(), i);
    }
    let tgt_col_idx: Vec<Option<usize>> =
        cols.iter().map(|c| tgt_idx_by_name.get(&c.to_lowercase()).copied()).collect();
    let missing: Vec<&str> = cols
        .iter()
        .zip(&tgt_col_idx)
        .filter(|(_, i)| i.is_none())
        .map(|(c, _)| c.as_str())
        .collect();
    if !missing.is_empty() {
        return Err(format!("比較先に無い列があるため比較できません: {}", missing.join(", ")));
    }
    // 列順が同じなら並べ直さずにそのまま使う
    let same_order = tgt_col_idx.iter().enumerate().all(|(i, ti)| *ti == Some(i));
    let reordered: Vec<Row>;
    let tgt_rows: &[Row] = if same_order {
        &tgt.rows
    } else {
        reordered = tgt
            .rows
            .iter()
            .map(|r| tgt_col_idx.iter().map(|ti| r.get(ti.unwrap()).cloned().flatten()).collect())
            .collect();
        &reordered
    };

    let mut key_indices = Vec::with_capacity(pk_cols.len());
    for pk in pk_cols {
        let lpk = pk.to_lowercase();
        match cols.iter().position(|c| c.to_lowercase() == lpk) {
            Some(i) => key_indices.push(i),
            None => return Err("主キー列が取得結果に見つからないため比較できません。".to_string()),
        }
    }
    // 行はコピーせず参照で突き合わせる（10 万行で数十万回の文字列コピーを避ける）
    fn cell(r: &Row, i: usize) -> Option<&str> {
        r.get(i).and_then(|v| v.as_deref())
    }
    fn row_key<'a>(r: &'a Row, key_indices: &[usize]) -> Vec<Option<&'a str>> {
        key_indices.iter().map(|&i| cell(r, i)).collect()
    }

    // 取得順（主キー順）を保つため、行の位置の索引を持つ
    let mut src_pos: HashMap<Vec<Option<&str>>, usize> = HashMap::with_capacity(src.rows.len());
    for (i, r) in src.rows.iter().enumerate() {
        src_pos.insert(row_key(r, &key_indices), i);
    }
    let mut tgt_pos: HashMap<Vec<Option<&str>>, usize> = HashMap::with_capacity(tgt_rows.len());
    for (i, r) in tgt_rows.iter().enumerate() {
        tgt_pos.insert(row_key(r, &key_indices), i);
    }
    if src_pos.len() != src.rows.len() || tgt_pos.len() != tgt_rows.len() {
        return Err("主キーが重複している行があるため比較できません（比較元の主キーが比較先で一意でない可能性があります）。".to_string());
    }

    let lit = |v: Option<&str>| match v {
        None => "NULL".to_string(),
        Some(s) => escape_sql_string_literal(s, engine),
    };
    let q_cols: Vec<String> = cols.iter().map(|c| quote_ident(c, engine)).collect();
    let q_col_list = q_cols.join(", ");
    let where_key = |r: &Row| -> String {
        key_indices
            .iter()
            .map(|&ki| match cell(r, ki) {
                None => format!("{} IS NULL", q_cols[ki]),
                Some(v) => format!("{} = {}", q_cols[ki], escape_sql_string_literal(v, engine)),
            })
            .collect::<Vec<_>>()
            .join(" AND ")
    };
    // 画面側の行の識別に使う（以前の JSON.stringify と同じ形）
    let key_json = |k: &Vec<Option<&str>>| serde_json::to_string(k).unwrap_or_default();
    let full_row = |r: &Row| -> Row { (0..cols.len()).map(|ci| cell(r, ci).map(str::to_string)).collect() };

    let mut diffs = Vec::new();
    let mut stmts = Vec::new();
    // 重複が無いことは確認済みなので、取得順にたどれば以前の Map の挿入順と同じになる
    for s_row in &src.rows {
        let k = row_key(s_row, &key_indices);
        match tgt_pos.get(&k) {
            None => {
                let vals: Vec<String> = (0..cols.len()).map(|ci| lit(cell(s_row, ci))).collect();
                stmts.push(format!("INSERT INTO {q_tgt} ({q_col_list}) VALUES ({});", vals.join(", ")));
                diffs.push(DiffEntry {
                    kind: "added",
                    key: key_json(&k),
                    src_row: Some(s_row.clone()),
                    tgt_row: None,
                    changed_cols: Vec::new(),
                });
            }
            Some(&ti) => {
                let t_row = &tgt_rows[ti];
                let differs = (0..cols.len()).any(|ci| cell(s_row, ci) != cell(t_row, ci));
                if differs {
                    let chg: Vec<usize> = (0..cols.len()).filter(|&ci| cell(s_row, ci) != cell(t_row, ci)).collect();
                    let sets: Vec<String> = chg
                        .iter()
                        .map(|&ci| format!("{} = {}", q_cols[ci], lit(cell(s_row, ci))))
                        .collect();
                    stmts.push(format!("UPDATE {q_tgt} SET {} WHERE {};", sets.join(", "), where_key(t_row)));
                    diffs.push(DiffEntry {
                        kind: "changed",
                        key: key_json(&k),
                        src_row: Some(s_row.clone()),
                        tgt_row: Some(full_row(t_row)),
                        changed_cols: chg,
                    });
                }
            }
        }
    }
    for t_row in tgt_rows {
        let k = row_key(t_row, &key_indices);
        if !src_pos.contains_key(&k) {
            stmts.push(format!("DELETE FROM {q_tgt} WHERE {};", where_key(t_row)));
            diffs.push(DiffEntry {
                kind: "deleted",
                key: key_json(&k),
                src_row: None,
                tgt_row: Some(full_row(t_row)),
                changed_cols: Vec::new(),
            });
        }
    }
    Ok(DiffOutcome {
        columns: cols.clone(),
        diffs,
        stmts,
    })
}

// MARK: - コマンド

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataDiffRequest {
    pub profile_id: String,
    pub job_id: String,
    /// クォート済みの比較元テーブル名
    pub q_src: String,
    /// クォート済みの比較先テーブル名（同期 SQL の対象）
    pub q_tgt: String,
    /// 比較元テーブルの主キー列名
    pub pk_cols: Vec<String>,
    /// 0 行の結果には列名が付かないことがあるので、テーブル定義の列名で補う
    pub src_columns: Vec<String>,
    pub tgt_columns: Vec<String>,
    /// 画面に返す差分・同期 SQL の件数
    pub display_limit: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataDiffResponse {
    pub columns: Vec<String>,
    /// 先頭 display_limit 件の差分
    pub diffs: Vec<DiffEntry>,
    /// 先頭 display_limit 文の同期 SQL
    pub stmts_preview: Vec<String>,
    pub total_diffs: usize,
    pub added: usize,
    pub changed: usize,
    pub deleted: usize,
    pub src_rows: usize,
    pub tgt_rows: usize,
    /// 全文を取り出す・反映するときの識別子
    pub diff_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DataDiffProgress {
    job_id: String,
    phase: &'static str,
    src_done: usize,
    src_total: Option<usize>,
    tgt_done: usize,
    tgt_total: Option<usize>,
}

fn cancels() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static M: std::sync::OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = std::sync::OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 同期 SQL の全文。画面を閉じたら release_data_diff で消す。古いものは新しい比較で置き換える
fn stored() -> &'static Mutex<HashMap<String, Arc<Vec<String>>>> {
    static M: std::sync::OnceLock<Mutex<HashMap<String, Arc<Vec<String>>>>> = std::sync::OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

const SRC_TAB: &str = "diff-src";
const TGT_TAB: &str = "diff-tgt";

async fn count_rows(state: &AppState, profile_id: &str, tab_id: &str, q_tbl: &str) -> Option<usize> {
    let flag = AtomicBool::new(false);
    let (_, rows) = db::read_whole_query_on_tab(
        state,
        profile_id,
        tab_id,
        &format!("SELECT COUNT(*) FROM {q_tbl}"),
        1024,
        &flag,
        &mut |_| {},
    )
    .await
    .ok()?;
    rows.first()?.first()?.as_ref()?.trim().parse().ok()
}

pub async fn run_data_diff(
    app: &AppHandle,
    state: &AppState,
    req: DataDiffRequest,
) -> Result<DataDiffResponse, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    cancels().lock().unwrap().insert(req.job_id.clone(), cancel.clone());
    let app = app.clone();
    let sink: ProgressSink = Arc::new(move |p: &DataDiffProgress| {
        let _ = app.emit("data-diff-progress", p);
    });
    let res = run_data_diff_inner(state, &req, &cancel, sink).await;
    cancels().lock().unwrap().remove(&req.job_id);
    if res.is_err() && cancel.load(Ordering::SeqCst) {
        // 読みかけの接続は使えないので捨てる（次の比較で開き直す）
        db::drop_tab_connection(state, &req.profile_id, SRC_TAB).await;
        db::drop_tab_connection(state, &req.profile_id, TGT_TAB).await;
        return Err(db::CANCELLED_MSG.to_string());
    }
    res
}

type ProgressSink = Arc<dyn Fn(&DataDiffProgress) + Send + Sync>;

async fn run_data_diff_inner(
    state: &AppState,
    req: &DataDiffRequest,
    cancel: &Arc<AtomicBool>,
    sink: ProgressSink,
) -> Result<DataDiffResponse, String> {
    if req.pk_cols.is_empty() {
        return Err("比較元に主キーがないため比較できません（行の対応が取れず、誤った同期SQLになるため）。".to_string());
    }
    let engine = {
        let arc = state
            .sessions
            .lock()
            .await
            .get(&req.profile_id)
            .cloned()
            .ok_or_else(|| "データベース未接続です。".to_string())?;
        let e = arc.lock().await.profile.engine.clone();
        e
    };
    let (src_total, tgt_total) = tokio::join!(
        count_rows(state, &req.profile_id, SRC_TAB, &req.q_src),
        count_rows(state, &req.profile_id, TGT_TAB, &req.q_tgt)
    );

    let progress = Arc::new(Mutex::new((0usize, 0usize)));
    let emit = {
        let job_id = req.job_id.clone();
        let progress = progress.clone();
        move |phase: &'static str| {
            let (s, t) = *progress.lock().unwrap();
            sink(&DataDiffProgress {
                job_id: job_id.clone(),
                phase,
                src_done: s,
                src_total,
                tgt_done: t,
                tgt_total,
            });
        }
    };
    emit("fetch");

    let q_pk: Vec<String> = req.pk_cols.iter().map(|c| quote_ident(c, &engine)).collect();
    let order_by = q_pk.join(", ");
    let src_sql = format!("SELECT * FROM {} ORDER BY {order_by}", req.q_src);
    let tgt_sql = format!("SELECT * FROM {} ORDER BY {order_by}", req.q_tgt);
    let (mut on_src, mut on_tgt) = {
        let (p1, p2) = (progress.clone(), progress.clone());
        let (e1, e2) = (emit.clone(), emit.clone());
        (
            move |n: usize| {
                p1.lock().unwrap().0 = n;
                e1("fetch");
            },
            move |n: usize| {
                p2.lock().unwrap().1 = n;
                e2("fetch");
            },
        )
    };
    let (src, tgt) = tokio::join!(
        db::read_whole_query_on_tab(
            state,
            &req.profile_id,
            SRC_TAB,
            &src_sql,
            db::MAX_RESULT_BYTES,
            cancel,
            &mut on_src,
        ),
        db::read_whole_query_on_tab(
            state,
            &req.profile_id,
            TGT_TAB,
            &tgt_sql,
            db::MAX_RESULT_BYTES,
            cancel,
            &mut on_tgt,
        )
    );
    let (mut src_cols, src_rows) = src?;
    let (mut tgt_cols, tgt_rows) = tgt?;
    if cancel.load(Ordering::SeqCst) {
        return Err(db::CANCELLED_MSG.to_string());
    }
    if src_cols.is_empty() {
        src_cols = req.src_columns.clone();
    }
    if tgt_cols.is_empty() {
        tgt_cols = req.tgt_columns.clone();
    }
    emit("compare");

    let src = DiffSide { columns: src_cols, rows: src_rows };
    let tgt = DiffSide { columns: tgt_cols, rows: tgt_rows };
    let (src_n, tgt_n) = (src.rows.len(), tgt.rows.len());
    let pk_cols = req.pk_cols.clone();
    let q_tgt = req.q_tgt.clone();
    // 比較は CPU だけを使う重い処理なので、非同期の実行スレッドを塞がないよう別スレッドで行う
    let outcome = tokio::task::spawn_blocking(move || {
        let r = compute_data_diff(&src, &tgt, &pk_cols, &engine, &q_tgt);
        // 数百万個の文字列の解放にも 0.1 秒以上かかるので、結果を返したあとに裏で捨てる
        tokio::task::spawn_blocking(move || drop((src, tgt)));
        r
    })
    .await
    .map_err(|e| e.to_string())??;

    let count = |k: &str| outcome.diffs.iter().filter(|d| d.kind == k).count();
    let (added, changed, deleted) = (count("added"), count("changed"), count("deleted"));
    let total_diffs = outcome.diffs.len();
    let limit = req.display_limit;
    let diff_id = format!("{}-{}", req.job_id, uuid::Uuid::new_v4());
    let DiffOutcome { columns, mut diffs, stmts } = outcome;
    diffs.truncate(limit);
    let stmts_preview = stmts.iter().take(limit).cloned().collect();
    {
        let mut m = stored().lock().unwrap();
        m.clear();
        m.insert(diff_id.clone(), Arc::new(stmts));
    }
    Ok(DataDiffResponse {
        columns,
        diffs,
        stmts_preview,
        total_diffs,
        added,
        changed,
        deleted,
        src_rows: src_n,
        tgt_rows: tgt_n,
        diff_id,
    })
}

pub async fn cancel_data_diff(state: &AppState, job_id: &str) {
    let flag = cancels().lock().unwrap().get(job_id).cloned();
    if let Some(f) = flag {
        f.store(true, Ordering::SeqCst);
    }
    let _ = state;
}

pub fn stored_stmts(diff_id: &str) -> Result<Arc<Vec<String>>, String> {
    stored()
        .lock()
        .unwrap()
        .get(diff_id)
        .cloned()
        .ok_or_else(|| "比較結果が見つかりません。もう一度比較してください。".to_string())
}

pub fn release_data_diff() {
    stored().lock().unwrap().clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn side(cols: &[&str], rows: &[&[Option<&str>]]) -> DiffSide {
        DiffSide {
            columns: cols.iter().map(|s| s.to_string()).collect(),
            rows: rows
                .iter()
                .map(|r| r.iter().map(|v| v.map(|s| s.to_string())).collect())
                .collect(),
        }
    }

    #[test]
    fn diff_matches_ts_rules() {
        let src = side(
            &["id", "name", "memo"],
            &[&[Some("1"), Some("a"), None], &[Some("2"), Some("b'x"), Some("l1\nl2")], &[Some("3"), Some("c"), None]],
        );
        // 比較先は列順が違い、列名の大小も違う
        let tgt = side(
            &["MEMO", "id", "Name"],
            &[&[None, Some("1"), Some("a")], &[Some("zz"), Some("2"), Some("b'x")], &[None, Some("4"), Some("d")]],
        );
        let out = compute_data_diff(&src, &tgt, &["id".to_string()], &DbEngine::Mysql, "`t`").unwrap();
        assert_eq!(
            out.stmts,
            vec![
                "UPDATE `t` SET `memo` = 'l1\\nl2' WHERE `id` = '2';",
                "INSERT INTO `t` (`id`, `name`, `memo`) VALUES ('3', 'c', NULL);",
                "DELETE FROM `t` WHERE `id` = '4';",
            ]
        );
        assert_eq!(out.diffs.iter().map(|d| d.kind).collect::<Vec<_>>(), vec!["changed", "added", "deleted"]);
        assert_eq!(out.diffs[0].changed_cols, vec![2]);
        assert_eq!(out.diffs[0].key, "[\"2\"]");
        assert_eq!(out.diffs[2].tgt_row, Some(vec![Some("4".into()), Some("d".into()), None]));
    }

    #[test]
    fn diff_errors() {
        let a = side(&["id", "x"], &[&[Some("1"), None], &[Some("1"), Some("2")]]);
        let b = side(&["id", "x"], &[]);
        let pk = vec!["id".to_string()];
        assert!(compute_data_diff(&a, &b, &[], &DbEngine::Mysql, "t").unwrap_err().contains("主キーがない"));
        assert!(compute_data_diff(&a, &b, &pk, &DbEngine::Mysql, "t").unwrap_err().contains("重複"));
        let c = side(&["id"], &[]);
        assert!(compute_data_diff(&b, &c, &pk, &DbEngine::Mysql, "t").unwrap_err().contains("比較先に無い列"));
        assert!(compute_data_diff(&b, &b, &["zz".into()], &DbEngine::Mysql, "t").unwrap_err().contains("主キー列が取得結果"));
    }

    #[test]
    fn literal_escape() {
        assert_eq!(escape_sql_string_literal("a'b\\c\r\n", &DbEngine::Mysql), "'a''b\\\\c\\r\\n'");
        assert_eq!(escape_sql_string_literal("a'b\\c\n", &DbEngine::Postgresql), "'a''b\\c\n'");
        assert_eq!(quote_ident("a`b", &DbEngine::Mysql), "`a``b`");
        assert_eq!(quote_ident("a\"b", &DbEngine::Sqlite), "\"a\"\"b\"");
    }

    /// 実 DB で取得から比較まで通す（KIRISQL_TEST_MYSQL_URL / KIRISQL_TEST_PG_URL が無ければスキップ）。
    /// KIRISQL_TEST_DIFF_ROWS で行数を変えると所要時間も表示する。
    async fn real_db_diff(url: &str, engine: DbEngine) {
        let n: usize = std::env::var("KIRISQL_TEST_DIFF_ROWS").ok().and_then(|v| v.parse().ok()).unwrap_or(2000);
        // 列を増やして幅の広いテーブルも測れるようにする
        let extra: usize = std::env::var("KIRISQL_TEST_DIFF_EXTRA_COLS").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
        let extra_defs: String = (0..extra).map(|k| format!(", x{k} VARCHAR(40)")).collect();
        let state = AppState::new();
        db::test_session_for_url(&state, "p", url, false).await;
        let (qa, qb) = match engine {
            DbEngine::Mysql => ("`kiri_diff_a`", "`kiri_diff_b`"),
            _ => ("\"kiri_diff_a\"", "\"kiri_diff_b\""),
        };
        let arc = state.sessions.lock().await.get("p").cloned().unwrap();
        {
            let sess = arc.lock().await;
            let setup = |q: &str| {
                format!(
                    "DROP TABLE IF EXISTS {q}; CREATE TABLE {q} (id INT PRIMARY KEY, name VARCHAR(50), memo VARCHAR(50){extra_defs});"
                )
            };
            let gen = |q: &str, skip: usize, chg: usize| {
                let mut vals = Vec::new();
                for i in 1..=n {
                    if i % 100 == skip { continue; }
                    let memo = if i % 20 == chg { "'chg''x'".to_string() } else if i % 7 == 0 { "NULL".to_string() } else { format!("'m{i}'") };
                    let xs: String = (0..extra).map(|k| format!(", '値{i}-{k} テスト'")).collect();
                    vals.push(format!("({i}, 'name{i}', {memo}{xs})"));
                }
                vals.chunks(1000).map(|c| format!("INSERT INTO {q} VALUES {};", c.join(","))).collect::<Vec<_>>()
            };
            let mut sqls = vec![setup(qa), setup(qb)];
            sqls.extend(gen(qa, 7, 99));
            sqls.extend(gen(qb, 8, 3));
            for sql in sqls {
                for part in sql.split(';').map(str::trim).filter(|p| !p.is_empty()) {
                    match &sess.driver {
                        db::DriverHandle::Mysql(p) => { sqlx::Executor::execute(p, part).await.expect(part); }
                        db::DriverHandle::Postgres(p) => { sqlx::Executor::execute(p, part).await.expect(part); }
                        _ => unreachable!(),
                    }
                }
            }
        }
        let req = DataDiffRequest {
            profile_id: "p".into(),
            job_id: "j".into(),
            q_src: qa.into(),
            q_tgt: qb.into(),
            pk_cols: vec!["id".into()],
            src_columns: vec![],
            tgt_columns: vec![],
            display_limit: 5000,
        };
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        let sink: ProgressSink = Arc::new(move |p: &DataDiffProgress| seen2.lock().unwrap().push((p.phase, p.src_done, p.tgt_done)));
        let t = std::time::Instant::now();
        // 以前の方式の Rust 側の負担: 1 万行ずつ LIMIT/OFFSET で取り、画面へ送るため JSON にする
        for _ in 0..(if std::env::var("KIRISQL_TEST_DIFF_OLD").is_ok() { 3 } else { 0 }) {
            let t0 = std::time::Instant::now();
            let mut bytes = 0usize;
            for (tab, q) in [(SRC_TAB, qa), (TGT_TAB, qb)] {
                let mut off = 0;
                loop {
                    let sql = format!("SELECT * FROM {q} ORDER BY {} LIMIT 10001 OFFSET {off}", quote_ident("id", &engine));
                    let (c, rows) = db::read_whole_query_on_tab(&state, "p", tab, &sql, usize::MAX, &AtomicBool::new(false), &mut |_| {}).await.unwrap();
                    let n = rows.len().min(10000);
                    bytes += serde_json::to_string(&(c, &rows[..n])).unwrap().len();
                    if rows.len() <= 10000 { break; }
                    off += 10000;
                }
            }
            eprintln!("{engine:?} {n} rows: OLD rust side (paged fetch + JSON) {:.1} ms, {:.1} MB to WebView", t0.elapsed().as_secs_f64() * 1000.0, bytes as f64 / 1e6);
        }
        if std::env::var("KIRISQL_TEST_DIFF_OLD").is_ok() {
            for _ in 0..3 {
                // 前回の結果の解放（裏で行う）と重ならないよう少し待つ（実際の操作でも連続はしない）
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                let t = std::time::Instant::now();
                run_data_diff_inner(&state, &req, &Arc::new(AtomicBool::new(false)), Arc::new(|_: &DataDiffProgress| {})).await.unwrap();
                eprintln!("{engine:?} {n} rows: NEW diff {:.1} ms", t.elapsed().as_secs_f64() * 1000.0);
            }
        }
        let r = run_data_diff_inner(&state, &req, &Arc::new(AtomicBool::new(false)), sink).await.expect("diff");
        eprintln!("{engine:?} {n} rows: diff {:.1} ms, diffs {}", t.elapsed().as_secs_f64() * 1000.0, r.total_diffs);
        // a にだけある行 (i%100==8) = 追加、b にだけある行 (i%100==7) = 削除
        let only_a = (1..=n).filter(|i| i % 100 == 8).count();
        let only_b = (1..=n).filter(|i| i % 100 == 7).count();
        assert_eq!(r.added, only_a);
        assert_eq!(r.deleted, only_b);
        assert!(r.changed > 0);
        assert_eq!(r.src_rows, n - only_b);
        let stmts = stored_stmts(&r.diff_id).unwrap();
        assert_eq!(stmts.len(), r.total_diffs);
        assert!(stmts.iter().any(|s| s.starts_with("UPDATE ")));
        assert_eq!(seen.lock().unwrap().last().unwrap().0, "compare");

        // 同期 SQL を反映すれば差分がなくなる
        {
            let sess = arc.lock().await;
            for s in stmts.iter() {
                match &sess.driver {
                    db::DriverHandle::Mysql(p) => { sqlx::Executor::execute(p, s.as_str()).await.expect(s); }
                    db::DriverHandle::Postgres(p) => { sqlx::Executor::execute(p, s.as_str()).await.expect(s); }
                    _ => unreachable!(),
                }
            }
        }
        let r2 = run_data_diff_inner(&state, &req, &Arc::new(AtomicBool::new(false)), Arc::new(|_: &DataDiffProgress| {})).await.unwrap();
        assert_eq!(r2.total_diffs, 0, "反映後も差分が残っている");

        // 中止すると中止のエラーになる
        let cancel = Arc::new(AtomicBool::new(true));
        if n >= 5000 {
            let e = run_data_diff_inner(&state, &req, &cancel, Arc::new(|_: &DataDiffProgress| {})).await.unwrap_err();
            assert_eq!(e, db::CANCELLED_MSG);
        }
    }

    #[tokio::test]
    async fn mysql_real_diff() {
        let Ok(url) = std::env::var("KIRISQL_TEST_MYSQL_URL") else { return };
        real_db_diff(&url, DbEngine::Mysql).await;
    }

    #[tokio::test]
    async fn pg_real_diff() {
        let Ok(url) = std::env::var("KIRISQL_TEST_PG_URL") else { return };
        real_db_diff(&url, DbEngine::Postgresql).await;
    }

    /// 以前の TypeScript 版 (computeDataDiff) で作った結果と突き合わせる（KIRISQL_DIFF_FIXTURE が無ければスキップ）
    #[test]
    fn matches_previous_ts_fixture() {
        let Ok(path) = std::env::var("KIRISQL_DIFF_FIXTURE") else { return };
        let cases: Vec<serde_json::Value> = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let side = |v: &serde_json::Value| DiffSide {
            columns: serde_json::from_value(v["columns"].clone()).unwrap(),
            rows: serde_json::from_value(v["rows"].clone()).unwrap(),
        };
        for (i, c) in cases.iter().enumerate() {
            let engine: DbEngine = serde_json::from_value(c["engine"].clone()).unwrap();
            let pk: Vec<String> = serde_json::from_value(c["pk"].clone()).unwrap();
            let r = compute_data_diff(&side(&c["src"]), &side(&c["tgt"]), &pk, &engine, "QT");
            if c["ok"].as_bool().unwrap() {
                let out = r.unwrap_or_else(|e| panic!("case {i}: {e}"));
                let stmts: Vec<String> = serde_json::from_value(c["stmts"].clone()).unwrap();
                assert_eq!(out.stmts, stmts, "case {i}");
                assert_eq!(serde_json::to_value(&out.diffs).unwrap(), c["diffs"], "case {i}");
            } else {
                assert_eq!(r.unwrap_err(), c["error"].as_str().unwrap(), "case {i}");
            }
        }
        eprintln!("{} cases matched", cases.len());
    }
}
