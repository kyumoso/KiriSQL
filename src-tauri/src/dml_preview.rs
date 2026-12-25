//! UPDATE / DELETE を流す前に、条件に当たる行の件数と先頭の数行を調べる。
//!
//! 実行する文から SELECT を組み立て、**実際に流すのと同じタブ接続**で読む。
//! そのため、未コミットの変更・一時テーブル・セッション変数も実行時と同じように見える。
//! 組み立てられない形の文は、推測で件数を出さずに「確認できない理由」を返す。

use crate::db::{self, AppState, DriverHandle, PinnedMysqlConn, PinnedPgConn};
use crate::models::DbEngine;
use serde::Serialize;
use std::time::{Duration, Instant};

/// 画面に出す行数
const SAMPLE_ROWS: usize = 5;
/// 1 回の実行で調べる UPDATE / DELETE の数
const MAX_ITEMS: usize = 5;
/// 件数を数えるのに待つ時間・行を読むのに待つ時間
const COUNT_TIMEOUT: Duration = Duration::from_secs(5);
const SAMPLE_TIMEOUT: Duration = Duration::from_secs(3);
/// 全体でこれ以上かかったら、残りの文は調べない
const TOTAL_BUDGET: Duration = Duration::from_secs(10);
/// 画面に送る 1 セルの文字数
const MAX_CELL_CHARS: usize = 300;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DmlPreviewItem {
    /// 実行される文の中で何番目か（0 始まり）
    pub statement_index: usize,
    /// "update" | "delete"
    pub kind: String,
    /// 条件に当たる行数。数えられなかったときは None
    pub count: Option<u64>,
    /// 複数テーブルを結合する文で、件数が「結合したあとの行数」になっている
    pub joined: bool,
    /// LIMIT が付いた文（ORDER BY が無いと、実際に対象になる行は表示と違うことがある）
    pub limited: bool,
    /// 前にある更新文の結果を含んでいない
    pub after_writes: bool,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    /// UPDATE で値を入れる列
    pub changed_columns: Vec<String>,
    /// 確認できなかった理由
    pub unavailable: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DmlPreviewResponse {
    pub items: Vec<DmlPreviewItem>,
    /// 数が多いため調べなかった UPDATE / DELETE の数
    pub skipped: usize,
}

// ---------------------------------------------------------------------------
// 文の読み取り
// ---------------------------------------------------------------------------

struct Word {
    start: usize,
    end: usize,
    upper: String,
    depth: usize,
}

struct Scan {
    chars: Vec<char>,
    /// chars と同じ長さ。コメントは空白、文字列や引用符付きの名前は '\u{1}' に置き換えたもの
    masked: Vec<char>,
    words: Vec<Word>,
    /// `/*! ... */`（MySQL が中身を実行するコメント）があった
    has_executable_comment: bool,
}

fn scan(sql: &str, engine: &DbEngine) -> Scan {
    let chars: Vec<char> = sql.chars().collect();
    let n = chars.len();
    let mut masked = chars.clone();
    let mut has_executable_comment = false;
    let is_mysql = *engine == DbEngine::Mysql;
    let mut i = 0;
    while i < n {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        let start = i;
        let dash = c == '-'
            && next == Some('-')
            && (!is_mysql || chars.get(i + 2).is_none_or(|ch| ch.is_whitespace() || ch.is_control()));
        if dash || (is_mysql && c == '#') {
            while i < n && chars[i] != '\n' {
                i += 1;
            }
            masked[start..i].fill(' ');
            continue;
        }
        if c == '/' && next == Some('*') {
            if is_mysql && (chars.get(i + 2) == Some(&'!') || (chars.get(i + 2) == Some(&'M') && chars.get(i + 3) == Some(&'!'))) {
                has_executable_comment = true;
            }
            // 入れ子のコメントは PostgreSQL だけ
            let mut depth = 1;
            i += 2;
            while i < n && depth > 0 {
                if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
                    depth -= 1;
                    i += 2;
                } else if *engine == DbEngine::Postgresql && chars[i] == '/' && chars.get(i + 1) == Some(&'*') {
                    depth += 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            i = i.min(n);
            masked[start..i].fill(' ');
            continue;
        }
        if *engine == DbEngine::Postgresql && c == '$' && (i == 0 || !is_word_char(chars[i - 1])) {
            let mut j = i + 1;
            while j < n && is_word_char(chars[j]) && chars[j] != '$' {
                j += 1;
            }
            if j < n && chars[j] == '$' {
                let tag = &chars[i..=j];
                let mut k = j + 1;
                while k < n && !chars[k..].starts_with(tag) {
                    k += 1;
                }
                i = (k + tag.len()).min(n);
                masked[start..i].fill('\u{1}');
                continue;
            }
        }
        let bracket = *engine == DbEngine::Sqlite && c == '[';
        if c == '\'' || c == '"' || c == '`' || bracket {
            let close = if bracket { ']' } else { c };
            let backslash = match engine {
                DbEngine::Mysql => c != '`',
                // E'...' のときだけ \ がエスケープになる
                DbEngine::Postgresql => {
                    c == '\''
                        && i > 0
                        && matches!(chars[i - 1], 'E' | 'e')
                        && (i < 2 || !is_word_char(chars[i - 2]))
                }
                DbEngine::Sqlite => false,
            };
            i += 1;
            while i < n {
                if backslash && chars[i] == '\\' {
                    i += 2;
                } else if chars[i] == close {
                    if !bracket && chars.get(i + 1) == Some(&close) {
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            i = i.min(n);
            masked[start..i].fill('\u{1}');
            continue;
        }
        i += 1;
    }

    let mut words = Vec::new();
    let mut depth = 0usize;
    let mut i = 0;
    while i < n {
        let c = masked[i];
        if c == '(' {
            depth += 1;
        } else if c == ')' {
            depth = depth.saturating_sub(1);
        } else if is_word_char(c) {
            let start = i;
            while i < n && is_word_char(masked[i]) {
                i += 1;
            }
            // t.update のような修飾された名前や :param はキーワードとして扱わない
            let qualified = start > 0 && matches!(masked[start - 1], '.' | '@' | ':');
            if !qualified {
                words.push(Word {
                    start,
                    end: i,
                    upper: masked[start..i].iter().collect::<String>().to_uppercase(),
                    depth,
                });
            }
            continue;
        }
        i += 1;
    }
    Scan { chars, masked, words, has_executable_comment }
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// 文の種類（先頭の語。WITH で始まる更新文は更新の語）
fn leading_word(s: &Scan) -> &str {
    s.words.first().map(|w| w.upper.as_str()).unwrap_or("")
}

/// 実行対象の UPDATE / DELETE の語の位置（words の添字）
fn dml_verb_index(s: &Scan) -> Option<usize> {
    match leading_word(s) {
        "UPDATE" | "DELETE" => Some(0),
        "WITH" => {
            let i = s.words.iter().position(|w| {
                w.depth == 0 && matches!(w.upper.as_str(), "SELECT" | "INSERT" | "REPLACE" | "MERGE" | "UPDATE" | "DELETE" | "VALUES")
            })?;
            matches!(s.words[i].upper.as_str(), "UPDATE" | "DELETE").then_some(i)
        }
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq)]
struct PreviewSql {
    kind: &'static str,
    /// WITH 句（あれば）
    prefix: String,
    /// SELECT の FROM 以降
    body: String,
    joined: bool,
    limited: bool,
    changed_columns: Vec<String>,
}

impl PreviewSql {
    /// `hint` は SELECT の直後に入れるオプティマイザヒント
    fn count_sql(&self, hint: &str) -> String {
        if self.limited {
            format!(
                "{}SELECT {hint}COUNT(*) FROM (SELECT 1 FROM {}) AS kiri_preview",
                self.prefix, self.body
            )
        } else {
            format!("{}SELECT {hint}COUNT(*) FROM {}", self.prefix, self.body)
        }
    }

    fn sample_sql(&self, hint: &str) -> String {
        if self.limited {
            format!(
                "{}SELECT {hint}* FROM (SELECT * FROM {}) AS kiri_preview LIMIT {SAMPLE_ROWS}",
                self.prefix, self.body
            )
        } else {
            format!("{}SELECT {hint}* FROM {}LIMIT {SAMPLE_ROWS}", self.prefix, self.body)
        }
    }
}

/// 調べるだけで何かが起きる関数・呼ぶたびに結果が変わる関数
fn is_unsafe_function(word: &str) -> bool {
    matches!(
        word,
        "NEXTVAL" | "SETVAL" | "GET_LOCK" | "RELEASE_LOCK" | "RELEASE_ALL_LOCKS" | "SLEEP" | "PG_SLEEP"
            | "RAND" | "RANDOM" | "UUID" | "GEN_RANDOM_UUID" | "PG_TERMINATE_BACKEND" | "PG_CANCEL_BACKEND"
            | "DBLINK" | "DBLINK_EXEC" | "LOAD_EXTENSION"
    ) || word.starts_with("PG_ADVISORY")
        || word.starts_with("PG_TRY_ADVISORY")
}

/// 1 つの UPDATE / DELETE から、対象の行を読む SELECT を作る。
fn build_preview_sql(sql: &str, engine: &DbEngine) -> Result<PreviewSql, String> {
    const UNSUPPORTED: &str = "この書き方の文は、事前の確認に対応していません";
    let s = scan(sql, engine);
    let v = dml_verb_index(&s).ok_or(UNSUPPORTED)?;
    if s.has_executable_comment {
        return Err("/*! ... */ を含む文は、事前の確認に対応していません".into());
    }
    // 末尾の ; と空白を除いた終わり
    let mut end = s.masked.len();
    while end > 0 && (s.masked[end - 1].is_whitespace() || s.masked[end - 1] == ';') {
        end -= 1;
    }
    if s.masked[..end].contains(&';') {
        return Err("複数の文がまとまっているため、事前に確認できません".into());
    }
    if s.words[..v].iter().any(|w| matches!(w.upper.as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE")) {
        return Err("WITH の中でもデータを更新する文は、事前の確認に対応していません".into());
    }
    let text = |from: usize, to: usize| -> String { s.chars[from..to.max(from)].iter().collect::<String>().trim().to_string() };
    let is_mysql = *engine == DbEngine::Mysql;
    let is_update = s.words[v].upper == "UPDATE";
    // 括弧の外にある語だけを見る
    let top: Vec<&Word> = s.words[v + 1..].iter().filter(|w| w.depth == 0 && w.start < end).collect();
    let find = |from: usize, name: &str| top.iter().position(|w| w.start >= from && w.upper == name);

    // 動詞のあとの修飾語を飛ばす
    let mut body_start = s.words[v].end;
    let mut k = 0;
    while let Some(w) = top.get(k) {
        // LOW_PRIORITY などが対象のテーブル名のことはない（予約語）
        if is_mysql && matches!(w.upper.as_str(), "LOW_PRIORITY" | "QUICK" | "IGNORE") {
            body_start = w.end;
            k += 1;
        } else if *engine == DbEngine::Sqlite && w.upper == "OR" && k == 0 {
            let action = top.get(k + 1).ok_or(UNSUPPORTED)?;
            body_start = action.end;
            k += 2;
        } else {
            break;
        }
    }

    // 句の始まり（無ければ文の終わり）
    let clause_after = |from: usize, names: &[&str]| -> usize {
        top.iter()
            .enumerate()
            .find(|(i, w)| {
                w.start >= from
                    && names.contains(&w.upper.as_str())
                    // IS [NOT] DISTINCT FROM の FROM は句ではない
                    && !(w.upper == "FROM" && *i > 0 && top[*i - 1].upper == "DISTINCT")
            })
            .map(|(_, w)| w.start)
            .unwrap_or(end)
    };
    const TAIL: [&str; 4] = ["WHERE", "ORDER", "LIMIT", "RETURNING"];

    let (target, extra_from, tail_start, changed_columns, multi) = if is_update {
        let set = &top[find(body_start, "SET").ok_or(UNSUPPORTED)?];
        let target = text(body_start, set.start);
        let set_end = if is_mysql {
            clause_after(set.end, &TAIL)
        } else {
            clause_after(set.end, &["FROM", "WHERE", "ORDER", "LIMIT", "RETURNING"])
        };
        let columns = set_columns(&s, set.end, set_end);
        if set_end < end && s.masked[set_end..].iter().take(4).collect::<String>().eq_ignore_ascii_case("FROM") {
            let tail = clause_after(set_end + 4, &TAIL);
            (target, Some(text(set_end + 4, tail)), tail, columns, false)
        } else {
            (target, None, set_end, columns, false)
        }
    } else {
        let from_i = find(body_start, "FROM").ok_or(UNSUPPORTED)?;
        let from = top[from_i];
        // DELETE t1, t2 FROM ... の形（MySQL）
        let multi = s.masked[body_start..from.start].iter().any(|c| !c.is_whitespace());
        if multi && !is_mysql {
            return Err(UNSUPPORTED.into());
        }
        let target_end = if multi {
            clause_after(from.end, &TAIL)
        } else {
            clause_after(from.end, &["USING", "WHERE", "ORDER", "LIMIT", "RETURNING"])
        };
        let target = text(from.end, target_end);
        if target_end < end && s.masked[target_end..].iter().take(5).collect::<String>().eq_ignore_ascii_case("USING") {
            let tail = clause_after(target_end + 5, &TAIL);
            (target, Some(text(target_end + 5, tail)), tail, Vec::new(), false)
        } else {
            (target, None, target_end, Vec::new(), multi)
        }
    };
    if target.is_empty() || extra_from.as_deref() == Some("") {
        return Err(UNSUPPORTED.into());
    }

    let where_end = clause_after(tail_start, &["ORDER", "LIMIT", "RETURNING"]);
    let order_end = clause_after(tail_start, &["RETURNING"]);
    let where_text = text(tail_start, where_end);
    let order_limit = text(where_end, order_end);
    let limited = top.iter().any(|w| w.start >= where_end && w.start < order_end && w.upper == "LIMIT");
    if top
        .windows(3)
        .any(|w| w[0].upper == "WHERE" && w[1].upper == "CURRENT" && w[2].upper == "OF")
    {
        return Err("カーソル位置 (WHERE CURRENT OF) の行は、事前に確認できません".into());
    }

    // SET の値は読まないので、それ以外の部分だけを調べる
    let set_range = if is_update {
        let set = &top[find(body_start, "SET").ok_or(UNSUPPORTED)?];
        let e = clause_after(set.end, if is_mysql { &TAIL } else { &["FROM", "WHERE", "ORDER", "LIMIT", "RETURNING"] });
        set.start..e
    } else {
        end..end
    };
    let read_part = |i: usize| i < order_end && !set_range.contains(&i);
    if (0..end.saturating_sub(1)).any(|i| read_part(i) && s.masked[i] == ':' && s.masked[i + 1] == '=') {
        return Err("条件の中で変数に代入しているため、事前に確認できません".into());
    }
    if let Some(w) = s.words.iter().find(|w| {
        read_part(w.start)
            && is_unsafe_function(&w.upper)
            && s.masked[w.end..].iter().find(|c| !c.is_whitespace()) == Some(&'(')
    }) {
        return Err(format!("条件に {}() を使っているため、事前に確認できません", w.upper));
    }

    let joined = is_mysql
        && (multi
            || extra_from.is_some()
            || s.words.iter().any(|w| {
                w.depth == 0 && w.start >= body_start && w.end <= tail_start && !set_range.contains(&w.start) && matches!(w.upper.as_str(), "JOIN" | "STRAIGHT_JOIN")
            })
            || has_top_level_comma(&s, body_start, if is_update { set_range.start } else { tail_start }));

    // 末尾が行コメントでも続きの句が消えないよう、部品ごとに改行を入れる
    let mut body = String::new();
    match extra_from {
        // PostgreSQL / SQLite: 結合で同じ行が何度出ても 1 行と数える
        Some(from) if !is_mysql => {
            body.push_str(&format!("{target}\nWHERE EXISTS (SELECT 1 FROM {from}\n{where_text}\n)\n"));
        }
        // MySQL の DELETE FROM t USING 結合
        Some(from) => body.push_str(&format!("{from}\n{where_text}\n")),
        None => body.push_str(&format!("{target}\n{where_text}\n")),
    }
    if !order_limit.is_empty() {
        body.push_str(&order_limit);
        body.push('\n');
    }
    Ok(PreviewSql {
        kind: if is_update { "update" } else { "delete" },
        prefix: s.chars[..s.words[v].start].iter().collect(),
        body,
        joined,
        limited,
        changed_columns,
    })
}

fn has_top_level_comma(s: &Scan, from: usize, to: usize) -> bool {
    let mut depth = 0i32;
    for &c in &s.masked[from..to.max(from)] {
        match c {
            '(' => depth += 1,
            ')' => depth -= 1,
            ',' if depth == 0 => return true,
            _ => {}
        }
    }
    false
}

/// `SET a = 1, t.b = 2, (c, d) = (...)` から列名を取り出す
fn set_columns(s: &Scan, from: usize, to: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut part_start = from;
    let mut push = |a: usize, b: usize| {
        // 代入の左側
        let eq = (a..b).find(|&i| s.masked[i] == '=').unwrap_or(a);
        let left: String = (a..eq).filter(|&i| s.masked[i] != ' ' || s.chars[i] == ' ').map(|i| s.chars[i]).collect();
        for name in left.trim().trim_start_matches('(').trim_end_matches(')').split(',') {
            let last = name.rsplit('.').next().unwrap_or("").trim();
            let last = last.trim_matches(|c| matches!(c, '`' | '"' | '[' | ']'));
            if !last.is_empty() {
                out.push(last.to_string());
            }
        }
    };
    for i in from..to {
        match s.masked[i] {
            '(' => depth += 1,
            ')' => depth -= 1,
            ',' if depth == 0 => {
                push(part_start, i);
                part_start = i + 1;
            }
            _ => {}
        }
    }
    push(part_start, to);
    out
}

// ---------------------------------------------------------------------------
// 実行
// ---------------------------------------------------------------------------

type Rows = (Vec<String>, Vec<Vec<Option<String>>>);

/// タブ接続（MySQL / PostgreSQL）か、SQLite の接続
enum Conn<'a> {
    Mysql { conn: &'a mut PinnedMysqlConn, is_mariadb: bool },
    Pg(&'a mut PinnedPgConn),
    Sqlite(&'a mut rusqlite::Connection),
}

impl Conn<'_> {
    async fn read(&mut self, preview: &PreviewSql, count: bool) -> Result<Rows, String> {
        let limit = if count { COUNT_TIMEOUT } else { SAMPLE_TIMEOUT };
        let build = |hint: &str| if count { preview.count_sql(hint) } else { preview.sample_sql(hint) };
        // 時間切れはサーバー側で止める（こちらで待つのをやめると接続が使えなくなり、
        // 開いているトランザクションまで失うため）
        match self {
            Conn::Mysql { conn, is_mariadb } => {
                let sql = if *is_mariadb {
                    format!("SET STATEMENT max_statement_time={} FOR {}", limit.as_secs(), build(""))
                } else {
                    build(&format!("/*+ MAX_EXECUTION_TIME({}) */ ", limit.as_millis()))
                };
                db::read_rows_mysql(&mut conn.conn, &sql).await
            }
            Conn::Pg(conn) => db::read_rows_pg_guarded(&mut conn.conn, &build(""), limit).await,
            Conn::Sqlite(conn) => db::read_rows_sqlite_timeout(conn, &build(""), limit),
        }
    }
}

fn is_timeout_error(e: &str) -> bool {
    let low = e.to_lowercase();
    low.contains("max_statement_time")
        || low.contains("maximum statement execution time")
        || low.contains("statement timeout")
        || low.contains("interrupted")
}

fn shorten(v: Option<String>) -> Option<String> {
    v.map(|s| {
        if s.chars().count() > MAX_CELL_CHARS {
            let mut t: String = s.chars().take(MAX_CELL_CHARS).collect();
            t.push('…');
            t
        } else {
            s
        }
    })
}

async fn preview_one(conn: &mut Conn<'_>, preview: &PreviewSql, item: &mut DmlPreviewItem) {
    match conn.read(preview, true).await {
        Ok((_, rows)) => {
            item.count = rows
                .first()
                .and_then(|r| r.first().cloned().flatten())
                .and_then(|v| v.parse().ok());
        }
        // 時間切れでも、行だけは読めることが多い
        Err(e) if is_timeout_error(&e) => {
            item.unavailable = Some(format!("{} 秒以内に数え終わりませんでした", COUNT_TIMEOUT.as_secs()));
        }
        Err(e) => {
            item.unavailable = Some(e);
            return;
        }
    }
    if item.count == Some(0) {
        return;
    }
    if let Ok((columns, rows)) = conn.read(preview, false).await {
        item.columns = columns;
        item.rows = rows.into_iter().map(|r| r.into_iter().map(shorten).collect()).collect();
    }
}

async fn run(conn: &mut Conn<'_>, statements: &[String], engine: &DbEngine) -> DmlPreviewResponse {
    let started = Instant::now();
    let mut out = DmlPreviewResponse::default();
    let mut after_writes = false;
    let mut blocked = false;
    for (idx, sql) in statements.iter().enumerate() {
        let s = scan(sql, engine);
        let is_target = dml_verb_index(&s).is_some();
        if is_target {
            if out.items.len() >= MAX_ITEMS || (started.elapsed() > TOTAL_BUDGET && !out.items.is_empty()) {
                out.skipped += 1;
                continue;
            }
            let mut item = DmlPreviewItem { statement_index: idx, after_writes, ..Default::default() };
            match build_preview_sql(sql, engine) {
                Ok(p) => {
                    item.kind = p.kind.to_string();
                    item.joined = p.joined;
                    item.limited = p.limited;
                    item.changed_columns = p.changed_columns.clone();
                    if blocked {
                        item.unavailable =
                            Some("前にある文で接続先のDBや設定、テーブルが変わるため、事前に確認できません".into());
                    } else {
                        preview_one(conn, &p, &mut item).await;
                    }
                }
                Err(reason) => {
                    item.kind = s.words[dml_verb_index(&s).unwrap_or(0)].upper.to_lowercase();
                    item.unavailable = Some(reason);
                }
            }
            out.items.push(item);
            after_writes = true;
            continue;
        }
        match leading_word(&s) {
            "" | "SELECT" | "SHOW" | "EXPLAIN" | "DESC" | "DESCRIBE" | "VALUES" | "TABLE" | "BEGIN" | "START" => {}
            "INSERT" | "REPLACE" | "MERGE" | "WITH" | "TRUNCATE" | "COMMIT" | "ROLLBACK" => after_writes = true,
            // USE / SET / CREATE / ALTER / CALL など: このあとの文が見るデータが変わりうる
            _ => blocked = true,
        }
    }
    out
}

pub async fn preview_dml(
    state: &AppState,
    profile_id: &str,
    tab_id: &str,
    statements: &[String],
) -> Result<DmlPreviewResponse, String> {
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
            let m = db::get_or_open_tab_mysql(&arc, tab_id).await?;
            let mut g = m.lock().await;
            let is_mariadb = db::read_rows_mysql(&mut g.conn, "SELECT VERSION()")
                .await?
                .1
                .first()
                .and_then(|r| r.first().cloned().flatten())
                .is_some_and(|v| v.to_lowercase().contains("mariadb"));
            Ok(run(&mut Conn::Mysql { conn: &mut g, is_mariadb }, statements, &engine).await)
        }
        DbEngine::Postgresql => {
            let p = db::get_or_open_tab_pg(&arc, tab_id).await?;
            let mut g = p.lock().await;
            Ok(run(&mut Conn::Pg(&mut g), statements, &engine).await)
        }
        DbEngine::Sqlite => {
            let handle = tokio::runtime::Handle::current();
            let statements = statements.to_vec();
            // rusqlite は同期 API なので、待っている間に他の処理を止めないよう別スレッドで読む
            tokio::task::spawn_blocking(move || {
                let sess = arc.blocking_lock();
                let DriverHandle::Sqlite(ref m) = sess.driver else {
                    return Err("SQLite接続が見つかりません。".to_string());
                };
                let mut g = m.lock().map_err(|e| format!("SQLiteロックエラー: {e}"))?;
                Ok(handle.block_on(run(&mut Conn::Sqlite(&mut g), &statements, &DbEngine::Sqlite)))
            })
            .await
            .map_err(|e| e.to_string())?
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn count(sql: &str, engine: DbEngine) -> String {
        let p = build_preview_sql(sql, &engine).unwrap_or_else(|e| panic!("{sql}: {e}"));
        p.count_sql("").split_whitespace().collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn builds_count_for_simple_statements() {
        use DbEngine::*;
        for (e, sql, want) in [
            (Mysql, "UPDATE orders SET total = 0 WHERE id > 10;", "SELECT COUNT(*) FROM orders WHERE id > 10"),
            (Mysql, "update low_priority ignore `t` set a=1", "SELECT COUNT(*) FROM `t`"),
            (Mysql, "DELETE QUICK FROM t WHERE a = 'x;WHERE' -- memo", "SELECT COUNT(*) FROM t WHERE a = 'x;WHERE'"),
            (Mysql, "DELETE FROM t WHERE a=1 ORDER BY b LIMIT 3", "SELECT COUNT(*) FROM (SELECT 1 FROM t WHERE a=1 ORDER BY b LIMIT 3 ) AS kiri_preview"),
            (Sqlite, "UPDATE OR IGNORE t SET a = 1 WHERE b = 2", "SELECT COUNT(*) FROM t WHERE b = 2"),
            (Postgresql, "DELETE FROM ONLY s.t AS x WHERE x.a IS DISTINCT FROM 1 RETURNING *", "SELECT COUNT(*) FROM ONLY s.t AS x WHERE x.a IS DISTINCT FROM 1"),
            // SET の中の IS DISTINCT FROM や副問い合わせの FROM / WHERE に惑わされない
            (Postgresql, "UPDATE t SET a = b IS DISTINCT FROM c, d = (SELECT max(x) FROM u WHERE y = 1) WHERE id = 1", "SELECT COUNT(*) FROM t WHERE id = 1"),
            (Postgresql, "UPDATE t a SET v = b.v FROM b WHERE a.id = b.id", "SELECT COUNT(*) FROM t a WHERE EXISTS (SELECT 1 FROM b WHERE a.id = b.id )"),
            (Postgresql, "DELETE FROM t USING b WHERE t.id = b.id", "SELECT COUNT(*) FROM t WHERE EXISTS (SELECT 1 FROM b WHERE t.id = b.id )"),
            (Postgresql, "WITH x AS (SELECT 1 AS id) DELETE FROM t WHERE id IN (SELECT id FROM x)", "WITH x AS (SELECT 1 AS id) SELECT COUNT(*) FROM t WHERE id IN (SELECT id FROM x)"),
            (Postgresql, "UPDATE t SET a = E'\\' WHERE ' WHERE b = '\\'", "SELECT COUNT(*) FROM t WHERE b = '\\'"),
        ] {
            assert_eq!(count(sql, e), want, "{sql}");
        }
    }

    #[test]
    fn marks_mysql_joins_and_reads_the_joined_rows() {
        let e = DbEngine::Mysql;
        for (sql, want) in [
            ("UPDATE a JOIN b ON a.id = b.id SET a.v = 1 WHERE b.x = 2", "SELECT COUNT(*) FROM a JOIN b ON a.id = b.id WHERE b.x = 2"),
            ("DELETE a FROM a JOIN b USING (id) WHERE b.x = 2", "SELECT COUNT(*) FROM a JOIN b USING (id) WHERE b.x = 2"),
            ("DELETE FROM a USING a JOIN b ON a.id = b.id WHERE b.x = 2", "SELECT COUNT(*) FROM a JOIN b ON a.id = b.id WHERE b.x = 2"),
            ("UPDATE a, b SET a.v = 1 WHERE a.id = b.id", "SELECT COUNT(*) FROM a, b WHERE a.id = b.id"),
        ] {
            assert!(build_preview_sql(sql, &e).unwrap().joined, "{sql}");
            assert_eq!(count(sql, e.clone()), want);
        }
        assert!(!build_preview_sql("UPDATE a SET x = 1, y = 2 WHERE id IN (1, 2)", &e).unwrap().joined);
    }

    #[test]
    fn lists_changed_columns() {
        let cols = |sql: &str, e| build_preview_sql(sql, &e).unwrap().changed_columns;
        assert_eq!(cols("UPDATE t SET a = 1, t.`b c` = IF(x = 1, 2, 3) WHERE id = 1", DbEngine::Mysql), ["a", "b c"]);
        assert_eq!(cols("UPDATE t SET (a, \"B\") = (1, 2), c = 3", DbEngine::Postgresql), ["a", "B", "c"]);
    }

    #[test]
    fn refuses_what_it_cannot_read_safely() {
        for (e, sql) in [
            (DbEngine::Mysql, "SELECT 1"),
            (DbEngine::Mysql, "UPDATE t SET a = 1 WHERE (@x := @x + 1) < 3"),
            (DbEngine::Mysql, "DELETE FROM t WHERE RAND() < 0.5"),
            (DbEngine::Mysql, "DELETE /*!80000 FROM t */ WHERE a = 1"),
            (DbEngine::Mysql, "DELETE FROM t; DELETE FROM u"),
            (DbEngine::Postgresql, "DELETE FROM t WHERE CURRENT OF c"),
            (DbEngine::Postgresql, "DELETE FROM t WHERE pg_advisory_lock(1) IS NULL"),
            (DbEngine::Postgresql, "WITH d AS (DELETE FROM u RETURNING id) DELETE FROM t WHERE id IN (SELECT id FROM d)"),
        ] {
            assert!(build_preview_sql(sql, &e).is_err(), "{sql}");
        }
        // SET の値に乱数を使うだけなら、対象の行は決まっている
        assert!(build_preview_sql("UPDATE t SET a = RAND() WHERE id = 1", &DbEngine::Mysql).is_ok());
    }

    async fn check(conn: &mut Conn<'_>, engine: &DbEngine, sqls: &[&str]) -> Vec<DmlPreviewItem> {
        let v: Vec<String> = sqls.iter().map(|s| s.to_string()).collect();
        run(conn, &v, engine).await.items
    }

    #[tokio::test]
    async fn sqlite_counts_rows_without_changing_them() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, v INT); INSERT INTO t VALUES (1,1),(2,1),(3,9);").unwrap();
        let items = check(
            &mut Conn::Sqlite(&mut db),
            &DbEngine::Sqlite,
            &["UPDATE t SET v = 0 WHERE v = 1", "DELETE FROM t", "PRAGMA foreign_keys = ON", "DELETE FROM t WHERE id = 1"],
        )
        .await;
        assert_eq!(items[0].count, Some(2));
        assert_eq!(items[0].rows.len(), 2);
        assert_eq!((items[1].count, items[1].after_writes), (Some(3), true));
        assert_eq!(items[2].count, None);
        assert!(items[2].unavailable.is_some());
        assert_eq!(db.query_row("SELECT SUM(v) FROM t", [], |r| r.get::<_, i64>(0)).unwrap(), 11);
        // 終わらない読み取りは時間で止まる
        let slow = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT COUNT(*) FROM c";
        let e = db::read_rows_sqlite_timeout(&db, slow, Duration::from_millis(200)).unwrap_err();
        assert!(is_timeout_error(&e), "{e}");
    }

    #[tokio::test]
    async fn mysql_preview_sees_the_open_transaction() {
        let Ok(url) = std::env::var("KIRISQL_TEST_MYSQL_URL") else {
            eprintln!("KIRISQL_TEST_MYSQL_URL 未設定のためスキップ");
            return;
        };
        let state = AppState::new();
        db::test_session_for_url(&state, "p", &url, false).await;
        let arc = state.sessions.lock().await.get("p").cloned().unwrap();
        let m = db::get_or_open_tab_mysql(&arc, "t").await.unwrap();
        let exec = |sql: &'static str| {
            let m = m.clone();
            async move {
                let mut g = m.lock().await;
                let r = db::run_pinned_mysql_statement(&mut g, sql, None, false).await;
                assert!(!r.is_error, "{sql}: {}", r.status_message);
                r
            }
        };
        exec("DROP TABLE IF EXISTS kiri_prev_o, kiri_prev_c").await;
        exec("CREATE TABLE kiri_prev_c (id INT PRIMARY KEY, pref VARCHAR(20))").await;
        exec("CREATE TABLE kiri_prev_o (id INT PRIMARY KEY, c INT, total INT)").await;
        exec("INSERT INTO kiri_prev_c VALUES (1,'東京都'),(2,'大阪府')").await;
        exec("INSERT INTO kiri_prev_o VALUES (1,1,10),(2,1,20),(3,2,30)").await;
        exec("START TRANSACTION").await;
        exec("INSERT INTO kiri_prev_o VALUES (4,1,40)").await;
        exec("CREATE TEMPORARY TABLE kiri_prev_tmp AS SELECT 1 AS id").await;
        let sqls: Vec<String> = [
            "UPDATE kiri_prev_o SET total = 0 WHERE c = 1",
            "UPDATE kiri_prev_o o JOIN kiri_prev_c c ON c.id = o.c SET o.total = 1 WHERE c.pref = '東京都'",
            "DELETE FROM kiri_prev_o WHERE id IN (SELECT id FROM kiri_prev_tmp)",
            "DELETE FROM kiri_prev_o ORDER BY id DESC LIMIT 2",
            "DELETE FROM kiri_prev_nothing",
        ]
        .map(String::from)
        .to_vec();
        let r = preview_dml(&state, "p", "t", &sqls).await.unwrap();
        let counts: Vec<_> = r.items.iter().map(|i| i.count).collect();
        assert_eq!(counts, [Some(3), Some(3), Some(1), Some(2), None], "{:?}", r.items);
        assert_eq!(r.items[0].rows[2], [Some("4".into()), Some("1".into()), Some("40".into())]);
        assert!(r.items[1].joined && r.items[3].limited);
        assert_eq!(r.items[3].rows[0][0].as_deref(), Some("4"));
        assert!(r.items[4].unavailable.is_some());
        // 時間切れでも接続とトランザクションは生きている
        {
            let mut g = m.lock().await;
            let e = db::read_rows_mysql(&mut g.conn, "SET STATEMENT max_statement_time=1 FOR SELECT COUNT(*) FROM information_schema.columns a, information_schema.columns b, information_schema.columns c")
                .await
                .unwrap_err();
            assert!(is_timeout_error(&e), "{e}");
        }
        let left = exec("SELECT COUNT(*) FROM kiri_prev_o").await;
        assert_eq!(left.rows[0][0].as_deref(), Some("4"));
        exec("ROLLBACK").await;
        let left = exec("SELECT COUNT(*), SUM(total) FROM kiri_prev_o").await;
        assert_eq!(left.rows[0], [Some("3".into()), Some("60".into())]);
        exec("DROP TABLE kiri_prev_o, kiri_prev_c").await;
    }

    #[tokio::test]
    async fn pg_preview_keeps_the_transaction_usable() {
        let Ok(url) = std::env::var("KIRISQL_TEST_PG_URL") else {
            eprintln!("KIRISQL_TEST_PG_URL 未設定のためスキップ");
            return;
        };
        let state = AppState::new();
        db::test_session_for_url(&state, "p", &url, false).await;
        let arc = state.sessions.lock().await.get("p").cloned().unwrap();
        let p = db::get_or_open_tab_pg(&arc, "t").await.unwrap();
        let exec = |sql: &'static str| {
            let p = p.clone();
            async move {
                let mut g = p.lock().await;
                let r = db::run_pinned_pg_statement(&mut g, sql, None, false).await;
                assert!(!r.is_error, "{sql}: {}", r.status_message);
                r
            }
        };
        exec("DROP TABLE IF EXISTS kiri_prev_o, kiri_prev_c").await;
        exec("DROP SEQUENCE IF EXISTS kiri_prev_seq").await;
        exec("CREATE SEQUENCE kiri_prev_seq").await;
        exec("CREATE OR REPLACE FUNCTION kiri_prev_bump() RETURNS bigint LANGUAGE sql AS $$ SELECT nextval('kiri_prev_seq') $$").await;
        exec("CREATE TABLE kiri_prev_c (id INT, pref TEXT)").await;
        exec("CREATE TABLE kiri_prev_o (id INT PRIMARY KEY, c INT, total INT)").await;
        // 顧客 1 を 2 行にして、結合で同じ注文が 2 回出るようにする
        exec("INSERT INTO kiri_prev_c VALUES (1,'東京都'),(1,'東京都'),(2,'大阪府')").await;
        exec("INSERT INTO kiri_prev_o VALUES (1,1,10),(2,1,20),(3,2,30)").await;
        let sqls: Vec<String> = [
            "UPDATE kiri_prev_o o SET total = 0 FROM kiri_prev_c c WHERE c.id = o.c AND c.pref = '東京都'",
            "DELETE FROM kiri_prev_nothing",
            "DELETE FROM kiri_prev_o WHERE kiri_prev_bump() > 0",
            "DELETE FROM kiri_prev_o WHERE id = 4",
        ]
        .map(String::from)
        .to_vec();
        // トランザクションの外
        let r = preview_dml(&state, "p", "t", &sqls).await.unwrap();
        let counts: Vec<_> = r.items.iter().map(|i| i.count).collect();
        assert_eq!(counts, [Some(2), None, None, Some(0)], "{:?}", r.items);
        // 外では何も開いたままにしない
        let tx = exec("SELECT pg_current_xact_id_if_assigned() IS NULL, current_setting('transaction_read_only'), current_setting('statement_timeout')").await;
        assert_eq!(tx.rows[0][1].as_deref(), Some("off"));
        assert_eq!(tx.rows[0][2].as_deref(), Some("0"));
        exec("BEGIN").await;
        exec("INSERT INTO kiri_prev_o VALUES (4,1,40)").await;
        let r = preview_dml(&state, "p", "t", &sqls).await.unwrap();
        let counts: Vec<_> = r.items.iter().map(|i| i.count).collect();
        assert_eq!(counts, [Some(3), None, None, Some(1)], "{:?}", r.items);
        // 途中の確認が失敗しても、続けて書き込めて、巻き戻しも効く
        exec("UPDATE kiri_prev_o SET total = 0 WHERE id = 1").await;
        {
            let mut g = p.lock().await;
            let e = db::read_rows_pg_guarded(&mut g.conn, "SELECT pg_sleep(5)", Duration::from_millis(200)).await.unwrap_err();
            assert!(is_timeout_error(&e), "{e}");
        }
        exec("ROLLBACK").await;
        let left = exec("SELECT COUNT(*), SUM(total) FROM kiri_prev_o").await;
        assert_eq!(left.rows[0], [Some("3".into()), Some("60".into())]);
        // 条件の関数が番号を進めていない
        let seq = exec("SELECT is_called::text FROM kiri_prev_seq").await;
        assert_eq!(seq.rows[0][0].as_deref(), Some("false"));
        exec("DROP TABLE kiri_prev_o, kiri_prev_c").await;
        exec("DROP FUNCTION kiri_prev_bump()").await;
        exec("DROP SEQUENCE kiri_prev_seq").await;
    }
}
