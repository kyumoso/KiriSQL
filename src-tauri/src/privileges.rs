//! ユーザー（ロール）と権限の一覧（見るだけ。GRANT / REVOKE はしない）。
//!
//! - MySQL / MariaDB: information_schema の USER_PRIVILEGES / SCHEMA_PRIVILEGES /
//!   TABLE_PRIVILEGES / COLUMN_PRIVILEGES。接続ユーザーが見られる範囲だけ返る
//!   （他ユーザーの分は mysql スキーマの SELECT 権限などが必要）。
//! - PostgreSQL: pg_roles と、データベース・スキーマ・テーブルの ACL（aclexplode）。
//!   所有者は暗黙に全権限を持つので「OWNER」として出す。

use crate::models::{DbGrant, DbPrivilegeList, DbUser};
use crate::processes::{mysql_col, non_empty, pg_col, session_info, with_timeout, PoolHandle};
use sqlx::{MySqlPool, PgPool};
use std::collections::BTreeMap;

/// 一覧に出す権限行の上限（テーブルが非常に多い DB で画面が固まらないように）
const MAX_GRANTS: usize = 20_000;

/// "'user'@'host'" を (user, host) に分ける。形が違えばそのまま user に入れる
pub(crate) fn split_mysql_grantee(g: &str) -> (String, Option<String>) {
    let t = g.trim();
    if let Some(rest) = t.strip_prefix('\'') {
        if let Some(pos) = rest.find("'@'") {
            let user = rest[..pos].replace("''", "'");
            let host = rest[pos + 3..].trim_end_matches('\'').replace("''", "'");
            return (user, Some(host));
        }
        return (rest.trim_end_matches('\'').to_string(), None);
    }
    (t.to_string(), None)
}

fn grantee_label(user: &str, host: Option<&str>) -> String {
    match host {
        Some(h) if !h.is_empty() => format!("{user}@{h}"),
        _ => user.to_string(),
    }
}

fn split_privs(s: &str) -> Vec<String> {
    s.split(',')
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect()
}

async fn list_mysql(pool: &MySqlPool) -> Result<DbPrivilegeList, String> {
    let mut notes = Vec::new();
    let mut grants: Vec<DbGrant> = Vec::new();
    // (表示名) → user
    let mut users: BTreeMap<String, DbUser> = BTreeMap::new();

    let queries: [(&str, &str); 4] = [
        (
            "GLOBAL",
            "SELECT GRANTEE AS g, '' AS obj, GROUP_CONCAT(PRIVILEGE_TYPE ORDER BY PRIVILEGE_TYPE SEPARATOR ',') AS p, \
               MAX(IS_GRANTABLE) AS gr FROM information_schema.USER_PRIVILEGES GROUP BY GRANTEE",
        ),
        (
            "DATABASE",
            "SELECT GRANTEE AS g, TABLE_SCHEMA AS obj, GROUP_CONCAT(PRIVILEGE_TYPE ORDER BY PRIVILEGE_TYPE SEPARATOR ',') AS p, \
               MAX(IS_GRANTABLE) AS gr FROM information_schema.SCHEMA_PRIVILEGES GROUP BY GRANTEE, TABLE_SCHEMA",
        ),
        (
            "TABLE",
            "SELECT GRANTEE AS g, CONCAT(TABLE_SCHEMA, '.', TABLE_NAME) AS obj, \
               GROUP_CONCAT(PRIVILEGE_TYPE ORDER BY PRIVILEGE_TYPE SEPARATOR ',') AS p, MAX(IS_GRANTABLE) AS gr \
             FROM information_schema.TABLE_PRIVILEGES GROUP BY GRANTEE, TABLE_SCHEMA, TABLE_NAME",
        ),
        (
            "COLUMN",
            "SELECT GRANTEE AS g, CONCAT(TABLE_SCHEMA, '.', TABLE_NAME, '.', COLUMN_NAME) AS obj, \
               GROUP_CONCAT(PRIVILEGE_TYPE ORDER BY PRIVILEGE_TYPE SEPARATOR ',') AS p, MAX(IS_GRANTABLE) AS gr \
             FROM information_schema.COLUMN_PRIVILEGES GROUP BY GRANTEE, TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME",
        ),
    ];
    for (level, sql) in queries {
        let rows = sqlx::query(sql)
            .fetch_all(pool)
            .await
            .map_err(|e| format!("権限の一覧を取得できませんでした: {e}"))?;
        for r in rows {
            let Some(g) = mysql_col(&r, "g") else {
                continue;
            };
            let (user, host) = split_mysql_grantee(&g);
            let label = grantee_label(&user, host.as_deref());
            let privileges = split_privs(&mysql_col(&r, "p").unwrap_or_default());
            let entry = users.entry(label.clone()).or_insert_with(|| DbUser {
                name: user.clone(),
                host: host.clone(),
                attributes: Vec::new(),
                member_of: Vec::new(),
            });
            if level == "GLOBAL" && privileges.iter().any(|p| p == "SUPER") {
                entry.attributes.push("SUPER".into());
            }
            grants.push(DbGrant {
                grantee: label,
                level: level.into(),
                object: mysql_col(&r, "obj").unwrap_or_default(),
                privileges,
                grantable: mysql_col(&r, "gr").as_deref() == Some("YES"),
            });
        }
    }

    // ロック中・パスワード期限切れ（mysql.user が読めるときだけ）
    match sqlx::query("SELECT User AS u, Host AS h, account_locked AS l, password_expired AS e FROM mysql.user")
        .fetch_all(pool)
        .await
    {
        Ok(rows) => {
            for r in rows {
                let user = mysql_col(&r, "u").unwrap_or_default();
                let host = mysql_col(&r, "h");
                let label = grantee_label(&user, host.as_deref());
                let entry = users.entry(label).or_insert_with(|| DbUser {
                    name: user.clone(),
                    host: host.clone(),
                    attributes: Vec::new(),
                    member_of: Vec::new(),
                });
                if mysql_col(&r, "l").as_deref() == Some("Y") {
                    entry.attributes.push("ロック中".into());
                }
                if mysql_col(&r, "e").as_deref() == Some("Y") {
                    entry.attributes.push("パスワード期限切れ".into());
                }
            }
        }
        Err(_) => notes.push(
            "接続ユーザーに mysql.user を読む権限が無いため、見えるのは自分に関係する権限だけです。".to_string(),
        ),
    }

    Ok(finish(users.into_values().collect(), grants, notes))
}

const PG_ROLES_SQL: &str = r#"
SELECT r.rolname::text AS name,
       r.rolsuper::text AS su, r.rolcanlogin::text AS login, r.rolcreatedb::text AS cdb,
       r.rolcreaterole::text AS crole, r.rolreplication::text AS repl, r.rolbypassrls::text AS bypass,
       CASE WHEN r.rolvaliduntil IS NOT NULL THEN to_char(r.rolvaliduntil, 'YYYY-MM-DD') END AS until,
       COALESCE((SELECT string_agg(g.rolname, ',' ORDER BY g.rolname)
                 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                 WHERE m.member = r.oid), '') AS member_of
FROM pg_roles r
WHERE r.rolname NOT LIKE 'pg\_%'
ORDER BY r.rolcanlogin DESC, r.rolname
"#;

/// テーブル・ビュー・シーケンス・スキーマ・データベースの ACL を展開して、ロールごとにまとめる
const PG_GRANTS_SQL: &str = r#"
WITH acl AS (
  SELECT 'DATABASE' AS level, d.datname::text AS obj, d.datdba AS owner, d.datacl AS acl
    FROM pg_database d WHERE d.datname = current_database()
  UNION ALL
  SELECT 'SCHEMA', n.nspname::text, n.nspowner, n.nspacl
    FROM pg_namespace n
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%'
  UNION ALL
  SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'VIEW' ELSE 'TABLE' END,
         n.nspname || '.' || c.relname, c.relowner, c.relacl
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
     AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%'
),
expanded AS (
  SELECT level, obj, a.grantee, a.privilege_type, a.is_grantable
    FROM acl CROSS JOIN LATERAL aclexplode(acl.acl) a
   WHERE acl.acl IS NOT NULL
  UNION ALL
  SELECT level, obj, owner, 'OWNER', true FROM acl
)
SELECT CASE WHEN e.grantee = 0 THEN 'PUBLIC' ELSE COALESCE(r.rolname::text, e.grantee::text) END AS g,
       e.level, e.obj,
       string_agg(DISTINCT e.privilege_type, ',') AS p,
       bool_or(e.is_grantable)::text AS gr
  FROM expanded e LEFT JOIN pg_roles r ON r.oid = e.grantee
 GROUP BY 1, 2, 3
 ORDER BY 1, CASE e.level WHEN 'DATABASE' THEN 0 WHEN 'SCHEMA' THEN 1 ELSE 2 END, 3
 LIMIT 20001
"#;

async fn list_pg(pool: &PgPool) -> Result<DbPrivilegeList, String> {
    let rows = sqlx::query(PG_ROLES_SQL)
        .fetch_all(pool)
        .await
        .map_err(|e| format!("ロールの一覧を取得できませんでした: {e}"))?;
    let users: Vec<DbUser> = rows
        .iter()
        .filter_map(|r| {
            let name = pg_col(r, "name")?;
            let yes = |c: &str| pg_col(r, c).as_deref() == Some("true");
            let mut attributes = Vec::new();
            if yes("su") {
                attributes.push("SUPERUSER".into());
            }
            if !yes("login") {
                attributes.push("ログイン不可（ロール）".into());
            }
            if yes("cdb") {
                attributes.push("CREATEDB".into());
            }
            if yes("crole") {
                attributes.push("CREATEROLE".into());
            }
            if yes("repl") {
                attributes.push("REPLICATION".into());
            }
            if yes("bypass") {
                attributes.push("BYPASSRLS".into());
            }
            if let Some(u) = non_empty(pg_col(r, "until")) {
                attributes.push(format!("有効期限 {u}"));
            }
            Some(DbUser {
                name,
                host: None,
                attributes,
                member_of: split_privs(&pg_col(r, "member_of").unwrap_or_default()),
            })
        })
        .collect();

    let rows = sqlx::query(PG_GRANTS_SQL)
        .fetch_all(pool)
        .await
        .map_err(|e| format!("権限の一覧を取得できませんでした: {e}"))?;
    let grants: Vec<DbGrant> = rows
        .iter()
        .filter_map(|r| {
            let mut privileges = split_privs(&pg_col(r, "p")?);
            // OWNER を先頭に、ほかは名前順
            privileges.sort_by_key(|p| (p != "OWNER", p.clone()));
            Some(DbGrant {
                grantee: pg_col(r, "g")?,
                level: pg_col(r, "level").unwrap_or_default(),
                object: pg_col(r, "obj").unwrap_or_default(),
                grantable: pg_col(r, "gr").as_deref() == Some("true"),
                privileges,
            })
        })
        .collect();
    Ok(finish(users, grants, Vec::new()))
}

fn finish(
    mut users: Vec<DbUser>,
    mut grants: Vec<DbGrant>,
    mut notes: Vec<String>,
) -> DbPrivilegeList {
    for u in users.iter_mut() {
        u.attributes.dedup();
    }
    let truncated = grants.len() > MAX_GRANTS;
    if truncated {
        grants.truncate(MAX_GRANTS);
        notes.push(format!(
            "権限が多いため先頭 {MAX_GRANTS} 件だけ表示しています。"
        ));
    }
    DbPrivilegeList {
        users,
        grants,
        notes,
        truncated,
    }
}

pub async fn list_db_privileges(
    state: &crate::db::AppState,
    profile_id: &str,
) -> Result<DbPrivilegeList, String> {
    let info = session_info(state, profile_id).await.map_err(|e| {
        if e.contains("SQLite") {
            "SQLite にはユーザーと権限はありません。".to_string()
        } else {
            e
        }
    })?;
    match info.pool {
        PoolHandle::Mysql(pool) => with_timeout(list_mysql(&pool)).await,
        PoolHandle::Postgres(pool) => with_timeout(list_pg(&pool)).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_grantee_parts() {
        assert_eq!(
            split_mysql_grantee("'app'@'%'"),
            ("app".into(), Some("%".into()))
        );
        assert_eq!(
            split_mysql_grantee("'o''neil'@'10.0.0.%'"),
            ("o'neil".into(), Some("10.0.0.%".into()))
        );
        // MariaDB のロールはホスト無し
        assert_eq!(
            split_mysql_grantee("'reporting'"),
            ("reporting".into(), None)
        );
        assert_eq!(grantee_label("app", Some("%")), "app@%");
        assert_eq!(grantee_label("reporting", None), "reporting");
    }
}

/// 実DBでの確認（KIRISQL_TEST_MYSQL_URL / KIRISQL_TEST_PG_URL があるときだけ動く）
#[cfg(test)]
mod real_db_tests {
    use super::*;
    use crate::db::{test_session_for_url, AppState};

    #[tokio::test]
    async fn mysql_privileges() {
        let Ok(url) = std::env::var("KIRISQL_TEST_MYSQL_URL") else {
            return;
        };
        let pool = sqlx::MySqlPool::connect(&url).await.unwrap();
        for sql in [
            "CREATE USER IF NOT EXISTS 'kiri_ro'@'%' IDENTIFIED BY 'x'",
            "CREATE TABLE IF NOT EXISTS kiri_priv_t (id INT PRIMARY KEY, v INT)",
            "GRANT SELECT, INSERT ON kiri_priv_t TO 'kiri_ro'@'%'",
            "GRANT UPDATE (v) ON kiri_priv_t TO 'kiri_ro'@'%'",
        ] {
            sqlx::query(sql).execute(&pool).await.unwrap();
        }
        let state = AppState::new();
        test_session_for_url(&state, "p", &url, false).await;
        let l = list_db_privileges(&state, "p").await.expect("list");
        assert!(
            l.users
                .iter()
                .any(|u| u.name == "kiri_ro" && u.host.as_deref() == Some("%")),
            "{:?}",
            l.users
        );
        let t = l
            .grants
            .iter()
            .find(|g| {
                g.grantee == "kiri_ro@%" && g.level == "TABLE" && g.object.ends_with(".kiri_priv_t")
            })
            .expect("table grant");
        assert_eq!(
            t.privileges,
            vec!["INSERT".to_string(), "SELECT".to_string()]
        );
        assert!(l.grants.iter().any(|g| g.grantee == "kiri_ro@%"
            && g.level == "COLUMN"
            && g.object.ends_with(".kiri_priv_t.v")));
    }

    #[tokio::test]
    async fn pg_privileges() {
        let Ok(url) = std::env::var("KIRISQL_TEST_PG_URL") else {
            return;
        };
        let pool = sqlx::PgPool::connect(&url).await.unwrap();
        for sql in [
            "DO $$BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='kiri_reader') THEN CREATE ROLE kiri_reader NOLOGIN; END IF; END$$",
            "CREATE TABLE IF NOT EXISTS kiri_priv_t (id int primary key)",
            "GRANT SELECT ON kiri_priv_t TO kiri_reader",
        ] {
            sqlx::query(sql).execute(&pool).await.unwrap();
        }
        let state = AppState::new();
        test_session_for_url(&state, "p", &url, false).await;
        let l = list_db_privileges(&state, "p").await.expect("list");
        let r = l
            .users
            .iter()
            .find(|u| u.name == "kiri_reader")
            .expect("role");
        assert!(r.attributes.iter().any(|a| a.contains("ログイン不可")));
        let g = l
            .grants
            .iter()
            .find(|g| g.grantee == "kiri_reader" && g.object == "public.kiri_priv_t")
            .expect("grant");
        assert_eq!(g.level, "TABLE");
        assert_eq!(g.privileges, vec!["SELECT".to_string()]);
        // 所有者は OWNER として出る
        assert!(l.grants.iter().any(|g| g.object == "public.kiri_priv_t"
            && g.privileges.first().map(String::as_str) == Some("OWNER")));
    }
}
