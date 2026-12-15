//! テーブル設計画面用に、既存テーブルの列定義を「そのまま ALTER に使える形」で読む。
//!
//! スキーマ一覧（接続時に読む TableMeta）には AUTO_INCREMENT・照合順序・ON UPDATE などが無く、
//! それで MODIFY COLUMN を組み立てると属性が消えてしまう。ここではそれらも取り出す。
//! DDL の組み立て自体は画面側（src/tableDesign.ts）で行う。

use crate::db::{ActiveSession, AppState, DriverHandle};
use crate::processes::{mysql_col, non_empty, pg_col, with_timeout};
use serde::{Deserialize, Serialize};
use sqlx::{MySqlPool, PgPool};
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesignColumn {
    pub name: String,
    /// 型（MySQL は COLUMN_TYPE そのまま、PostgreSQL は format_type）
    pub data_type: String,
    pub nullable: bool,
    /// 既定値の SQL 式（文字列は引用符付き）。無ければ None
    pub default_expr: Option<String>,
    /// MySQL の AUTO_INCREMENT
    pub auto_increment: bool,
    /// PostgreSQL の IDENTITY ("ALWAYS" / "BY DEFAULT")
    pub identity: Option<String>,
    /// MySQL の EXTRA のうち AUTO_INCREMENT 以外（"on update current_timestamp()" など。MODIFY でそのまま残す）
    pub extra: Option<String>,
    /// MySQL の列の照合順序（MODIFY で変わらないよう残す）
    pub collation: Option<String>,
    pub comment: Option<String>,
    pub is_primary_key: bool,
    /// 生成列（式で計算される列）。画面では編集させない
    pub generated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TableDesign {
    pub schema: String,
    pub name: String,
    pub comment: Option<String>,
    pub columns: Vec<DesignColumn>,
    /// 主キー制約名（PostgreSQL で主キーを付け替えるときに使う）
    pub primary_key_name: Option<String>,
}

enum Pool {
    Mysql(MySqlPool),
    Postgres(PgPool),
    Sqlite,
}

async fn pool_of(
    state: &AppState,
    profile_id: &str,
) -> Result<(Pool, Arc<AsyncMutex<ActiveSession>>, String), String> {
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
        DriverHandle::Sqlite(_) => Pool::Sqlite,
    };
    let active = sess.active_schema.clone();
    drop(sess);
    Ok((pool, arc, active))
}

/// 数値型か（MySQL 8 の COLUMN_DEFAULT は引用符なしで返るので、文字列型だけ引用符を付ける）
fn mysql_is_numeric_type(column_type: &str) -> bool {
    let t = column_type.trim().to_ascii_lowercase();
    let base = t.split(['(', ' ']).next().unwrap_or("");
    matches!(
        base,
        "tinyint"
            | "smallint"
            | "mediumint"
            | "int"
            | "integer"
            | "bigint"
            | "decimal"
            | "numeric"
            | "float"
            | "double"
            | "real"
            | "bit"
            | "year"
            | "bool"
            | "boolean"
    )
}

/// COLUMN_DEFAULT を SQL 式にする。
/// MariaDB 10.2.7+ は文字列を '...' 付き・式はそのまま・NULL 既定は "NULL" で返す。
/// MySQL は値をそのまま返し、式は EXTRA に DEFAULT_GENERATED が付く。
pub(crate) fn mysql_default_expr(
    raw: Option<&str>,
    column_type: &str,
    extra: &str,
    is_mariadb: bool,
) -> Option<String> {
    let raw = raw?;
    if is_mariadb {
        return if raw.eq_ignore_ascii_case("NULL") {
            None
        } else {
            Some(raw.to_string())
        };
    }
    let ex = extra.to_ascii_lowercase();
    if ex.contains("default_generated") {
        let t = raw.trim();
        // CURRENT_TIMESTAMP などの関数はそのまま、それ以外の式は括弧で囲む
        return Some(
            if t.to_ascii_uppercase().starts_with("CURRENT_TIMESTAMP") || t.starts_with('(') {
                t.to_string()
            } else {
                format!("({t})")
            },
        );
    }
    if mysql_is_numeric_type(column_type) {
        return Some(raw.to_string());
    }
    Some(format!(
        "'{}'",
        raw.replace('\\', "\\\\").replace('\'', "''")
    ))
}

/// EXTRA から AUTO_INCREMENT と DEFAULT_GENERATED を除いた残り（ON UPDATE など）
pub(crate) fn mysql_extra_rest(extra: &str) -> Option<String> {
    let rest = extra
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace("auto_increment", "")
        .replace("AUTO_INCREMENT", "")
        .replace("DEFAULT_GENERATED", "")
        .replace("STORED GENERATED", "")
        .replace("VIRTUAL GENERATED", "")
        .trim()
        .to_string();
    if rest.is_empty() {
        None
    } else {
        Some(rest)
    }
}

async fn load_mysql(pool: &MySqlPool, schema: &str, table: &str) -> Result<TableDesign, String> {
    let is_mariadb = sqlx::query_scalar::<_, String>("SELECT VERSION()")
        .fetch_one(pool)
        .await
        .map(|v| v.to_ascii_lowercase().contains("mariadb"))
        .unwrap_or(false);
    let sc = if schema.trim().is_empty() {
        sqlx::query_scalar::<_, Option<String>>("SELECT DATABASE()")
            .fetch_one(pool)
            .await
            .ok()
            .flatten()
            .unwrap_or_default()
    } else {
        schema.trim().to_string()
    };
    let rows = sqlx::query(
        "SELECT COLUMN_NAME AS n, COLUMN_TYPE AS t, IS_NULLABLE AS nl, COLUMN_DEFAULT AS d, EXTRA AS x, \
           COLLATION_NAME AS co, COLUMN_COMMENT AS cm, COLUMN_KEY AS k, \
           CASE WHEN GENERATION_EXPRESSION IS NOT NULL AND GENERATION_EXPRESSION <> '' THEN 'Y' ELSE 'N' END AS g \
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
    )
    .bind(&sc)
    .bind(table)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("列定義を取得できませんでした: {e}"))?;
    if rows.is_empty() {
        return Err(format!("テーブル {sc}.{table} が見つかりません。"));
    }
    // 表の既定の照合順序と同じ列には COLLATE を付けない（DDL を読みやすく）
    let table_row = sqlx::query(
        "SELECT TABLE_COLLATION AS co, TABLE_COMMENT AS cm FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
    )
    .bind(&sc)
    .bind(table)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    let table_collation = table_row.as_ref().and_then(|r| mysql_col(r, "co"));
    let comment = table_row
        .as_ref()
        .and_then(|r| non_empty(mysql_col(r, "cm")));
    let columns = rows
        .iter()
        .map(|r| {
            let t = mysql_col(r, "t").unwrap_or_default();
            let x = mysql_col(r, "x").unwrap_or_default();
            let co = non_empty(mysql_col(r, "co")).filter(|c| Some(c) != table_collation.as_ref());
            DesignColumn {
                name: mysql_col(r, "n").unwrap_or_default(),
                default_expr: mysql_default_expr(mysql_col(r, "d").as_deref(), &t, &x, is_mariadb),
                data_type: t,
                nullable: mysql_col(r, "nl").as_deref() == Some("YES"),
                auto_increment: x.to_ascii_lowercase().contains("auto_increment"),
                identity: None,
                extra: mysql_extra_rest(&x),
                collation: co,
                comment: non_empty(mysql_col(r, "cm")),
                is_primary_key: mysql_col(r, "k").as_deref() == Some("PRI"),
                generated: mysql_col(r, "g").as_deref() == Some("Y"),
            }
        })
        .collect();
    Ok(TableDesign {
        schema: sc,
        name: table.to_string(),
        comment,
        columns,
        primary_key_name: Some("PRIMARY".into()),
    })
}

const PG_COLUMNS_SQL: &str = r#"
SELECT a.attname::text AS n,
       format_type(a.atttypid, a.atttypmod) AS t,
       (NOT a.attnotnull)::text AS nl,
       pg_get_expr(d.adbin, d.adrelid) AS d,
       CASE a.attidentity WHEN 'a' THEN 'ALWAYS' WHEN 'd' THEN 'BY DEFAULT' END AS idt,
       (a.attgenerated <> '')::text AS g,
       col_description(a.attrelid, a.attnum) AS cm,
       (EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)))::text AS pk
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum
"#;

async fn load_pg(pool: &PgPool, schema: &str, table: &str) -> Result<TableDesign, String> {
    let sc = if schema.trim().is_empty() {
        "public".to_string()
    } else {
        schema.trim().to_string()
    };
    let rows = sqlx::query(PG_COLUMNS_SQL)
        .bind(&sc)
        .bind(table)
        .fetch_all(pool)
        .await
        .map_err(|e| format!("列定義を取得できませんでした: {e}"))?;
    if rows.is_empty() {
        return Err(format!("テーブル {sc}.{table} が見つかりません。"));
    }
    let meta = sqlx::query(
        "SELECT obj_description(c.oid, 'pg_class') AS cm, \
           (SELECT con.conname::text FROM pg_constraint con WHERE con.conrelid = c.oid AND con.contype = 'p') AS pk \
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2",
    )
    .bind(&sc)
    .bind(table)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    let columns = rows
        .iter()
        .map(|r| {
            let generated = pg_col(r, "g").as_deref() == Some("true");
            DesignColumn {
                name: pg_col(r, "n").unwrap_or_default(),
                data_type: pg_col(r, "t").unwrap_or_default(),
                nullable: pg_col(r, "nl").as_deref() == Some("true"),
                // 生成列の式は既定値ではない
                default_expr: if generated {
                    None
                } else {
                    non_empty(pg_col(r, "d"))
                },
                auto_increment: false,
                identity: pg_col(r, "idt"),
                extra: None,
                collation: None,
                comment: non_empty(pg_col(r, "cm")),
                is_primary_key: pg_col(r, "pk").as_deref() == Some("true"),
                generated,
            }
        })
        .collect();
    Ok(TableDesign {
        schema: sc,
        name: table.to_string(),
        comment: meta.as_ref().and_then(|r| non_empty(pg_col(r, "cm"))),
        columns,
        primary_key_name: meta.as_ref().and_then(|r| non_empty(pg_col(r, "pk"))),
    })
}

fn load_sqlite(arc_sess: &ActiveSession, table: &str) -> Result<TableDesign, String> {
    let DriverHandle::Sqlite(m) = &arc_sess.driver else {
        unreachable!()
    };
    let conn = m.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info(?1) ORDER BY cid")
        .map_err(|e| e.to_string())?;
    let columns: Vec<DesignColumn> = stmt
        .query_map([table], |r| {
            Ok(DesignColumn {
                name: r.get::<_, String>(0)?,
                data_type: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                nullable: r.get::<_, i64>(2)? == 0,
                default_expr: r.get::<_, Option<String>>(3)?,
                is_primary_key: r.get::<_, i64>(4)? > 0,
                ..Default::default()
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();
    if columns.is_empty() {
        return Err(format!("テーブル {table} が見つかりません。"));
    }
    Ok(TableDesign {
        schema: String::new(),
        name: table.to_string(),
        comment: None,
        columns,
        primary_key_name: None,
    })
}

pub async fn fetch_table_design(
    state: &AppState,
    profile_id: &str,
    schema: &str,
    table: &str,
) -> Result<TableDesign, String> {
    let (pool, arc, active) = pool_of(state, profile_id).await?;
    let schema = if schema.trim().is_empty() {
        active.as_str()
    } else {
        schema
    };
    match pool {
        Pool::Mysql(p) => with_timeout(load_mysql(&p, schema, table)).await,
        Pool::Postgres(p) => with_timeout(load_pg(&p, schema, table)).await,
        Pool::Sqlite => {
            let sess = arc.lock().await;
            load_sqlite(&sess, table)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_defaults() {
        // MariaDB はそのまま（文字列は引用符付きで返る）
        assert_eq!(
            mysql_default_expr(Some("'abc'"), "varchar(10)", "", true).as_deref(),
            Some("'abc'")
        );
        assert_eq!(
            mysql_default_expr(Some("NULL"), "varchar(10)", "", true),
            None
        );
        assert_eq!(
            mysql_default_expr(Some("current_timestamp()"), "datetime", "", true).as_deref(),
            Some("current_timestamp()")
        );
        // MySQL は文字列型だけ引用符を付ける
        assert_eq!(
            mysql_default_expr(Some("it's"), "varchar(10)", "", false).as_deref(),
            Some("'it''s'")
        );
        assert_eq!(
            mysql_default_expr(Some("0"), "int", "", false).as_deref(),
            Some("0")
        );
        assert_eq!(
            mysql_default_expr(
                Some("CURRENT_TIMESTAMP"),
                "datetime",
                "DEFAULT_GENERATED",
                false
            )
            .as_deref(),
            Some("CURRENT_TIMESTAMP")
        );
        assert_eq!(
            mysql_default_expr(Some("uuid()"), "char(36)", "DEFAULT_GENERATED", false).as_deref(),
            Some("(uuid())")
        );
        assert_eq!(mysql_default_expr(None, "int", "", false), None);
    }

    #[test]
    fn mysql_extras() {
        assert_eq!(mysql_extra_rest("auto_increment"), None);
        assert_eq!(
            mysql_extra_rest("DEFAULT_GENERATED on update CURRENT_TIMESTAMP").as_deref(),
            Some("on update CURRENT_TIMESTAMP")
        );
    }
}

/// 実DBでの確認（KIRISQL_TEST_MYSQL_URL / KIRISQL_TEST_PG_URL があるときだけ動く）
#[cfg(test)]
mod real_db_tests {
    use super::*;
    use crate::db::test_session_for_url;

    #[tokio::test]
    async fn mysql_design() {
        let Ok(url) = std::env::var("KIRISQL_TEST_MYSQL_URL") else {
            return;
        };
        let pool = sqlx::MySqlPool::connect(&url).await.unwrap();
        for sql in [
            "DROP TABLE IF EXISTS kiri_design_t",
            "CREATE TABLE kiri_design_t (id INT NOT NULL AUTO_INCREMENT COMMENT '番号', name VARCHAR(20) NOT NULL DEFAULT 'x' COLLATE utf8mb4_bin, \
               updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (id)) COMMENT='設計テスト'",
        ] {
            sqlx::query(sql).execute(&pool).await.unwrap();
        }
        let state = AppState::new();
        test_session_for_url(&state, "p", &url, false).await;
        let d = fetch_table_design(&state, "p", "", "kiri_design_t")
            .await
            .expect("design");
        assert_eq!(d.comment.as_deref(), Some("設計テスト"));
        let id = &d.columns[0];
        assert!(id.auto_increment && id.is_primary_key && !id.nullable);
        assert_eq!(id.comment.as_deref(), Some("番号"));
        let name = &d.columns[1];
        assert_eq!(name.default_expr.as_deref(), Some("'x'"));
        assert_eq!(name.collation.as_deref(), Some("utf8mb4_bin"));
        let up = &d.columns[2];
        assert!(
            up.extra
                .as_deref()
                .unwrap_or("")
                .to_lowercase()
                .contains("on update"),
            "{up:?}"
        );
        assert!(
            up.default_expr
                .as_deref()
                .unwrap_or("")
                .to_lowercase()
                .starts_with("current_timestamp"),
            "{up:?}"
        );
    }

    #[tokio::test]
    async fn pg_design() {
        let Ok(url) = std::env::var("KIRISQL_TEST_PG_URL") else {
            return;
        };
        let pool = sqlx::PgPool::connect(&url).await.unwrap();
        for sql in [
            "DROP TABLE IF EXISTS kiri_design_t",
            "CREATE TABLE kiri_design_t (id bigint GENERATED BY DEFAULT AS IDENTITY, name varchar(20) NOT NULL DEFAULT 'x', \
               total numeric(10,2) GENERATED ALWAYS AS (1) STORED, CONSTRAINT kiri_design_pk PRIMARY KEY (id))",
            "COMMENT ON TABLE kiri_design_t IS '設計テスト'",
            "COMMENT ON COLUMN kiri_design_t.id IS '番号'",
        ] {
            sqlx::query(sql).execute(&pool).await.unwrap();
        }
        let state = AppState::new();
        test_session_for_url(&state, "p", &url, false).await;
        let d = fetch_table_design(&state, "p", "public", "kiri_design_t")
            .await
            .expect("design");
        assert_eq!(d.comment.as_deref(), Some("設計テスト"));
        assert_eq!(d.primary_key_name.as_deref(), Some("kiri_design_pk"));
        let id = &d.columns[0];
        assert_eq!(id.identity.as_deref(), Some("BY DEFAULT"));
        assert!(id.is_primary_key && !id.nullable);
        assert_eq!(id.data_type, "bigint");
        let name = &d.columns[1];
        assert_eq!(name.data_type, "character varying(20)");
        assert_eq!(name.default_expr.as_deref(), Some("'x'::character varying"));
        assert!(d.columns[2].generated && d.columns[2].default_expr.is_none());
    }
}
