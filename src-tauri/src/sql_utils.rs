use crate::models::{DbEngine, SqlErrorLocation};
use regex::Regex;

#[derive(Debug, Clone)]
pub struct StatementSpan {
    pub statement: String,
    pub start_char: usize,
    pub end_char: usize,
}

fn is_dash_comment_at(chars: &[char], i: usize, engine: &DbEngine) -> bool {
    let n = chars.len();
    if i + 1 >= n || chars[i] != '-' || chars[i + 1] != '-' {
        return false;
    }
    match engine {
        // In MySQL, `--` starts a comment ONLY when followed by whitespace/control char or EOF (so `5--1` is subtraction).
        DbEngine::Mysql => {
            if i + 2 >= n {
                true
            } else {
                let next = chars[i + 2];
                next.is_whitespace() || next.is_control()
            }
        }
        DbEngine::Postgresql | DbEngine::Sqlite => true,
    }
}

fn is_hash_comment_at(chars: &[char], i: usize, engine: &DbEngine) -> bool {
    matches!(engine, DbEngine::Mysql) && i < chars.len() && chars[i] == '#'
}

/// Try to parse a client-side `DELIMITER <token>` directive starting at `i` (assumed at line start after optional horizontal whitespace).
/// Returns `Some((new_delim_chars, next_index_after_line))` if matched.
fn try_parse_delimiter_directive(chars: &[char], i: usize) -> Option<(Vec<char>, usize)> {
    let n = chars.len();
    const KW: [char; 9] = ['D', 'E', 'L', 'I', 'M', 'I', 'T', 'E', 'R'];
    if i + KW.len() >= n {
        return None;
    }
    for (k, &expected) in KW.iter().enumerate() {
        if chars[i + k].to_ascii_uppercase() != expected {
            return None;
        }
    }
    let after_kw = chars[i + KW.len()];
    if after_kw != ' ' && after_kw != '\t' {
        return None;
    }
    // Find end of line
    let mut eol = i + KW.len();
    while eol < n && chars[eol] != '\n' {
        eol += 1;
    }
    let rest: String = chars[i + KW.len()..eol].iter().collect();
    let tok = rest.split_whitespace().next()?;
    if tok.is_empty() {
        return None;
    }
    let next_i = if eol < n && chars[eol] == '\n' {
        eol + 1
    } else {
        eol
    };
    Some((tok.chars().collect(), next_i))
}

/// Split SQL text into individual statements with default MySQL rules.
#[allow(dead_code)]
pub fn split_statements_with_spans(sql: &str) -> Vec<StatementSpan> {
    split_statements_with_spans_for_engine(sql, &DbEngine::Mysql)
}

/// Split SQL text into individual statements while properly handling:
/// - UTF-8 multibyte characters (Japanese column/table names & string literals)
/// - Client-side `DELIMITER //`, `DELIMITER $$`, `DELIMITER ;` directives (stored procedures / triggers)
/// - Single-quoted strings ('...') with '' and \' / \\ escapes (including multiline & embedded ';')
/// - Double-quoted strings ("...") with "" and \" / \\ escapes
/// - Backtick identifiers (`...`) with `` escapes
/// - PostgreSQL dollar-quoted strings ($$...$$ and $tag$...$tag$)
/// - Engine-aware comments:
///   - MySQL: `#` line comments and `--` ONLY when followed by whitespace/EOF (`5--1` is subtraction)
///   - PostgreSQL / SQLite: `--` line comments (`#` is NOT a comment; e.g. PG bitwise XOR / JSON `#>` / `#>>`)
/// - Block comments (`/* ... */`)
pub fn split_statements_with_spans_for_engine(sql: &str, engine: &DbEngine) -> Vec<StatementSpan> {
    let chars: Vec<char> = sql.chars().collect();
    let n = chars.len();
    let mut out = Vec::new();
    let mut cur_start = 0usize;
    let mut i = 0usize;
    let mut delim: Vec<char> = vec![';'];
    let mut at_line_start = true;
    let mut line_start_idx = 0usize;

    while i < n {
        let c = chars[i];

        // Track horizontal whitespace at start of line for `DELIMITER` directive detection
        if at_line_start {
            if c == ' ' || c == '\t' || c == '\r' {
                i += 1;
                continue;
            }
            if c == '\n' {
                i += 1;
                line_start_idx = i;
                continue;
            }
            if let Some((new_delim, next_i)) = try_parse_delimiter_directive(&chars, i) {
                if line_start_idx > cur_start {
                    let chunk: String = chars[cur_start..line_start_idx].iter().collect();
                    let trimmed = chunk.trim();
                    if !is_comment_only_for_engine(trimmed, engine) {
                        out.push(StatementSpan {
                            statement: trimmed.to_string(),
                            start_char: cur_start,
                            end_char: line_start_idx,
                        });
                    }
                }
                delim = new_delim;
                i = next_i;
                cur_start = next_i;
                line_start_idx = next_i;
                at_line_start = true;
                continue;
            }
            at_line_start = false;
        }

        if c == '\n' {
            i += 1;
            at_line_start = true;
            line_start_idx = i;
            continue;
        }

        // Line comment: `-- ...` (engine-aware)
        if is_dash_comment_at(&chars, i, engine) {
            i += 2;
            while i < n && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }

        // MySQL-only `#` line comment
        if is_hash_comment_at(&chars, i, engine) {
            i += 1;
            while i < n && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }

        // Block comment: `/* ... */`
        if c == '/' && i + 1 < n && chars[i + 1] == '*' {
            i += 2;
            while i + 1 < n && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(n);
            continue;
        }

        // PostgreSQL dollar-quoted string: `$$...$$` or `$tag$...$tag$`
        if c == '$' && !(delim.len() >= 2 && delim[0] == '$' && i + delim.len() <= n && chars[i..i + delim.len()] == delim[..]) {
            let mut j = i + 1;
            while j < n && (chars[j].is_ascii_alphanumeric() || chars[j] == '_') {
                j += 1;
            }
            if j < n && chars[j] == '$' {
                let tag: Vec<char> = chars[i..=j].to_vec();
                let tag_len = tag.len();
                i = j + 1;
                while i + tag_len <= n {
                    if chars[i..i + tag_len] == tag[..] {
                        i += tag_len;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
        }

        // Quoted strings / identifiers: `'...'`, `"..."`, `` `...` ``
        if c == '\'' || c == '"' || c == '`' {
            let q = c;
            i += 1;
            while i < n {
                if chars[i] == '\\' && (q == '\'' || q == '"') && i + 1 < n {
                    i += 2;
                    continue;
                }
                if chars[i] == q {
                    if i + 1 < n && chars[i + 1] == q {
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            continue;
        }

        // Active statement delimiter (default `;` or custom `//`, `$$`, etc. from `DELIMITER`)
        let dlen = delim.len();
        if dlen > 0 && i + dlen <= n && chars[i..i + dlen] == delim[..] {
            let chunk: String = chars[cur_start..i].iter().collect();
            let trimmed = chunk.trim();
            if !is_comment_only_for_engine(trimmed, engine) {
                out.push(StatementSpan {
                    statement: trimmed.to_string(),
                    start_char: cur_start,
                    end_char: i + dlen,
                });
            }
            cur_start = i + dlen;
            i += dlen;
            continue;
        }

        i += 1;
    }

    if cur_start < n {
        let chunk: String = chars[cur_start..n].iter().collect();
        let trimmed = chunk.trim();
        if !is_comment_only_for_engine(trimmed, engine) {
            out.push(StatementSpan {
                statement: trimmed.to_string(),
                start_char: cur_start,
                end_char: n,
            });
        }
    }
    out
}

#[allow(dead_code)]
pub fn is_comment_only(sql: &str) -> bool {
    is_comment_only_for_engine(sql, &DbEngine::Mysql)
}

pub fn is_comment_only_for_engine(sql: &str, engine: &DbEngine) -> bool {
    let preview = strip_leading_comments_for_engine(sql, engine);
    preview.trim().is_empty()
}

pub fn strip_leading_comments(sql: &str) -> &str {
    strip_leading_comments_for_engine(sql, &DbEngine::Mysql)
}

pub fn strip_leading_comments_for_engine<'a>(sql: &'a str, engine: &DbEngine) -> &'a str {
    let mut s = sql.trim_start();
    loop {
        let is_dash = if s.starts_with("--") {
            match engine {
                DbEngine::Mysql => s[2..]
                    .chars()
                    .next()
                    .map(|ch| ch.is_whitespace() || ch.is_control())
                    .unwrap_or(true),
                DbEngine::Postgresql | DbEngine::Sqlite => true,
            }
        } else {
            false
        };
        let is_hash = matches!(engine, DbEngine::Mysql) && s.starts_with('#');
        if is_dash || is_hash {
            if let Some(nl) = s.find('\n') {
                s = s[nl + 1..].trim_start();
            } else {
                return "";
            }
        } else if s.starts_with("/*") {
            if let Some(end) = s.find("*/") {
                s = s[end + 2..].trim_start();
            } else {
                return s;
            }
        } else {
            return s;
        }
    }
}

pub fn sql_command_preview(sql: &str, max_chars: usize) -> String {
    let body = strip_leading_comments(sql);
    let target = if body.is_empty() { sql } else { body };
    let compact: String = target.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = compact.chars().collect();
    if chars.len() <= max_chars {
        compact
    } else {
        let mut s: String = chars[..max_chars].iter().collect();
        s.push_str("...");
        s
    }
}

/// Strip comments and quoted string/identifier contents (replacing them with spaces)
/// so keyword checks cannot be fooled by strings/comments or bypassed by embedded DML.
fn strip_comments_and_literals_for_scan(sql: &str, engine: &DbEngine) -> String {
    let chars: Vec<char> = sql.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(sql.len());
    let mut i = 0;
    while i < n {
        let c = chars[i];
        if is_dash_comment_at(&chars, i, engine) {
            out.push(' ');
            i += 2;
            while i < n && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if is_hash_comment_at(&chars, i, engine) {
            out.push(' ');
            i += 1;
            while i < n && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '/' && i + 1 < n && chars[i + 1] == '*' {
            out.push(' ');
            i += 2;
            while i + 1 < n && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(n);
            continue;
        }
        if c == '$' {
            let mut j = i + 1;
            while j < n && (chars[j].is_ascii_alphanumeric() || chars[j] == '_') {
                j += 1;
            }
            if j < n && chars[j] == '$' {
                let tag: Vec<char> = chars[i..=j].to_vec();
                let tag_len = tag.len();
                out.push(' ');
                i = j + 1;
                while i + tag_len <= n {
                    if chars[i..i + tag_len] == tag[..] {
                        i += tag_len;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
        }
        if c == '\'' || c == '"' || c == '`' {
            let q = c;
            out.push(' ');
            i += 1;
            while i < n {
                if chars[i] == '\\' && (q == '\'' || q == '"') && i + 1 < n {
                    i += 2;
                    continue;
                }
                if chars[i] == q {
                    if i + 1 < n && chars[i + 1] == q {
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

#[allow(dead_code)]
pub fn validate_read_only_sql(sql: &str) -> Result<(), String> {
    validate_read_only_sql_for_engine(sql, &DbEngine::Mysql)
}

pub fn validate_read_only_sql_for_engine(sql: &str, engine: &DbEngine) -> Result<(), String> {
    let body = strip_leading_comments_for_engine(sql, engine);
    let first_word = body
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .next()
        .unwrap_or("")
        .to_uppercase();
    let allowed = [
        "SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "PRAGMA", "VALUES", "SET", "USE",
    ];
    if !allowed.contains(&first_word.as_str()) {
        return Err(format!(
            "読み取り専用保護ロックが有効なため「{}」文の実行をブロックしました。",
            if first_word.is_empty() {
                "SQL"
            } else {
                &first_word
            }
        ));
    }

    let cleaned = strip_comments_and_literals_for_scan(body, engine).to_uppercase();
    let tokens: Vec<&str> = cleaned
        .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '@' && c != '=')
        .filter(|t| !t.is_empty())
        .collect();

    match first_word.as_str() {
        "SET" => {
            // Block any SET that changes transaction read/write mode, global/persist vars, autocommit, roles, or FK checks
            let joined = tokens.join(" ");
            let forbidden_set = [
                "READ WRITE",
                "READ_ONLY",
                "TRANSACTION",
                "TX_READ_ONLY",
                "CHARACTERISTICS",
                "GLOBAL",
                "PERSIST",
                "AUTOCOMMIT",
                "FOREIGN_KEY_CHECKS",
                "SQL_SAFE_UPDATES",
                "ROLE",
                "AUTHORIZATION",
            ];
            for kw in forbidden_set {
                if joined.contains(kw) {
                    return Err(format!(
                        "読み取り専用保護ロックが有効なため「SET ... {kw}」の実行をブロックしました。"
                    ));
                }
            }
        }
        "PRAGMA" => {
            if cleaned.contains('=') {
                return Err(
                    "読み取り専用保護ロックが有効なため値を変更する PRAGMA 文をブロックしました。"
                        .to_string(),
                );
            }
            if cleaned.contains('(') {
                let allowed_fn_pragmas = [
                    "TABLE_INFO",
                    "TABLE_XINFO",
                    "INDEX_LIST",
                    "INDEX_INFO",
                    "INDEX_XINFO",
                    "FOREIGN_KEY_LIST",
                    "FOREIGN_KEY_CHECK",
                    "INTEGRITY_CHECK",
                    "QUICK_CHECK",
                ];
                let pragma_target = tokens.get(1).copied().unwrap_or("");
                if !allowed_fn_pragmas.contains(&pragma_target) {
                    return Err(
                        "読み取り専用保護ロックが有効なため引数付きの PRAGMA 設定変更をブロックしました。"
                            .to_string(),
                    );
                }
            }
        }
        "WITH" => {
            let write_kws = [
                "INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE", "CREATE", "ALTER", "DROP",
                "TRUNCATE",
            ];
            for kw in write_kws {
                if tokens.iter().any(|&t| t == kw) {
                    return Err(format!(
                        "読み取り専用保護ロックが有効なため「{kw}」を含む WITH 文の実行をブロックしました。"
                    ));
                }
            }
        }
        "SELECT" => {
            let joined = tokens.join(" ");
            for kw in ["INTO OUTFILE", "INTO DUMPFILE", "FOR UPDATE", "LOCK IN SHARE MODE"] {
                if joined.contains(kw) {
                    return Err(format!(
                        "読み取り専用保護ロックが有効なため「{kw}」を含む SELECT 文をブロックしました。"
                    ));
                }
            }
        }
        "EXPLAIN" => {
            let write_kws = [
                "INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE", "CREATE", "ALTER", "DROP",
                "TRUNCATE",
            ];
            if tokens.iter().any(|&t| t == "ANALYZE") {
                for kw in write_kws {
                    if tokens.iter().any(|&t| t == kw) {
                        return Err(format!(
                            "読み取り専用保護ロックが有効なため「EXPLAIN ANALYZE {kw}」の実行をブロックしました。"
                        ));
                    }
                }
            }
        }
        _ => {}
    }

    Ok(())
}

pub fn resolve_error_location(
    full_text: &str,
    stmt_start_char: usize,
    stmt_end_char: usize,
    error_message: &str,
) -> Option<SqlErrorLocation> {
    let chars: Vec<char> = full_text.chars().collect();
    let total = chars.len();
    if total == 0 {
        return None;
    }
    let mut trimmed_start = stmt_start_char.min(total.saturating_sub(1));
    let safe_end = stmt_end_char.min(total).max(trimmed_start + 1).min(total);
    while trimmed_start < safe_end && chars[trimmed_start].is_whitespace() {
        trimmed_start += 1;
    }

    let line_re = Regex::new(r"(?i)(?:at\s+line|LINE)\s+(\d+)").ok();
    let rel_line: Option<usize> = line_re
        .as_ref()
        .and_then(|re| re.captures(error_message))
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<usize>().ok())
        .filter(|&n| n >= 1);

    let token_patterns = [
        r"(?i)near\s+'([^']+)'",
        r#"(?i)near\s+"([^"]+)""#,
        r"(?i)Unknown\s+column\s+'([^']+)'",
        r"(?i)Table\s+'([^']+)'",
        r"(?i)Unknown\s+table\s+'([^']+)'",
        r"(?i)for\s+column\s+'([^']+)'",
        r#"(?i)column\s+"([^"]+)""#,
        r#"(?i)relation\s+"([^"]+)""#,
        r"(?i)no\s+such\s+(?:table|column):\s*([A-Za-z0-9_\.]+)",
    ];
    let mut candidates: Vec<String> = Vec::new();
    for pat in token_patterns {
        if let Ok(re) = Regex::new(pat) {
            if let Some(cap) = re.captures(error_message).and_then(|c| c.get(1)) {
                let raw = cap.as_str().trim();
                if !raw.is_empty() {
                    candidates.push(raw.to_string());
                    if let Some(first_tok) = raw
                        .split(|c: char| c.is_whitespace() || c == ',' || c == ';' || c == '(' || c == ')')
                        .next()
                    {
                        if !first_tok.is_empty() && first_tok != raw {
                            candidates.push(first_tok.to_string());
                        }
                    }
                    if let Some(last_dot) = raw.split('.').last() {
                        if !last_dot.is_empty() && last_dot != raw {
                            candidates.push(last_dot.to_string());
                        }
                    }
                }
            }
        }
    }

    let line_bounds = |pos: usize| -> (usize, usize) {
        let p = pos.min(total);
        let mut ls = p;
        while ls > 0 && chars[ls - 1] != '\n' {
            ls -= 1;
        }
        let mut le = p;
        while le < total && chars[le] != '\n' {
            le += 1;
        }
        (ls, le)
    };

    let (mut line_start, mut line_end) = if let Some(target_rel) = rel_line {
        let mut pos = trimmed_start;
        let mut cur = 1usize;
        while cur < target_rel && pos < safe_end {
            if chars[pos] == '\n' {
                cur += 1;
            }
            pos += 1;
        }
        line_bounds(pos)
    } else {
        let mut pos = trimmed_start;
        let mut chosen = line_bounds(pos);
        while pos < safe_end {
            let (ls, le) = line_bounds(pos);
            let line_str: String = chars[ls..le].iter().collect();
            let lt = line_str.trim();
            if !lt.is_empty() && !lt.starts_with("--") && !lt.starts_with('#') && !lt.starts_with("/*") {
                chosen = (ls, le);
                break;
            }
            pos = (le + 1).min(safe_end);
        }
        chosen
    };

    let find_ci = |hay_start: usize, hay_end: usize, needle: &str| -> Option<(usize, usize)> {
        let hay: String = chars[hay_start..hay_end].iter().collect();
        let hay_low = hay.to_lowercase();
        let ned_low = needle.to_lowercase();
        let byte_idx = hay_low.find(&ned_low)?;
        let char_off = hay_low[..byte_idx].chars().count();
        let ned_len = needle.chars().count();
        Some((hay_start + char_off, hay_start + char_off + ned_len))
    };

    let mut token_span: Option<(usize, usize)> = None;
    for tok in &candidates {
        if let Some(span) = find_ci(line_start, line_end, tok) {
            token_span = Some(span);
            break;
        }
    }
    if token_span.is_none() {
        for tok in &candidates {
            if let Some(span) = find_ci(trimmed_start, safe_end, tok) {
                token_span = Some(span);
                let (ls, le) = line_bounds(span.0);
                line_start = ls;
                line_end = le;
                break;
            }
        }
    }

    let line_number = 1 + chars[..line_start].iter().filter(|&&c| c == '\n').count();
    Some(SqlErrorLocation {
        line_number,
        line_start,
        line_end,
        token_start: token_span.map(|s| s.0),
        token_end: token_span.map(|s| s.1),
        message: error_message.to_string(),
    })
}

pub fn mask_sensitive_sql_for_history(sql: &str) -> String {
    let mut masked = sql.to_string();
    let patterns = [
        r"(?i)(\bIDENTIFIED\s+(?:WITH\s+\S+\s+)?BY\s+)'(?:''|\\'|[^'])*'",
        r"(?i)(\bPASSWORD\s*(?:=\s*)?)'(?:''|\\'|[^'])*'",
        r"(?i)(\bPASSWORD\s+FOR\s+\S+\s*=\s*)'(?:''|\\'|[^'])*'",
    ];
    for pat in patterns {
        if let Ok(re) = Regex::new(pat) {
            masked = re.replace_all(&masked, "${1}'***'").to_string();
        }
    }
    masked
}


/// SQL がタブ接続の「セッション既定のトランザクションモード」を切り替える文かを判定する。
/// - `Some(true)`  : セッションを読み取り専用にする文
/// - `Some(false)` : セッションを読み書き可能に戻す文
/// - `None`        : それ以外
///
/// 保護ロック OFF のまま `SET SESSION TRANSACTION READ ONLY;` を流すと、そのタブの固定接続だけが
/// 読み取り専用のまま残り、画面上は書き込み可能に見えるのに UPDATE が
/// `1792 (25006): Cannot execute statement in a READ ONLY transaction` で失敗する。
/// その食い違いを防ぐために使う。
pub fn detect_session_read_only_change(sql: &str, engine: &DbEngine) -> Option<bool> {
    let body = strip_leading_comments_for_engine(sql, engine)
        .trim()
        .trim_end_matches(';')
        .trim();
    let upper = body.to_uppercase();
    let patterns: &[&str] = match engine {
        DbEngine::Mysql => &[
            // SET SESSION TRANSACTION READ ONLY / SET LOCAL TRANSACTION ISOLATION LEVEL ..., READ ONLY
            r"^SET\s+(?:SESSION|LOCAL)\s+TRANSACTION\b.*\bREAD\s+(ONLY|WRITE)\b",
            // SET [SESSION] transaction_read_only = 1 / @@session.tx_read_only := ON など
            r"^SET\s+(?:(?:SESSION|LOCAL)\s+|@@SESSION\.|@@LOCAL\.|@@)?`?(?:TRANSACTION_READ_ONLY|TX_READ_ONLY)`?\s*:?=\s*'?(1|ON|TRUE|0|OFF|FALSE)'?\s*$",
        ],
        DbEngine::Postgresql => &[
            r"^SET\s+SESSION\s+CHARACTERISTICS\s+AS\s+TRANSACTION\b.*\bREAD\s+(ONLY|WRITE)\b",
            r"^SET\s+(?:SESSION\s+)?DEFAULT_TRANSACTION_READ_ONLY\s*(?:=|TO)\s*'?(ON|TRUE|YES|1|OFF|FALSE|NO|0)'?\s*$",
        ],
        DbEngine::Sqlite => &[r"^PRAGMA\s+QUERY_ONLY\s*=\s*'?(ON|TRUE|YES|1|OFF|FALSE|NO|0)'?\s*$"],
    };
    for pat in patterns {
        let Ok(re) = Regex::new(&format!("(?s){pat}")) else {
            continue;
        };
        if let Some(cap) = re.captures(&upper) {
            let v = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            return Some(matches!(v, "ONLY" | "1" | "ON" | "TRUE" | "YES"));
        }
    }
    None
}

/// 使う DB を切り替える文（MySQL の `USE x`、PostgreSQL の `SET search_path TO x`）なら、切り替え先の名前を返す
pub fn detect_schema_change(sql: &str, engine: &DbEngine) -> Option<String> {
    let body = strip_leading_comments_for_engine(sql, engine).trim().trim_end_matches(';').trim();
    let pattern = match engine {
        DbEngine::Mysql => r"(?i)^USE\s+(`(?:[^`]|``)+`|[^\s`]+)$",
        DbEngine::Postgresql => {
            r#"(?i)^SET\s+(?:SESSION\s+)?search_path\s*(?:=|\s+TO\s)\s*("(?:[^"]|"")+"|'[^']+'|[^\s,'"]+)"#
        }
        DbEngine::Sqlite => return None,
    };
    let name = Regex::new(pattern).ok()?.captures(body)?.get(1)?.as_str().to_string();
    for q in ['`', '"', '\''] {
        if let Some(inner) = name.strip_prefix(q).and_then(|n| n.strip_suffix(q)) {
            return Some(inner.replace(&format!("{q}{q}"), &q.to_string()));
        }
    }
    // PostgreSQL の引用符なしの名前は小文字になる
    Some(if *engine == DbEngine::Postgresql { name.to_lowercase() } else { name })
}

/// DB から返ったエラーが「読み取り専用トランザクション内で書き込もうとした」ものかを判定する。
/// MySQL / MariaDB: ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION (1792, SQLSTATE 25006)
/// PostgreSQL     : read_only_sql_transaction (SQLSTATE 25006)
pub fn is_read_only_transaction_error(msg: &str) -> bool {
    let low = msg.to_lowercase();
    low.contains("25006")
        || low.contains("1792")
        || low.contains("in a read only transaction")
        || low.contains("in a read-only transaction")
}

/// タブ接続のセッションを読み書き可能 / 読み取り専用に明示的にそろえる SQL。
pub fn session_read_only_sql(engine: &DbEngine, read_only: bool) -> &'static str {
    match (engine, read_only) {
        (DbEngine::Mysql, true) => "SET SESSION TRANSACTION READ ONLY;",
        (DbEngine::Mysql, false) => "SET SESSION TRANSACTION READ WRITE;",
        (DbEngine::Postgresql, true) => "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;",
        (DbEngine::Postgresql, false) => "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE;",
        (DbEngine::Sqlite, true) => "PRAGMA query_only = ON;",
        (DbEngine::Sqlite, false) => "PRAGMA query_only = OFF;",
    }
}

/// 保護ロック OFF の状態で、タブ接続だけを読み取り専用にする SQL をブロックするときのメッセージ。
pub const SESSION_READ_ONLY_VIA_SQL_BLOCKED: &str = "このSQLはタブの接続だけを読み取り専用にするため実行しませんでした（画面の保護ロック表示と実際の接続状態が食い違い、後の UPDATE などが「READ ONLY transaction」エラーになるのを防ぐためです）。読み取り専用にしたい場合は、上部の保護ロック（鍵）ボタンを ON にしてください。";

#[cfg(test)]
mod tests {

    #[test]
    fn detects_session_read_only_changes_mysql() {
        let e = DbEngine::Mysql;
        for sql in [
            "SET SESSION TRANSACTION READ ONLY;",
            "set session transaction read only",
            "-- comment\nSET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY;",
            "SET LOCAL TRANSACTION READ ONLY",
            "SET SESSION transaction_read_only = 1;",
            "SET transaction_read_only=ON",
            "SET @@session.transaction_read_only = 1",
            "SET @@tx_read_only := 'ON'",
        ] {
            assert_eq!(detect_session_read_only_change(sql, &e), Some(true), "{sql}");
        }
        for sql in [
            "SET SESSION TRANSACTION READ WRITE;",
            "SET SESSION transaction_read_only = 0",
            "SET @@session.transaction_read_only = OFF",
        ] {
            assert_eq!(detect_session_read_only_change(sql, &e), Some(false), "{sql}");
        }
        for sql in [
            "SET NAMES utf8mb4",
            "SET @x = 1",
            // 次の1トランザクションだけに効く文はセッション状態を残さない
            "SET TRANSACTION READ ONLY",
            "START TRANSACTION READ ONLY",
            "UPDATE t SET transaction_read_only = 1",
            "SELECT 'SET SESSION TRANSACTION READ ONLY'",
        ] {
            assert_eq!(detect_session_read_only_change(sql, &e), None, "{sql}");
        }
    }

    #[test]
    fn detects_session_read_only_changes_postgres() {
        let e = DbEngine::Postgresql;
        assert_eq!(
            detect_session_read_only_change("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;", &e),
            Some(true)
        );
        assert_eq!(
            detect_session_read_only_change("set default_transaction_read_only = on", &e),
            Some(true)
        );
        assert_eq!(
            detect_session_read_only_change("SET SESSION default_transaction_read_only TO 'off'", &e),
            Some(false)
        );
        assert_eq!(
            detect_session_read_only_change("SET search_path TO public", &e),
            None
        );
    }

    #[test]
    fn detects_schema_changes() {
        let my = |s: &str| detect_schema_change(s, &DbEngine::Mysql);
        let pg = |s: &str| detect_schema_change(s, &DbEngine::Postgresql);
        assert_eq!(my("-- memo\nuse shop;").as_deref(), Some("shop"));
        assert_eq!(my("USE `my ``db`").as_deref(), Some("my `db"));
        assert_eq!(my("SELECT 1"), None);
        assert_eq!(pg("SET search_path TO Sales, public;").as_deref(), Some("sales"));
        assert_eq!(pg("set search_path = \"Sales\"").as_deref(), Some("Sales"));
        assert_eq!(pg("SET LOCAL search_path TO x"), None);
    }

    #[test]
    fn classifies_read_only_transaction_errors() {
        assert!(is_read_only_transaction_error(
            "error returned from database: 1792 (25006): Cannot execute statement in a READ ONLY transaction."
        ));
        assert!(is_read_only_transaction_error(
            "error returned from database: cannot execute UPDATE in a read-only transaction"
        ));
        assert!(!is_read_only_transaction_error(
            "error returned from database: 1146 (42S02): Table 'x.y' doesn't exist"
        ));
    }

    use super::*;

    #[test]
    fn splits_japanese_and_multiline_semicolons() {
        let sql = r#"
-- コメント内の ' や ; や @x
# ハッシュコメント内の ' や ;
START TRANSACTION;
SET @x = 1;
SELECT
    `顧客名称` AS `表示;名`,
    '1行目;
2行目\'テスト;''3行目' AS `本文`
FROM `顧客マスタ`
WHERE `備考` = 'a;b;c';
COMMIT;
"#;
        let spans = split_statements_with_spans_for_engine(sql, &DbEngine::Mysql);
        assert_eq!(spans.len(), 4);
        assert!(spans[0].statement.ends_with("START TRANSACTION"));
        assert_eq!(spans[1].statement, "SET @x = 1");
        assert!(spans[2].statement.contains("`顧客名称`"));
        assert!(spans[2].statement.contains("WHERE `備考` = 'a;b;c'"));
        assert_eq!(spans[3].statement, "COMMIT");
    }

    #[test]
    fn supports_delimiter_stored_procedures_and_triggers() {
        let sql = r#"
DROP PROCEDURE IF EXISTS p_demo;
DELIMITER //
CREATE PROCEDURE p_demo()
BEGIN
    DECLARE v INT DEFAULT 1;
    SELECT v + 1;
END //
CREATE TRIGGER trg_demo BEFORE INSERT ON t FOR EACH ROW
BEGIN
    SET NEW.x = 1;
END//
DELIMITER ;
SELECT 1;
"#;
        let spans = split_statements_with_spans_for_engine(sql, &DbEngine::Mysql);
        assert_eq!(spans.len(), 4);
        assert_eq!(spans[0].statement, "DROP PROCEDURE IF EXISTS p_demo");
        assert!(spans[1].statement.starts_with("CREATE PROCEDURE p_demo()"));
        assert!(spans[1].statement.contains("SELECT v + 1;"));
        assert!(spans[2].statement.starts_with("CREATE TRIGGER trg_demo"));
        assert!(spans[2].statement.contains("SET NEW.x = 1;"));
        assert_eq!(spans[3].statement, "SELECT 1");
    }

    #[test]
    fn supports_dollar_delimiter_in_mysql() {
        let sql = "DELIMITER $$\nCREATE PROCEDURE p2()\nBEGIN\n  SELECT 1;\nEND$$\nDELIMITER ;\nSELECT 2;";
        let spans = split_statements_with_spans_for_engine(sql, &DbEngine::Mysql);
        assert_eq!(spans.len(), 2);
        assert!(spans[0].statement.contains("SELECT 1;"));
        assert_eq!(spans[1].statement, "SELECT 2");
    }

    #[test]
    fn respects_engine_specific_comments() {
        // PostgreSQL: `#` is bitwise XOR / JSON operator, NOT a comment!
        let pg_sql = "SELECT 5 # 3; SELECT data #>> '{a,b}' FROM logs;";
        let pg_spans = split_statements_with_spans_for_engine(pg_sql, &DbEngine::Postgresql);
        assert_eq!(pg_spans.len(), 2);
        assert_eq!(pg_spans[0].statement, "SELECT 5 # 3");
        assert_eq!(pg_spans[1].statement, "SELECT data #>> '{a,b}' FROM logs");

        // MySQL: `5--1` has no space after `--`, so it is subtraction, NOT a comment!
        let my_sql = "SELECT 5--1; SELECT 2 -- real comment;\n + 3;";
        let my_spans = split_statements_with_spans_for_engine(my_sql, &DbEngine::Mysql);
        assert_eq!(my_spans.len(), 2);
        assert_eq!(my_spans[0].statement, "SELECT 5--1");
        assert!(my_spans[1].statement.contains("+ 3"));
    }

    #[test]
    fn enforces_read_only_without_bypasses() {
        // Legitimate read-only queries pass
        assert!(validate_read_only_sql_for_engine("SELECT * FROM users;", &DbEngine::Mysql).is_ok());
        assert!(validate_read_only_sql_for_engine("SELECT 'DELETE FROM t' AS txt;", &DbEngine::Mysql).is_ok());
        assert!(validate_read_only_sql_for_engine("WITH cte AS (SELECT 1) SELECT * FROM cte;", &DbEngine::Postgresql).is_ok());
        assert!(validate_read_only_sql_for_engine("PRAGMA table_info('users');", &DbEngine::Sqlite).is_ok());
        assert!(validate_read_only_sql_for_engine("SET NAMES utf8mb4;", &DbEngine::Mysql).is_ok());
        assert!(validate_read_only_sql_for_engine("EXPLAIN SELECT * FROM users;", &DbEngine::Postgresql).is_ok());

        // Bypass attempts are blocked
        assert!(validate_read_only_sql_for_engine("SET SESSION TRANSACTION READ WRITE;", &DbEngine::Mysql).is_err());
        assert!(validate_read_only_sql_for_engine("SET tx_read_only = 0;", &DbEngine::Mysql).is_err());
        assert!(validate_read_only_sql_for_engine("SET ROLE admin;", &DbEngine::Postgresql).is_err());
        assert!(validate_read_only_sql_for_engine("SET SESSION AUTHORIZATION postgres;", &DbEngine::Postgresql).is_err());
        assert!(validate_read_only_sql_for_engine("SET TRANSACTION READ WRITE;", &DbEngine::Postgresql).is_err());
        assert!(validate_read_only_sql_for_engine("SET GLOBAL read_only = 0;", &DbEngine::Mysql).is_err());
        assert!(validate_read_only_sql_for_engine("PRAGMA query_only = OFF;", &DbEngine::Sqlite).is_err());
        assert!(validate_read_only_sql_for_engine("PRAGMA query_only(0);", &DbEngine::Sqlite).is_err());
        assert!(validate_read_only_sql_for_engine("PRAGMA query_only(OFF);", &DbEngine::Sqlite).is_err());
        assert!(validate_read_only_sql_for_engine("SET @@read_only = 0;", &DbEngine::Mysql).is_err());
        assert!(validate_read_only_sql_for_engine("WITH cte AS (SELECT $$DELETE FROM x$$) SELECT * FROM cte;", &DbEngine::Postgresql).is_ok());
        assert!(validate_read_only_sql_for_engine("WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d;", &DbEngine::Postgresql).is_err());
        assert!(validate_read_only_sql_for_engine("SELECT * FROM users FOR UPDATE;", &DbEngine::Mysql).is_err());
        assert!(validate_read_only_sql_for_engine("SELECT * FROM users INTO OUTFILE '/tmp/x';", &DbEngine::Mysql).is_err());
        assert!(validate_read_only_sql_for_engine("EXPLAIN ANALYZE DELETE FROM users;", &DbEngine::Postgresql).is_err());
    }

    #[test]
    fn masks_passwords_in_history() {
        let s1 = mask_sensitive_sql_for_history("CREATE USER 'app'@'%' IDENTIFIED BY 's3cr3t!';");
        assert_eq!(s1, "CREATE USER 'app'@'%' IDENTIFIED BY '***';");
        let s2 = mask_sensitive_sql_for_history("ALTER ROLE app WITH PASSWORD 'my_pass';");
        assert_eq!(s2, "ALTER ROLE app WITH PASSWORD '***';");
    }
}
