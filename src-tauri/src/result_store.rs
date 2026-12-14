//! 実行結果の行を Rust 側にも持っておき、コピー・ファイル出力のときに画面から行を送り返さずに済ませる。
//!
//! 以前は Excel 書式付きコピーで、画面が全行の HTML を組み立ててから Rust へ送っていた
//! （10 万行 × 20 列で 3.9 秒、送る量は 326 MB）。今は画面からは「どの行・列を、どの順で」だけを送り、
//! 文字列の組み立てとクリップボードへの書き込みを Rust で行う。
//!
//! 出力の形は以前の src/excelClipboard.ts の copyGridForExcel と src/resultExtractors.ts の extractText と同じ。

use crate::models::{DbEngine, SharedRows};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

// MARK: - 保管

/// タブごとに最新の実行結果だけを持つ。合計がこれを超えたら古いタブの結果から捨てる
/// （捨てた結果のコピーは、画面側の以前の方法で行う）。
const MAX_STORE_BYTES: usize = 1024 * 1024 * 1024;

struct Stored {
    columns: Vec<String>,
    /// 列の型名（分からない列は空文字）
    column_types: Vec<String>,
    rows: SharedRows,
    bytes: usize,
}

#[derive(Default)]
struct Store {
    results: HashMap<String, Arc<Stored>>,
    /// タブ → そのタブの結果 ID（最後の実行分）
    by_tab: HashMap<String, Vec<String>>,
    /// タブを使った順（古い順）
    tab_order: Vec<String>,
    total_bytes: usize,
}

fn store() -> &'static Mutex<Store> {
    static S: std::sync::OnceLock<Mutex<Store>> = std::sync::OnceLock::new();
    S.get_or_init(|| Mutex::new(Store::default()))
}

fn tab_key(profile_id: &str, tab_id: &str) -> String {
    format!("{profile_id}\u{1}{tab_id}")
}

fn estimate_bytes(rows: &SharedRows) -> usize {
    rows.iter()
        .map(|r| r.iter().map(|c| c.as_ref().map_or(0, |s| s.len()) + 24).sum::<usize>() + 24)
        .sum()
}

impl Store {
    fn release_tab(&mut self, key: &str) {
        if let Some(ids) = self.by_tab.remove(key) {
            for id in ids {
                if let Some(s) = self.results.remove(&id) {
                    self.total_bytes -= s.bytes;
                }
            }
        }
        self.tab_order.retain(|k| k != key);
    }
}

/// タブの実行結果を保管し直す（前回の結果は捨てる）。`results` の順に ID を返す
pub fn replace_tab(
    profile_id: &str,
    tab_id: &str,
    results: Vec<(Vec<String>, Vec<String>, SharedRows)>,
) -> Vec<String> {
    let key = tab_key(profile_id, tab_id);
    let prepared: Vec<(String, Arc<Stored>)> = results
        .into_iter()
        .map(|(columns, column_types, rows)| {
            let bytes = estimate_bytes(&rows);
            (uuid::Uuid::new_v4().to_string(), Arc::new(Stored { columns, column_types, rows, bytes }))
        })
        .collect();
    let mut st = store().lock().unwrap();
    st.release_tab(&key);
    let ids: Vec<String> = prepared.iter().map(|(id, _)| id.clone()).collect();
    for (id, s) in prepared {
        st.total_bytes += s.bytes;
        st.results.insert(id, s);
    }
    st.by_tab.insert(key.clone(), ids.clone());
    st.tab_order.push(key.clone());
    // 上限を超えたら、使ったのが古いタブから捨てる（今のタブは残す）
    while st.total_bytes > MAX_STORE_BYTES {
        let Some(oldest) = st.tab_order.iter().find(|k| **k != key).cloned() else { break };
        st.release_tab(&oldest);
    }
    ids
}

pub fn release_tab(profile_id: &str, tab_id: &str) {
    store().lock().unwrap().release_tab(&tab_key(profile_id, tab_id));
}

pub fn release_profile(profile_id: &str) {
    let prefix = format!("{profile_id}\u{1}");
    let mut st = store().lock().unwrap();
    let keys: Vec<String> = st.by_tab.keys().filter(|k| k.starts_with(&prefix)).cloned().collect();
    for k in keys {
        st.release_tab(&k);
    }
}

pub const NOT_FOUND: &str = "結果がアプリ内に残っていません";

fn get(result_id: &str) -> Result<Arc<Stored>, String> {
    store().lock().unwrap().results.get(result_id).cloned().ok_or_else(|| NOT_FOUND.to_string())
}

/// 保管している結果の列・列の型名・行（ファイル出力用）
pub fn columns_and_rows(result_id: &str) -> Result<(Vec<String>, Vec<String>, SharedRows), String> {
    let s = get(result_id)?;
    Ok((s.columns.clone(), s.column_types.clone(), s.rows.clone()))
}

// MARK: - コピー

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyResultRequest {
    pub result_id: String,
    /// 並べ替え・絞り込み後の行（実行結果の行番号。結果の行数以上は inserted_rows の行）。省略時は全行
    pub row_indices: Option<Vec<usize>>,
    /// コピーする列の番号。省略時は全列
    pub col_indices: Option<Vec<usize>>,
    /// 画面で編集中の値 [行番号, 列番号, 値]
    #[serde(default)]
    pub edits: Vec<(usize, usize, Option<String>)>,
    /// 画面で追加した（未コミットの）行
    #[serde(default)]
    pub inserted_rows: Vec<Vec<Option<String>>>,
    /// コピー形式（resultExtractors.ts の ExtractorId）
    pub format: String,
    pub engine: DbEngine,
    pub table_name: Option<String>,
    #[serde(default)]
    pub key_columns: Vec<String>,
    /// 選んだ列の論理名（Excel 書式付きコピーの 2 行目）
    #[serde(default)]
    pub logical_headers: Vec<String>,
    #[serde(default)]
    pub include_logical_row: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyResultResponse {
    pub rows: usize,
    pub cols: usize,
}

/// クリップボードに書く内容
pub enum ClipboardPayload {
    Text(String),
    Html { html: String, text: String },
}

/// 保管している結果から、画面で見えている順・選んだ範囲のコピー内容を作る
pub fn build_copy(req: &CopyResultRequest) -> Result<(ClipboardPayload, CopyResultResponse), String> {
    let s = get(&req.result_id)?;
    let raw = s.rows.len();
    let ncol_all = s.columns.len();
    let cols: Vec<usize> = match &req.col_indices {
        Some(c) => c.iter().copied().filter(|&i| i < ncol_all).collect(),
        None => (0..ncol_all).collect(),
    };
    let edits: HashMap<(usize, usize), Option<&str>> =
        req.edits.iter().map(|(r, c, v)| ((*r, *c), v.as_deref())).collect();
    let value = |r: usize, c: usize| -> Option<&str> {
        if r >= raw {
            return req.inserted_rows.get(r - raw).and_then(|row| row.get(c)).and_then(|v| v.as_deref());
        }
        if let Some(v) = edits.get(&(r, c)) {
            return *v;
        }
        s.rows.get(r).and_then(|row| row.get(c)).and_then(|v| v.as_deref())
    };
    let row_ids: Vec<usize> = match &req.row_indices {
        Some(v) => v.clone(),
        None => (0..raw + req.inserted_rows.len()).collect(),
    };
    let rows: Vec<Vec<Option<&str>>> = row_ids.iter().map(|&r| cols.iter().map(|&c| value(r, c)).collect()).collect();
    let col_names: Vec<String> = cols.iter().map(|&c| s.columns[c].clone()).collect();
    let text_cols: Vec<bool> = cols
        .iter()
        .map(|&c| s.column_types.get(c).is_some_and(|t| crate::column_types::is_text_column(t)))
        .collect();
    let resp = CopyResultResponse {
        rows: rows.len(),
        cols: col_names.len(),
    };
    let payload = if req.format == "excel" {
        let (html, text) = excel_clipboard(
            &col_names,
            &text_cols,
            &req.logical_headers,
            &rows,
            true,
            req.include_logical_row,
            cfg!(target_os = "macos"),
        );
        ClipboardPayload::Html { html, text }
    } else {
        ClipboardPayload::Text(extract_text(
            &req.format,
            &col_names,
            &text_cols,
            &rows,
            &req.engine,
            req.table_name.as_deref(),
            &req.key_columns,
        )?)
    };
    Ok((payload, resp))
}

// MARK: - 文字列の組み立て（TypeScript 版と同じ出力）

/// JavaScript の String.prototype.trim が空白とみなす文字
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

/// excelClipboard.ts の isPureNumericLiteral と同じ（先頭 0 の "007" などは数値とみなさない）
pub fn is_pure_numeric_literal(raw: &str) -> bool {
    let s = js_trim(raw);
    if s.is_empty() {
        return false;
    }
    let unsigned = s.strip_prefix('-').unwrap_or(s);
    let (int_part, frac) = match unsigned.split_once('.') {
        Some((i, f)) => (i, Some(f)),
        None => (unsigned, None),
    };
    let digits = |x: &str| !x.is_empty() && x.bytes().all(|b| b.is_ascii_digit());
    if !digits(int_part) || frac.is_some_and(|f| !digits(f)) {
        return false;
    }
    !(int_part.len() > 1 && int_part.starts_with('0'))
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    escape_html_into(s, &mut out);
    out
}

fn escape_html_into(s: &str, out: &mut String) {
    if !s.contains(['&', '<', '>', '"']) {
        out.push_str(s);
        return;
    }
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
}

/// 改行・タブの並びを 1 つの空白にする（TSV で行・列が崩れないように）
fn flatten_tsv_cell(v: &str, out: &mut String) {
    let mut in_run = false;
    for ch in v.chars() {
        if matches!(ch, '\r' | '\n' | '\t') {
            if !in_run {
                out.push(' ');
                in_run = true;
            }
        } else {
            out.push(ch);
            in_run = false;
        }
    }
}

/// Excel 書式付きコピー: (HTML, TSV)。copyGridForExcel と同じ
///
/// `text_cols[c]` が true の列は、型が文字列などなので値が数字だけでも文字列として貼り付ける
/// （足りない分は false = 値を見て判断）。
pub fn excel_clipboard(
    columns: &[String],
    text_cols: &[bool],
    logical_headers: &[String],
    rows: &[Vec<Option<&str>>],
    include_headers: bool,
    include_logical_row: bool,
    mac_fragment_markers: bool,
) -> (String, String) {
    let col_count = columns.len();
    let has_logical = include_headers
        && include_logical_row
        && logical_headers.iter().any(|l| !js_trim(l).is_empty());
    fn cell<'a>(r: &[Option<&'a str>], c: usize) -> Option<&'a str> {
        r.get(c).copied().flatten()
    }

    // 列ごとに、値がすべて数値なら右寄せ、そうでなければ文字列として扱う
    let col_is_numeric: Vec<bool> = (0..col_count)
        .map(|c| {
            if text_cols.get(c).copied().unwrap_or(false) {
                return false;
            }
            let mut saw = false;
            for r in rows {
                if let Some(v) = cell(r, c) {
                    if !js_trim(v).is_empty() {
                        saw = true;
                        if !is_pure_numeric_literal(v) {
                            return false;
                        }
                    }
                }
            }
            saw
        })
        .collect();

    let mut tsv = String::new();
    let mut first_line = true;
    let mut new_line = |tsv: &mut String| {
        if !first_line {
            tsv.push('\n');
        }
        first_line = false;
    };
    if include_headers {
        new_line(&mut tsv);
        tsv.push_str(&columns.join("\t"));
        if has_logical {
            new_line(&mut tsv);
            let l: Vec<&str> = (0..col_count).map(|i| logical_headers.get(i).map_or("", |s| s.as_str())).collect();
            tsv.push_str(&l.join("\t"));
        }
    }
    for r in rows {
        new_line(&mut tsv);
        for c in 0..col_count {
            if c > 0 {
                tsv.push('\t');
            }
            if let Some(v) = cell(r, c) {
                flatten_tsv_cell(v, &mut tsv);
            }
        }
    }

    let border = "border:.5pt solid #595959;";
    let base = format!("{border}padding:2px 5px;white-space:nowrap;vertical-align:middle;");
    let st_kh = format!("{base}background:#C6EFCE;color:#1B4D2E;font-weight:bold;mso-pattern:black none;");
    let st_kl = format!("{base}background:#E2EFDA;color:#2F5538;font-weight:normal;mso-pattern:black none;");
    let st_kt = format!("{base}mso-number-format:\"\\@\";");
    let st_kd = format!("{base}text-align:right;");
    let st_kn = format!("{base}color:#888888;font-style:italic;");
    let mut body = String::new();
    if include_headers {
        body.push_str("<tr>");
        for c in columns {
            body.push_str(&format!("<th class=\"kh\" bgcolor=\"#C6EFCE\" style='{st_kh}'>{}</th>", escape_html(c)));
        }
        body.push_str("</tr>");
        if has_logical {
            body.push_str("<tr>");
            for i in 0..col_count {
                let l = logical_headers.get(i).map_or("", |s| s.as_str());
                body.push_str(&format!("<th class=\"kl\" bgcolor=\"#E2EFDA\" style='{st_kl}'>{}</th>", escape_html(l)));
            }
            body.push_str("</tr>");
        }
    }
    let kn = format!("<td class=\"kn\" style='{st_kn}'></td>");
    let kd_open = format!("<td class=\"kd\" style='{st_kd}'>");
    let kt_open = format!("<td class=\"kt\" style='{st_kt}'>");
    for r in rows {
        body.push_str("<tr>");
        for c in 0..col_count {
            match cell(r, c) {
                None => body.push_str(&kn),
                Some(v) => {
                    body.push_str(if col_is_numeric[c] { &kd_open } else { &kt_open });
                    escape_html_into(v, &mut body);
                    body.push_str("</td>");
                }
            }
        }
        body.push_str("</tr>");
    }
    // Mac の Excel は <!--StartFragment--> / <!--EndFragment--> の目印が無い HTML を簡易モードで読むため、
    // table の内側に目印を置く。Windows は arboard が CF_HTML の目印を外側に付けるので二重にしない。
    let (fs, fe) = if mac_fragment_markers {
        ("<!--StartFragment-->", "<!--EndFragment-->")
    } else {
        ("", "")
    };
    let html = format!(
        "<!DOCTYPE html>
<html xmlns:o=\"urn:schemas-microsoft-com:office:office\" xmlns:x=\"urn:schemas-microsoft-com:office:excel\">
<head><meta charset=\"utf-8\"><style>
table {{ border-collapse: collapse; font-family: \"Yu Gothic UI\", Meiryo, sans-serif; font-size: 10pt; }}
th, td {{ border: .5pt solid #595959; padding: 2px 5px; white-space: nowrap; vertical-align: middle; }}
th.kh {{ background: #C6EFCE; mso-pattern: black none; color: #1B4D2E; font-weight: bold; }}
th.kl {{ background: #E2EFDA; mso-pattern: black none; color: #2F5538; font-weight: normal; }}
td.kt {{ mso-number-format: \"\\@\"; }}
td.kd {{ text-align: right; }}
td.kn {{ color: #888888; font-style: italic; }}
</style></head>
<body><table border=\"1\" cellspacing=\"0\" style=\"border-collapse:collapse;\">{fs}{body}{fe}</table></body></html>"
    );
    (html, tsv)
}

fn quote_ident(name: &str, engine: &DbEngine) -> String {
    crate::data_diff::quote_ident(name, engine)
}

/// excelClipboard.ts の quoteQualifiedTable と同じ（"a.b" を `a`.`b` にする。前後の引用符は外す）
fn quote_qualified_table(table: &str, engine: &DbEngine) -> String {
    table
        .split('.')
        .map(js_trim)
        .filter(|p| !p.is_empty())
        .map(|p| {
            let p = p.strip_prefix(['`', '"']).unwrap_or(p);
            let p = p.strip_suffix(['`', '"']).unwrap_or(p);
            quote_ident(p, engine)
        })
        .collect::<Vec<_>>()
        .join(".")
}

/// `text` が true（列の型が文字列など）なら、数字だけの値でも '...' で囲む
fn sql_literal(v: Option<&str>, engine: &DbEngine, text: bool) -> String {
    match v {
        None => "NULL".to_string(),
        Some(s) if !text && is_pure_numeric_literal(s) => js_trim(s).to_string(),
        Some(s) => crate::data_diff::escape_sql_string_literal(s, engine),
    }
}

fn delimited_field(v: Option<&str>, sep: char, out: &mut String) {
    let Some(v) = v else { return };
    if v.contains(sep) || v.contains('"') || v.contains('\n') || v.contains('\r') {
        out.push('"');
        out.push_str(&v.replace('"', "\"\""));
        out.push('"');
    } else {
        out.push_str(v);
    }
}

fn to_delimited(cols: &[String], rows: &[Vec<Option<&str>>], sep: char) -> String {
    let mut out = String::new();
    for (i, c) in cols.iter().enumerate() {
        if i > 0 {
            out.push(sep);
        }
        delimited_field(Some(c), sep, &mut out);
    }
    for r in rows {
        out.push('\n');
        for (i, v) in r.iter().enumerate() {
            if i > 0 {
                out.push(sep);
            }
            delimited_field(*v, sep, &mut out);
        }
    }
    out
}

/// JSON にするとき、数値として書いても元の文字列と同じになる値だけを数値にする（巨大な ID などは文字列のまま）
fn json_value(v: Option<&str>, text: bool) -> String {
    match v {
        None => "null".to_string(),
        Some(s) => {
            if !text && is_pure_numeric_literal(s) {
                let t = js_trim(s);
                if let Ok(n) = t.parse::<f64>() {
                    if n.is_finite() && ryu_js::Buffer::new().format(n) == t {
                        return t.to_string();
                    }
                }
            }
            serde_json::to_string(s).unwrap_or_default()
        }
    }
}

fn key_indices(cols: &[String], key_columns: &[String]) -> Vec<usize> {
    let idx: Vec<usize> = key_columns
        .iter()
        .filter_map(|k| {
            let lk = k.to_lowercase();
            cols.iter().position(|c| c.to_lowercase() == lk)
        })
        .collect();
    // 主キーがコピー範囲に全部含まれていなければ、行の特定には全列を使う
    if idx.is_empty() || idx.len() != key_columns.len() {
        return (0..cols.len()).collect();
    }
    idx
}

fn where_condition(
    cols: &[String],
    text_cols: &[bool],
    row: &[Option<&str>],
    keys: &[usize],
    engine: &DbEngine,
) -> String {
    keys.iter()
        .map(|&ci| {
            let v = row.get(ci).copied().flatten();
            match v {
                None => format!("{} IS NULL", quote_ident(&cols[ci], engine)),
                Some(_) => format!("{} = {}", quote_ident(&cols[ci], engine), sql_literal(v, engine, is_text(text_cols, ci))),
            }
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn is_text(text_cols: &[bool], c: usize) -> bool {
    text_cols.get(c).copied().unwrap_or(false)
}

/// resultExtractors.ts の extractText と同じ。`text_cols` は excel_clipboard と同じ意味
pub fn extract_text(
    id: &str,
    cols: &[String],
    text_cols: &[bool],
    rows: &[Vec<Option<&str>>],
    engine: &DbEngine,
    table_name: Option<&str>,
    key_columns: &[String],
) -> Result<String, String> {
    let table = quote_qualified_table(table_name.filter(|t| !t.is_empty()).unwrap_or("table_name"), engine);
    let col_list = cols.iter().map(|c| quote_ident(c, engine)).collect::<Vec<_>>().join(", ");
    let lits = |r: &Vec<Option<&str>>| {
        r.iter()
            .enumerate()
            .map(|(c, v)| sql_literal(*v, engine, is_text(text_cols, c)))
            .collect::<Vec<_>>()
            .join(", ")
    };
    Ok(match id {
        "excel" | "tsv" => to_delimited(cols, rows, '\t'),
        "csv" => to_delimited(cols, rows, ','),
        "pipe" => to_delimited(cols, rows, '|'),
        "semicolon" => to_delimited(cols, rows, ';'),
        "markdown" => {
            let esc = |v: Option<&str>| match v {
                None => "NULL".to_string(),
                Some(s) => s.replace('|', "\\|").replace("\r\n", " ").replace('\n', " "),
            };
            let mut lines = vec![
                format!("| {} |", cols.iter().map(|c| esc(Some(c))).collect::<Vec<_>>().join(" | ")),
                format!("| {} |", cols.iter().map(|_| "---").collect::<Vec<_>>().join(" | ")),
            ];
            for r in rows {
                lines.push(format!("| {} |", r.iter().map(|v| esc(*v)).collect::<Vec<_>>().join(" | ")));
            }
            lines.join("\n")
        }
        "json" => {
            if rows.is_empty() {
                return Ok("[]".to_string());
            }
            // 同じ列名が 2 回出たら、位置は最初・値は後のもの（JavaScript のオブジェクトと同じ）
            let mut order: Vec<usize> = Vec::new();
            let mut first_of: HashMap<&str, usize> = HashMap::new();
            let mut last_of: Vec<usize> = Vec::new();
            for (i, c) in cols.iter().enumerate() {
                match first_of.get(c.as_str()) {
                    Some(&slot) => last_of[slot] = i,
                    None => {
                        first_of.insert(c, order.len());
                        order.push(i);
                        last_of.push(i);
                    }
                }
            }
            // JavaScript のオブジェクトは "0" "12" のような配列添字の形のキーを先に（数の順で）並べる
            let index_key = |k: &str| -> Option<u64> {
                if k == "0" || (!k.starts_with('0') && !k.is_empty() && k.len() <= 10 && k.bytes().all(|b| b.is_ascii_digit())) {
                    k.parse::<u64>().ok().filter(|&n| n < 4_294_967_295)
                } else {
                    None
                }
            };
            let mut slots: Vec<usize> = (0..order.len()).collect();
            slots.sort_by_key(|&k| match index_key(&cols[order[k]]) {
                Some(n) => (0, n, k),
                None => (1, 0, k),
            });
            let order: Vec<usize> = slots.iter().map(|&k| order[k]).collect();
            let last_of: Vec<usize> = slots.iter().map(|&k| last_of[k]).collect();
            let keys: Vec<String> = order.iter().map(|&i| serde_json::to_string(&cols[i]).unwrap_or_default()).collect();
            let mut out = String::from("[");
            for (ri, r) in rows.iter().enumerate() {
                out.push_str(if ri == 0 { "\n  " } else { ",\n  " });
                if keys.is_empty() {
                    out.push_str("{}");
                    continue;
                }
                out.push('{');
                for (k, key) in keys.iter().enumerate() {
                    out.push_str(if k == 0 { "\n    " } else { ",\n    " });
                    out.push_str(key);
                    out.push_str(": ");
                    out.push_str(&json_value(r.get(last_of[k]).copied().flatten(), is_text(text_cols, last_of[k])));
                }
                out.push_str("\n  }");
            }
            out.push_str("\n]");
            out
        }
        "html" => {
            let cell = |tag: &str, v: Option<&str>| match v {
                None => format!("<{tag}>NULL</{tag}>"),
                Some(s) => format!("<{tag}>{}</{tag}>", escape_html(s)),
            };
            let mut lines = vec![
                "<table>".to_string(),
                format!("  <tr>{}</tr>", cols.iter().map(|c| cell("th", Some(c))).collect::<String>()),
            ];
            for r in rows {
                lines.push(format!("  <tr>{}</tr>", r.iter().map(|v| cell("td", *v)).collect::<String>()));
            }
            lines.push("</table>".to_string());
            lines.join("\n")
        }
        "sql-insert" => rows
            .iter()
            .map(|r| format!("INSERT INTO {table} ({col_list}) VALUES ({});", lits(r)))
            .collect::<Vec<_>>()
            .join("\n"),
        "sql-insert-multirow" => {
            if rows.is_empty() {
                return Ok(String::new());
            }
            format!(
                "INSERT INTO {table} ({col_list}) VALUES\n{};",
                rows.iter().map(|r| format!("  ({})", lits(r))).collect::<Vec<_>>().join(",\n")
            )
        }
        "sql-update" => {
            let keys = key_indices(cols, key_columns);
            let key_set: HashSet<usize> = keys.iter().copied().collect();
            let set_idx: Vec<usize> = (0..cols.len()).filter(|i| !key_set.contains(i)).collect();
            let set_cols: Vec<usize> = if set_idx.is_empty() { (0..cols.len()).collect() } else { set_idx };
            rows.iter()
                .map(|r| {
                    let sets = set_cols
                        .iter()
                        .map(|&ci| format!("{} = {}", quote_ident(&cols[ci], engine), sql_literal(r.get(ci).copied().flatten(), engine, is_text(text_cols, ci))))
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!("UPDATE {table} SET {sets} WHERE {};", where_condition(cols, text_cols, r, &keys, engine))
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        "where" => {
            let keys = key_indices(cols, key_columns);
            match rows.len() {
                0 => String::new(),
                1 => where_condition(cols, text_cols, &rows[0], &keys, engine),
                _ => rows
                    .iter()
                    .map(|r| format!("({})", where_condition(cols, text_cols, r, &keys, engine)))
                    .collect::<Vec<_>>()
                    .join("\n OR "),
            }
        }
        "in-list" => {
            let mut seen: HashSet<&str> = HashSet::new();
            let mut lits: Vec<String> = Vec::new();
            for r in rows {
                for (c, v) in r.iter().enumerate() {
                    let Some(v) = *v else { continue };
                    if seen.insert(v) {
                        lits.push(sql_literal(Some(v), engine, is_text(text_cols, c)));
                    }
                }
            }
            if lits.is_empty() {
                "(NULL)".to_string()
            } else {
                format!("({})", lits.join(", "))
            }
        }
        other => return Err(format!("未対応のコピー形式です: {other}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numeric_literal_rules() {
        for (s, ok) in [("12", true), (" -3.5 ", true), ("007", false), ("0.5", true), ("1e3", false), ("", false), ("-", false), ("1.", false), ("\u{3000}5", true), ("１２", false)] {
            assert_eq!(is_pure_numeric_literal(s), ok, "{s:?}");
        }
    }

    #[test]
    fn json_numbers_match_js() {
        assert_eq!(json_value(Some("12"), false), "12");
        assert_eq!(json_value(Some("1.50"), false), "\"1.50\"");
        assert_eq!(json_value(Some("12345678901234567890"), false), "\"12345678901234567890\"");
        assert_eq!(json_value(Some("0.0000001"), false), "\"0.0000001\"");
        assert_eq!(json_value(Some("-0"), false), "\"-0\"");
        assert_eq!(json_value(None, false), "null");
    }

    #[test]
    fn store_replaces_and_releases() {
        let rows: SharedRows = vec![vec![Some("a".to_string())]].into();
        let ids = replace_tab("p", "t", vec![(vec!["c".into()], vec![], rows.clone())]);
        assert!(get(&ids[0]).is_ok());
        let ids2 = replace_tab("p", "t", vec![(vec!["c".into()], vec![], rows)]);
        assert!(get(&ids[0]).is_err());
        release_profile("p");
        assert!(get(&ids2[0]).is_err());
    }

    #[test]
    fn copy_uses_visible_order_edits_and_inserted_rows() {
        let rows: SharedRows = vec![
            vec![Some("1".into()), Some("a".into())],
            vec![Some("2".into()), Some("b".into())],
            vec![Some("3".into()), None],
        ]
        .into();
        let ids = replace_tab("pc", "t", vec![(vec!["id".into(), "name".into()], vec![], rows)]);
        let req = CopyResultRequest {
            result_id: ids[0].clone(),
            row_indices: Some(vec![3, 2, 0]),
            col_indices: Some(vec![1]),
            edits: vec![(0, 1, Some("A2".into())), (2, 1, Some("c".into()))],
            inserted_rows: vec![vec![Some("9".into()), Some("new".into())]],
            format: "csv".into(),
            engine: DbEngine::Mysql,
            table_name: None,
            key_columns: vec![],
            logical_headers: vec![],
            include_logical_row: false,
        };
        let (payload, resp) = build_copy(&req).unwrap();
        let ClipboardPayload::Text(t) = payload else { panic!() };
        assert_eq!(t, "name\nnew\nc\nA2");
        assert_eq!((resp.rows, resp.cols), (3, 1));

        // 全行・全列（省略）
        let all = CopyResultRequest { row_indices: None, col_indices: None, edits: vec![], format: "tsv".into(), ..req.clone() };
        let (payload, _) = build_copy(&all).unwrap();
        let ClipboardPayload::Text(t) = payload else { panic!() };
        assert_eq!(t, "id\tname\n1\ta\n2\tb\n3\t\n9\tnew");

        // Excel は HTML と TSV の両方
        let ex = CopyResultRequest { format: "excel".into(), ..all };
        assert!(matches!(build_copy(&ex).unwrap().0, ClipboardPayload::Html { .. }));
        release_tab("pc", "t");
        assert_eq!(build_copy(&ex).err().unwrap(), NOT_FOUND);
    }

    /// 文字列型の列（顧客番号 VARCHAR など）は、数字だけの値でも文字列として扱う
    #[test]
    fn text_typed_columns_stay_text() {
        let rows: SharedRows = vec![
            vec![Some("100041".into()), Some("5".into())],
            vec![Some("204485".into()), Some("7".into())],
        ]
        .into();
        let ids = replace_tab(
            "pt",
            "t",
            vec![(vec!["customer_no".into(), "qty".into()], vec!["VARCHAR".into(), "INT".into()], rows)],
        );
        let req = |format: &str| CopyResultRequest {
            result_id: ids[0].clone(),
            row_indices: None,
            col_indices: None,
            edits: vec![],
            inserted_rows: vec![],
            format: format.into(),
            engine: DbEngine::Postgresql,
            table_name: Some("t".into()),
            key_columns: vec![],
            logical_headers: vec![],
            include_logical_row: false,
        };
        let text = |f: &str| match build_copy(&req(f)).unwrap().0 {
            ClipboardPayload::Text(t) => t,
            ClipboardPayload::Html { html, .. } => html,
        };
        assert_eq!(text("in-list"), "('100041', 5, '204485', 7)");
        assert!(text("sql-insert").starts_with(r#"INSERT INTO "t" ("customer_no", "qty") VALUES ('100041', 5);"#));
        assert!(text("json").contains(r#""customer_no": "100041""#));
        assert!(text("json").contains(r#""qty": 5"#));
        let html = text("excel");
        // 顧客番号の 2 行は文字列 (kt)、数量の 2 行だけ数値 (kd)
        assert_eq!(html.matches("<td class=\"kd\"").count(), 2, "{html}");
        assert_eq!(html.matches("<td class=\"kt\"").count(), 2, "{html}");
        // 型が分からない列（空文字）は従来どおり値を見て判断
        let ids2 = replace_tab("pt", "t", vec![(vec!["n".into()], vec!["".into()], vec![vec![Some("12".into())]].into())]);
        let r2 = CopyResultRequest { result_id: ids2[0].clone(), ..req("in-list") };
        let ClipboardPayload::Text(t) = build_copy(&r2).unwrap().0 else { panic!() };
        assert_eq!(t, "(12)");
        release_tab("pt", "t");
    }

    /// 画面 (ResultPane の copyViaRust) が送る形をそのまま受け取れること
    #[test]
    fn request_from_ui_deserializes() {
        let json = r#"{"resultId":"r1","rowIndices":[49,112,175],"colIndices":[1,2],"edits":[[3,1,"x"],[4,0,null]],"insertedRows":[["1",null]],"format":"excel","engine":"mysql","tableName":null,"keyColumns":[],"logicalHeaders":["",""],"includeLogicalRow":true}"#;
        let r: CopyResultRequest = serde_json::from_str(json).unwrap();
        assert_eq!(r.row_indices, Some(vec![49, 112, 175]));
        assert_eq!(r.edits[1], (4, 0, None));
        assert_eq!(r.engine, DbEngine::Mysql);
        let all = r#"{"resultId":"r1","rowIndices":null,"colIndices":null,"edits":[],"insertedRows":[],"format":"tsv","engine":"postgresql","tableName":"a.b","keyColumns":["id"],"logicalHeaders":[],"includeLogicalRow":false}"#;
        let r: CopyResultRequest = serde_json::from_str(all).unwrap();
        assert!(r.row_indices.is_none() && r.col_indices.is_none());
    }

    /// 10 万行 × 20 列の Excel 書式付きコピーの組み立て時間（KIRISQL_COPY_BENCH で実行）
    #[test]
    fn bench_copy() {
        if std::env::var("KIRISQL_COPY_BENCH").is_err() {
            return;
        }
        for n in [10_000usize, 100_000] {
            let rows: Vec<Vec<Option<String>>> = (0..n)
                .map(|i| {
                    (0..20)
                        .map(|j| match j % 5 {
                            0 => None,
                            1 => Some((i * j).to_string()),
                            2 => Some(format!("名前{} テスト", i % 5000)),
                            _ => Some("2026-12-10 12:34:56".to_string()),
                        })
                        .collect()
                })
                .collect();
            let cols: Vec<String> = (0..20).map(|i| format!("col_{i}")).collect();
            let ids = replace_tab("bench", "t", vec![(cols.clone(), vec![], rows.into())]);
            for fmt in ["excel", "sql-insert", "json", "tsv"] {
                let req = CopyResultRequest {
                    result_id: ids[0].clone(),
                    row_indices: Some((0..n).rev().collect()),
                    col_indices: None,
                    edits: vec![],
                    inserted_rows: vec![],
                    format: fmt.into(),
                    engine: DbEngine::Mysql,
                    table_name: Some("t".into()),
                    key_columns: vec![],
                    logical_headers: cols.clone(),
                    include_logical_row: false,
                };
                let t = std::time::Instant::now();
                let _ = build_copy(&req).unwrap();
                eprintln!("{n} rows {fmt}: {:.0} ms", t.elapsed().as_secs_f64() * 1000.0);
            }
            let (c, _, r) = columns_and_rows(&ids[0]).unwrap();
            let path = std::env::temp_dir().join("kiri_bench.xlsx");
            let t = std::time::Instant::now();
            crate::export::export_xlsx(
                path.to_str().unwrap(),
                &[crate::models::XlsxSheetInput { sheet_title: "s".into(), columns: c.clone(), column_types: vec![], logical_headers: c, rows: r.clone() }],
                false,
            )
            .unwrap();
            eprintln!("{n} rows xlsx save: {:.0} ms", t.elapsed().as_secs_f64() * 1000.0);
            // 以前は画面から行を送っていた: Rust 側の受け取り (JSON の読み込み) の分
            let json = serde_json::to_string(&*r).unwrap();
            let t = std::time::Instant::now();
            let _: Vec<Vec<Option<String>>> = serde_json::from_str(&json).unwrap();
            eprintln!("{n} rows OLD: Rust parse of rows sent from WebView ({:.1} MB): {:.0} ms", json.len() as f64 / 1e6, t.elapsed().as_secs_f64() * 1000.0);
        }
    }

    /// 以前の TypeScript 版で作った出力と突き合わせる（KIRISQL_COPY_FIXTURE が無ければスキップ）
    #[test]
    fn matches_previous_ts_fixture() {
        let Ok(path) = std::env::var("KIRISQL_COPY_FIXTURE") else { return };
        let cases: Vec<serde_json::Value> = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let mut n = 0;
        for (i, c) in cases.iter().enumerate() {
            let cols: Vec<String> = serde_json::from_value(c["columns"].clone()).unwrap();
            let rows_owned: Vec<Vec<Option<String>>> = serde_json::from_value(c["rows"].clone()).unwrap();
            let rows: Vec<Vec<Option<&str>>> = rows_owned.iter().map(|r| r.iter().map(|v| v.as_deref()).collect()).collect();
            let engine: DbEngine = serde_json::from_value(c["engine"].clone()).unwrap();
            if c["kind"] == "excel" {
                let logical: Vec<String> = serde_json::from_value(c["logical"].clone()).unwrap();
                let (html, text) = excel_clipboard(&cols, &[], &logical, &rows, true, c["includeLogical"].as_bool().unwrap(), false);
                assert_eq!(text, c["text"].as_str().unwrap(), "case {i} text");
                assert_eq!(html, c["html"].as_str().unwrap(), "case {i} html");
            } else {
                let table: Option<String> = serde_json::from_value(c["tableName"].clone()).unwrap();
                let keys: Vec<String> = serde_json::from_value(c["keyColumns"].clone()).unwrap();
                let out = extract_text(c["kind"].as_str().unwrap(), &cols, &[], &rows, &engine, table.as_deref(), &keys).unwrap();
                assert_eq!(out, c["out"].as_str().unwrap(), "case {i} {}", c["kind"]);
            }
            n += 1;
        }
        eprintln!("{n} cases matched");
    }
}
