//! ストアドプロシージャ・関数・シーケンスの一覧と定義（DDL）。
//! サイドバーのスキーマを開いたときに必要な分だけ読む（接続時のスキーマ取得は重くしない）。
//!
//! - MySQL / MariaDB: information_schema.ROUTINES と SHOW CREATE PROCEDURE / FUNCTION、
//!   シーケンスは MariaDB 10.3+ のみ（information_schema.TABLES の TABLE_TYPE = 'SEQUENCE'）
//! - PostgreSQL: pg_proc（拡張機能が入れた関数は除く）と pg_get_functiondef、pg_sequences
//! - SQLite: どれも無いので空

use crate::db::{ActiveSession, AppState, DriverHandle};
use crate::models::RoutineMeta;
use crate::processes::{mysql_col, non_empty, pg_col, with_timeout};
use sqlx::{MySqlPool, PgPool};
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

enum Pool {
    Mysql(MySqlPool),
    Postgres(PgPool),
    None,
}

/// セッションのロックは短く持ち、プールの複製と現在のスキーマだけ取り出す
async fn pool_of(state: &AppState, profile_id: &str) -> Result<(Pool, String), String> {
    let arc: Arc<AsyncMutex<ActiveSession>> = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let sess = arc.lock().await;
    let pool = match &sess.driver {
        DriverHandle::Mysql(p) => Pool::Mysql(p.clone()),
        DriverHandle::Postgres(p) => Pool::Postgres(p.clone()),
        DriverHandle::Sqlite(_) => Pool::None,
    };
    Ok((pool, sess.active_schema.clone()))
}

fn pick_schema(schema: &str, active: &str, fallback: &str) -> String {
    let s = schema.trim();
    if !s.is_empty() {
        return s.to_string();
    }
    if !active.trim().is_empty() {
        return active.trim().to_string();
    }
    fallback.to_string()
}

const MYSQL_ROUTINES_SQL: &str = "SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS kind, \
       DTD_IDENTIFIER AS returns, ROUTINE_COMMENT AS comment \
     FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? \
     ORDER BY ROUTINE_TYPE, ROUTINE_NAME";

// MySQL には SEQUENCE が無いので常に 0 件（MariaDB 10.3+ のみ行が返る）
const MYSQL_SEQUENCES_SQL: &str = "SELECT TABLE_NAME AS name, TABLE_COMMENT AS comment \
     FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'SEQUENCE' \
     ORDER BY TABLE_NAME";

const PG_ROUTINES_SQL: &str = r#"
SELECT p.proname::text AS name,
       CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END AS kind,
       pg_get_function_identity_arguments(p.oid) AS args,
       CASE WHEN p.prokind = 'p' THEN NULL ELSE pg_get_function_result(p.oid) END AS returns,
       obj_description(p.oid, 'pg_proc') AS comment
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = $1
  AND p.prokind IN ('f', 'p')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
ORDER BY CASE p.prokind WHEN 'p' THEN 0 ELSE 1 END, p.proname, args
"#;

const PG_SEQUENCES_SQL: &str = r#"
SELECT c.relname::text AS name, obj_description(c.oid, 'pg_class') AS comment
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relkind = 'S'
ORDER BY c.relname
"#;

pub async fn list_routines(
    state: &AppState,
    profile_id: &str,
    schema: &str,
) -> Result<Vec<RoutineMeta>, String> {
    let (pool, active) = pool_of(state, profile_id).await?;
    match pool {
        Pool::None => Ok(Vec::new()),
        Pool::Mysql(pool) => {
            let mut sc = pick_schema(schema, &active, "");
            if sc.is_empty() {
                // スキーマ未指定の接続は、接続先の既定 DB を使う
                sc = sqlx::query_scalar::<_, Option<String>>("SELECT DATABASE()")
                    .fetch_one(&pool)
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                if sc.is_empty() {
                    return Ok(Vec::new());
                }
            }
            with_timeout(async {
                let rows = sqlx::query(MYSQL_ROUTINES_SQL)
                    .bind(&sc)
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| format!("ストアド・関数の一覧を取得できませんでした: {e}"))?;
                let mut out: Vec<RoutineMeta> = rows
                    .iter()
                    .filter_map(|r| {
                        let name = mysql_col(r, "name")?;
                        let kind = mysql_col(r, "kind")
                            .unwrap_or_else(|| "FUNCTION".into())
                            .to_uppercase();
                        Some(RoutineMeta {
                            schema: sc.clone(),
                            name,
                            returns: if kind == "FUNCTION" {
                                non_empty(mysql_col(r, "returns"))
                            } else {
                                None
                            },
                            kind,
                            arguments: None,
                            comment: non_empty(mysql_col(r, "comment")),
                        })
                    })
                    .collect();
                // シーケンスは MariaDB のみ。失敗しても関数一覧は返す
                if let Ok(rows) = sqlx::query(MYSQL_SEQUENCES_SQL)
                    .bind(&sc)
                    .fetch_all(&pool)
                    .await
                {
                    out.extend(rows.iter().filter_map(|r| {
                        Some(RoutineMeta {
                            schema: sc.clone(),
                            name: mysql_col(r, "name")?,
                            kind: "SEQUENCE".into(),
                            arguments: None,
                            returns: None,
                            comment: non_empty(mysql_col(r, "comment")),
                        })
                    }));
                }
                Ok(out)
            })
            .await
        }
        Pool::Postgres(pool) => {
            let sc = pick_schema(schema, &active, "public");
            with_timeout(async {
                let rows = sqlx::query(PG_ROUTINES_SQL)
                    .bind(&sc)
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| format!("ストアド・関数の一覧を取得できませんでした: {e}"))?;
                let mut out: Vec<RoutineMeta> = rows
                    .iter()
                    .filter_map(|r| {
                        Some(RoutineMeta {
                            schema: sc.clone(),
                            name: pg_col(r, "name")?,
                            kind: pg_col(r, "kind").unwrap_or_else(|| "FUNCTION".into()),
                            arguments: Some(pg_col(r, "args").unwrap_or_default()),
                            returns: non_empty(pg_col(r, "returns")),
                            comment: non_empty(pg_col(r, "comment")),
                        })
                    })
                    .collect();
                let rows = sqlx::query(PG_SEQUENCES_SQL)
                    .bind(&sc)
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| format!("シーケンスの一覧を取得できませんでした: {e}"))?;
                out.extend(rows.iter().filter_map(|r| {
                    Some(RoutineMeta {
                        schema: sc.clone(),
                        name: pg_col(r, "name")?,
                        kind: "SEQUENCE".into(),
                        arguments: None,
                        returns: None,
                        comment: non_empty(pg_col(r, "comment")),
                    })
                }));
                Ok(out)
            })
            .await
        }
    }
}

fn mysql_ident(s: &str) -> String {
    format!("`{}`", s.replace('`', "``"))
}

fn pg_ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// SHOW CREATE ... の結果から DDL の列を取り出す（列名は Create Procedure / Create Function / Create Sequence）
fn mysql_show_create_sql(kind: &str, schema: &str, name: &str) -> Option<(String, &'static str)> {
    let target = format!("{}.{}", mysql_ident(schema), mysql_ident(name));
    match kind {
        "PROCEDURE" => Some((
            format!("SHOW CREATE PROCEDURE {target}"),
            "Create Procedure",
        )),
        "FUNCTION" => Some((format!("SHOW CREATE FUNCTION {target}"), "Create Function")),
        "SEQUENCE" => Some((format!("SHOW CREATE SEQUENCE {target}"), "Create Table")),
        _ => None,
    }
}

/// PostgreSQL のシーケンス定義を組み立てる（pg_get_functiondef に当たる関数が無いため）
pub(crate) fn build_pg_sequence_ddl(
    schema: &str,
    name: &str,
    data_type: &str,
    start: &str,
    min: &str,
    max: &str,
    increment: &str,
    cache: &str,
    cycle: bool,
    last_value: Option<&str>,
) -> String {
    let mut s = format!("CREATE SEQUENCE {}.{}\n", pg_ident(schema), pg_ident(name));
    if !data_type.is_empty() {
        s.push_str(&format!("    AS {data_type}\n"));
    }
    s.push_str(&format!("    INCREMENT BY {increment}\n"));
    s.push_str(&format!("    MINVALUE {min}\n"));
    s.push_str(&format!("    MAXVALUE {max}\n"));
    s.push_str(&format!("    START WITH {start}\n"));
    s.push_str(&format!("    CACHE {cache}\n"));
    s.push_str(if cycle { "    CYCLE;" } else { "    NO CYCLE;" });
    if let Some(v) = last_value {
        s.push_str(&format!("\n\n-- 現在値 (last_value): {v}"));
    }
    s
}

pub async fn fetch_routine_ddl(
    state: &AppState,
    profile_id: &str,
    schema: &str,
    name: &str,
    kind: &str,
    arguments: Option<String>,
) -> Result<String, String> {
    let (pool, active) = pool_of(state, profile_id).await?;
    let kind = kind.trim().to_uppercase();
    match pool {
        Pool::None => Err("SQLite にはストアド・関数・シーケンスはありません。".into()),
        Pool::Mysql(pool) => {
            let sc = pick_schema(schema, &active, "");
            let (sql, col) = mysql_show_create_sql(&kind, &sc, name).ok_or("種類が不明です。")?;
            with_timeout(async {
                let row = sqlx::query(&sql)
                    .fetch_one(&pool)
                    .await
                    .map_err(|e| format!("定義を取得できませんでした: {e}"))?;
                match mysql_col(&row, col) {
                    Some(ddl) if !ddl.trim().is_empty() => Ok(ddl),
                    // 定義者以外は本文が NULL になる（SHOW_ROUTINE 権限などが必要）
                    _ => Ok(format!(
                        "-- {sc}.{name} の本文を表示する権限がありません（定義したユーザーか、SHOW_ROUTINE / SELECT ON mysql.proc 権限が必要です）"
                    )),
                }
            })
            .await
        }
        Pool::Postgres(pool) => {
            let sc = pick_schema(schema, &active, "public");
            with_timeout(async {
                if kind == "SEQUENCE" {
                    let row = sqlx::query(
                        "SELECT format_type(s.seqtypid, NULL) AS data_type, s.seqstart::text AS start_value, \
                           s.seqmin::text AS min_value, s.seqmax::text AS max_value, s.seqincrement::text AS increment_by, \
                           s.seqcache::text AS cache_size, s.seqcycle AS cycle \
                         FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid \
                         JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND c.relname = $2",
                    )
                    .bind(&sc)
                    .bind(name)
                    .fetch_one(&pool)
                    .await
                    .map_err(|e| format!("定義を取得できませんでした: {e}"))?;
                    let get = |c: &str| pg_col(&row, c).unwrap_or_default();
                    let cycle = matches!(get("cycle").as_str(), "true" | "t");
                    // 現在値は権限が無いと読めないので、失敗しても定義は返す
                    let last = sqlx::query(&format!(
                        "SELECT last_value::text AS v FROM {}.{}",
                        pg_ident(&sc),
                        pg_ident(name)
                    ))
                    .fetch_one(&pool)
                    .await
                    .ok()
                    .and_then(|r| pg_col(&r, "v"));
                    return Ok(build_pg_sequence_ddl(
                        &sc,
                        name,
                        &get("data_type"),
                        &get("start_value"),
                        &get("min_value"),
                        &get("max_value"),
                        &get("increment_by"),
                        &get("cache_size"),
                        cycle,
                        last.as_deref(),
                    ));
                }
                let args = arguments.unwrap_or_default();
                let row = sqlx::query(
                    "SELECT pg_get_functiondef(p.oid) AS ddl FROM pg_proc p \
                     JOIN pg_namespace n ON n.oid = p.pronamespace \
                     WHERE n.nspname = $1 AND p.proname = $2 \
                       AND pg_get_function_identity_arguments(p.oid) = $3 \
                     LIMIT 1",
                )
                .bind(&sc)
                .bind(name)
                .bind(&args)
                .fetch_one(&pool)
                .await
                .map_err(|e| format!("定義を取得できませんでした: {e}"))?;
                pg_col(&row, "ddl").ok_or_else(|| "定義を取得できませんでした。".to_string())
            })
            .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_show_create_targets() {
        let (sql, col) = mysql_show_create_sql("PROCEDURE", "shop", "p`x").unwrap();
        assert_eq!(sql, "SHOW CREATE PROCEDURE `shop`.`p``x`");
        assert_eq!(col, "Create Procedure");
        assert_eq!(
            mysql_show_create_sql("FUNCTION", "a", "b").unwrap().1,
            "Create Function"
        );
        assert!(mysql_show_create_sql("TABLE", "a", "b").is_none());
    }

    #[test]
    fn pg_sequence_ddl() {
        let ddl = build_pg_sequence_ddl(
            "public",
            "order_id_seq",
            "bigint",
            "1",
            "1",
            "9223372036854775807",
            "1",
            "1",
            false,
            Some("42"),
        );
        assert!(ddl.starts_with("CREATE SEQUENCE \"public\".\"order_id_seq\"\n    AS bigint\n"));
        assert!(ddl.contains("NO CYCLE;"));
        assert!(ddl.ends_with("-- 現在値 (last_value): 42"));
    }
}

/// 実DBでの確認（KIRISQL_TEST_MYSQL_URL / KIRISQL_TEST_PG_URL があるときだけ動く）
#[cfg(test)]
mod real_db_tests {
    use super::*;
    use crate::db::{test_session_for_url, AppState};

    #[tokio::test]
    async fn mysql_routines_and_sequences() {
        let Ok(url) = std::env::var("KIRISQL_TEST_MYSQL_URL") else {
            return;
        };
        let pool = sqlx::MySqlPool::connect(&url).await.unwrap();
        for sql in [
            "DROP PROCEDURE IF EXISTS kiri_rt_proc",
            "DROP FUNCTION IF EXISTS kiri_rt_fn",
            "CREATE PROCEDURE kiri_rt_proc(IN p INT) COMMENT 'テスト用' BEGIN SELECT p; END",
            "CREATE FUNCTION kiri_rt_fn(x INT) RETURNS INT DETERMINISTIC RETURN x * 2",
        ] {
            sqlx::query(sql).execute(&pool).await.unwrap();
        }
        // MariaDB だけ SEQUENCE がある
        let has_seq = sqlx::query("DROP SEQUENCE IF EXISTS kiri_rt_seq")
            .execute(&pool)
            .await
            .is_ok()
            && sqlx::query("CREATE SEQUENCE kiri_rt_seq START WITH 100")
                .execute(&pool)
                .await
                .is_ok();

        let state = AppState::new();
        test_session_for_url(&state, "p", &url, false).await;
        let list = list_routines(&state, "p", "").await.expect("list");
        let p = list
            .iter()
            .find(|r| r.name == "kiri_rt_proc")
            .unwrap_or_else(|| panic!("proc: {list:?}"));
        assert_eq!(p.kind, "PROCEDURE");
        assert_eq!(p.comment.as_deref(), Some("テスト用"));
        let f = list.iter().find(|r| r.name == "kiri_rt_fn").expect("fn");
        assert_eq!(f.kind, "FUNCTION");
        assert!(
            f.returns.as_deref().unwrap_or("").starts_with("int"),
            "{f:?}"
        );

        let ddl = fetch_routine_ddl(&state, "p", &p.schema, &p.name, &p.kind, None)
            .await
            .expect("ddl");
        assert!(ddl.contains("PROCEDURE `kiri_rt_proc`"), "{ddl}");
        let ddl = fetch_routine_ddl(&state, "p", &f.schema, &f.name, &f.kind, None)
            .await
            .expect("ddl");
        assert!(ddl.contains("FUNCTION `kiri_rt_fn`"), "{ddl}");
        if has_seq {
            let s = list.iter().find(|r| r.name == "kiri_rt_seq").expect("seq");
            assert_eq!(s.kind, "SEQUENCE");
            let ddl = fetch_routine_ddl(&state, "p", &s.schema, &s.name, &s.kind, None)
                .await
                .expect("ddl");
            assert!(ddl.to_lowercase().contains("create sequence"), "{ddl}");
        }
    }

    #[tokio::test]
    async fn pg_routines_and_sequences() {
        let Ok(url) = std::env::var("KIRISQL_TEST_PG_URL") else {
            return;
        };
        let pool = sqlx::PgPool::connect(&url).await.unwrap();
        for sql in [
            "DROP PROCEDURE IF EXISTS kiri_rt_proc(int)",
            "DROP FUNCTION IF EXISTS kiri_rt_fn(int)",
            "DROP FUNCTION IF EXISTS kiri_rt_fn(text)",
            "DROP SEQUENCE IF EXISTS kiri_rt_seq",
            "CREATE PROCEDURE kiri_rt_proc(p int) LANGUAGE sql AS $$ SELECT p $$",
            "CREATE FUNCTION kiri_rt_fn(x int) RETURNS int LANGUAGE sql AS $$ SELECT x * 2 $$",
            "CREATE FUNCTION kiri_rt_fn(x text) RETURNS text LANGUAGE sql AS $$ SELECT x || x $$",
            "COMMENT ON FUNCTION kiri_rt_fn(text) IS '文字列版'",
            "CREATE SEQUENCE kiri_rt_seq START WITH 100 INCREMENT BY 5",
            "SELECT nextval('kiri_rt_seq')",
        ] {
            sqlx::query(sql).execute(&pool).await.unwrap();
        }
        let state = AppState::new();
        test_session_for_url(&state, "p", &url, false).await;
        let list = list_routines(&state, "p", "public").await.expect("list");
        let p = list
            .iter()
            .find(|r| r.name == "kiri_rt_proc")
            .expect("proc");
        assert_eq!(p.kind, "PROCEDURE");
        assert_eq!(p.arguments.as_deref(), Some("IN p integer"));
        // 同名のオーバーロードは別々に出て、引数で見分けて定義を取れる
        let fns: Vec<_> = list.iter().filter(|r| r.name == "kiri_rt_fn").collect();
        assert_eq!(fns.len(), 2);
        let text_fn = fns
            .iter()
            .find(|r| r.arguments.as_deref() == Some("x text"))
            .expect("text fn");
        assert_eq!(text_fn.returns.as_deref(), Some("text"));
        assert_eq!(text_fn.comment.as_deref(), Some("文字列版"));
        let ddl = fetch_routine_ddl(
            &state,
            "p",
            "public",
            "kiri_rt_fn",
            "FUNCTION",
            text_fn.arguments.clone(),
        )
        .await
        .expect("ddl");
        assert!(
            ddl.contains("kiri_rt_fn(x text)") && ddl.contains("x || x"),
            "{ddl}"
        );

        let s = list.iter().find(|r| r.name == "kiri_rt_seq").expect("seq");
        let ddl = fetch_routine_ddl(&state, "p", "public", &s.name, "SEQUENCE", None)
            .await
            .expect("ddl");
        assert!(
            ddl.contains("INCREMENT BY 5") && ddl.contains("START WITH 100"),
            "{ddl}"
        );
        assert!(ddl.contains("現在値 (last_value): 100"), "{ddl}");
    }
}
