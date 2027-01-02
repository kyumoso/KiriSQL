//! 実行結果グリッドで編集した内容を実テーブルへ反映する。
//!
//! - 結果を取り出したのと同じタブの接続で流す（別の接続だと、タブで開いているトランザクションの
//!   ロックを自分で待ち続けてしまうため）
//! - UPDATE / DELETE は、ちょうど 1 行に当たったことを確かめる。違えば全部取り消す
//! - タブのトランザクションが開いていれば、コミットせずその中に入れる（確定は利用者の COMMIT）

use serde::{Deserialize, Serialize};
use sqlx::{MySqlConnection, PgConnection};

use crate::db::{
    execute_raw_mysql, execute_raw_pg, execute_single_sqlite, get_or_open_tab_mysql, get_or_open_tab_pg, AppState,
    DriverHandle,
};
use crate::models::{DbEngine, QueryResult};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultEditStatement {
    pub sql: String,
    /// UPDATE / DELETE。ちょうど 1 行に当たらなければ失敗とする
    pub expect_one_row: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultEditResponse {
    pub applied: usize,
    /// タブのトランザクションの中に入れただけで、まだコミットしていない
    pub in_transaction: bool,
}

const SAVEPOINT: &str = "SAVEPOINT kiri_result_edit";
const ROLLBACK_TO: &str = "ROLLBACK TO SAVEPOINT kiri_result_edit";
const RELEASE: &str = "RELEASE SAVEPOINT kiri_result_edit";

fn check(r: QueryResult, st: &ResultEditStatement) -> Result<(), String> {
    if r.is_error {
        return Err(r.status_message);
    }
    if !st.expect_one_row {
        return Ok(());
    }
    match r.affected_rows {
        Some(1) => Ok(()),
        Some(0) => Err(
            "対象の行が見つかりませんでした。ほかで変更・削除された可能性があります。SQL を実行し直してから編集してください。".to_string(),
        ),
        Some(n) => Err(format!("同じ値の行が {n} 行あり、1 行に絞れませんでした。主キーのあるテーブルで編集してください。")),
        None => Err("更新された行数を確認できませんでした。".to_string()),
    }
}

enum EditConn<'a> {
    Mysql(&'a mut MySqlConnection),
    Pg(&'a mut PgConnection),
    Sqlite(&'a mut rusqlite::Connection),
}

impl EditConn<'_> {
    async fn run(&mut self, sql: &str) -> QueryResult {
        match self {
            EditConn::Mysql(c) => execute_raw_mysql(c, sql, None).await,
            EditConn::Pg(c) => execute_raw_pg(c, sql, None).await,
            EditConn::Sqlite(c) => execute_single_sqlite(c, sql, None),
        }
    }

    async fn ok(&mut self, sql: &str) -> bool {
        !self.run(sql).await.is_error
    }

    /// 接続が今トランザクションの中か。
    /// MySQL / PostgreSQL は、外では SAVEPOINT を作って消すことができないことで見分ける
    /// （ここを誤ると MySQL の BEGIN が利用者の未コミットの変更を確定させてしまう）
    async fn in_transaction(&mut self) -> bool {
        if let EditConn::Sqlite(c) = self {
            return !c.is_autocommit();
        }
        self.ok(SAVEPOINT).await && self.ok(RELEASE).await
    }

    async fn apply(&mut self, statements: &[ResultEditStatement]) -> Result<ResultEditResponse, String> {
        let in_transaction = self.in_transaction().await;
        let (begin, finish, undo) = if in_transaction {
            (SAVEPOINT, RELEASE, ROLLBACK_TO)
        } else {
            ("BEGIN", "COMMIT", "ROLLBACK")
        };
        let r = self.run(begin).await;
        if r.is_error {
            return Err(r.status_message);
        }
        let mut outcome = Ok(());
        for st in statements {
            outcome = check(self.run(&st.sql).await, st);
            if outcome.is_err() {
                break;
            }
        }
        if outcome.is_ok() {
            let r = self.run(finish).await;
            if r.is_error {
                outcome = Err(r.status_message);
            }
        }
        if let Err(e) = outcome {
            return Err(if self.ok(undo).await {
                format!("{e} 変更はすべて取り消しました。")
            } else {
                format!("{e} 取り消せたかを確認できませんでした。SQL を実行し直して実際の値を確認してください。")
            });
        }
        Ok(ResultEditResponse { applied: statements.len(), in_transaction })
    }
}

pub async fn apply_result_edits(
    state: &AppState,
    profile_id: &str,
    tab_id: &str,
    statements: Vec<ResultEditStatement>,
) -> Result<ResultEditResponse, String> {
    let arc = state
        .sessions
        .lock()
        .await
        .get(profile_id)
        .cloned()
        .ok_or_else(|| "データベース未接続です。".to_string())?;
    let engine = {
        let sess = arc.lock().await;
        if sess.profile.is_read_only {
            return Err("読み取り専用保護ロックが有効なため変更をコミットできません。".to_string());
        }
        sess.profile.engine.clone()
    };
    match engine {
        DbEngine::Mysql => {
            let tab = get_or_open_tab_mysql(&arc, tab_id).await?;
            let mut guard = tab.lock().await;
            EditConn::Mysql(&mut guard.conn).apply(&statements).await
        }
        DbEngine::Postgresql => {
            let tab = get_or_open_tab_pg(&arc, tab_id).await?;
            let mut guard = tab.lock().await;
            EditConn::Pg(&mut guard.conn).apply(&statements).await
        }
        DbEngine::Sqlite => {
            let sess = arc.lock().await;
            let DriverHandle::Sqlite(m) = &sess.driver else {
                return Err("SQLite の接続が見つかりません。".to_string());
            };
            let mut guard = m.lock().map_err(|e| format!("SQLiteロックエラー: {e}"))?;
            // rusqlite の接続は await をまたげない。SQLite では途中で待つことがないのでその場で終わる
            finish_now(EditConn::Sqlite(&mut guard).apply(&statements))
        }
    }
}

/// 待ちの発生しない処理をその場で終わらせる（SQLite 用）
fn finish_now<T>(fut: impl std::future::Future<Output = T>) -> T {
    let mut fut = std::pin::pin!(fut);
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    loop {
        if let std::task::Poll::Ready(v) = fut.as_mut().poll(&mut cx) {
            return v;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_session_for_url;

    fn one(sql: &str) -> ResultEditStatement {
        ResultEditStatement { sql: sql.into(), expect_one_row: true }
    }

    #[tokio::test]
    async fn sqlite_applies_and_undoes() {
        let mut c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE t(id INTEGER, v TEXT); INSERT INTO t VALUES (1,'a'),(2,'b'),(2,'b');").unwrap();
        let val = |c: &rusqlite::Connection, id: i64| c.query_row("SELECT v FROM t WHERE id=?1", [id], |r| r.get::<_, String>(0)).unwrap();
        let ok = EditConn::Sqlite(&mut c).apply(&[one("UPDATE t SET v='x' WHERE id=1")]).await.unwrap();
        assert!(!ok.in_transaction);
        assert_eq!(val(&c, 1), "x");

        // 2 行に当たる更新は、先に流した分も含めて取り消す
        let e = EditConn::Sqlite(&mut c)
            .apply(&[one("UPDATE t SET v='y' WHERE id=1"), one("UPDATE t SET v='y' WHERE id=2")])
            .await
            .unwrap_err();
        assert!(e.contains("2 行") && e.contains("取り消しました"), "{e}");
        assert_eq!(val(&c, 1), "x");
        assert!(c.is_autocommit());
    }

    /// 実 DB で、タブのトランザクションとの関係と 1 行チェックを確かめる
    async fn check_real_db(url: &str) {
        let state = AppState::new();
        test_session_for_url(&state, "p", url, false).await;
        let arc = state.sessions.lock().await.get("p").cloned().unwrap();
        let is_mysql = url.starts_with("mysql");
        // タブの接続で流す
        let run = |sql: &'static str| {
            let arc = arc.clone();
            async move {
                let r = if is_mysql {
                    let t = get_or_open_tab_mysql(&arc, "t1").await.unwrap();
                    let mut g = t.lock().await;
                    execute_raw_mysql(&mut g.conn, sql, None).await
                } else {
                    let t = get_or_open_tab_pg(&arc, "t1").await.unwrap();
                    let mut g = t.lock().await;
                    execute_raw_pg(&mut g.conn, sql, None).await
                };
                assert!(!r.is_error, "{sql}: {}", r.status_message);
                r.rows.first().and_then(|r| r[0].clone())
            }
        };
        const GET: &str = "SELECT v FROM kiri_result_edit_t WHERE id = 1";
        run("DROP TABLE IF EXISTS kiri_result_edit_t").await;
        run("CREATE TABLE kiri_result_edit_t (id INT, v VARCHAR(20))").await;
        run("INSERT INTO kiri_result_edit_t VALUES (1,'a'),(2,'b'),(2,'b')").await;

        // トランザクションの外: コミットまで行う
        let r = apply_result_edits(&state, "p", "t1", vec![one("UPDATE kiri_result_edit_t SET v='c' WHERE id=1")]).await.unwrap();
        assert!(!r.in_transaction);
        run("ROLLBACK").await;
        assert_eq!(run(GET).await.as_deref(), Some("c"));
        // 値が変わらない更新も「1 行に当たった」と数える
        apply_result_edits(&state, "p", "t1", vec![one("UPDATE kiri_result_edit_t SET v='c' WHERE id=1")]).await.unwrap();

        // トランザクションの中: コミットせず、未コミットの変更も確定させない
        run("BEGIN").await;
        run("UPDATE kiri_result_edit_t SET v='pending' WHERE id=2").await;
        let r = apply_result_edits(&state, "p", "t1", vec![one("UPDATE kiri_result_edit_t SET v='d' WHERE id=1")]).await.unwrap();
        assert!(r.in_transaction);
        // 失敗しても、利用者がその前に行った変更は残る
        let e = apply_result_edits(
            &state,
            "p",
            "t1",
            vec![one("UPDATE kiri_result_edit_t SET v='e' WHERE id=1"), one("DELETE FROM kiri_result_edit_t WHERE id=2")],
        )
        .await
        .unwrap_err();
        assert!(e.contains("2 行") && e.contains("取り消しました"), "{e}");
        assert_eq!(run(GET).await.as_deref(), Some("d"));
        assert_eq!(run("SELECT v FROM kiri_result_edit_t WHERE id = 2").await.as_deref(), Some("pending"));
        run("ROLLBACK").await;
        assert_eq!(run(GET).await.as_deref(), Some("c"));

        // 途中の失敗・0 行は全部取り消す
        for bad in ["UPDATE kiri_result_edit_t SET v='z' WHERE id=99", "UPDATE kiri_result_edit_t SET nothing='z' WHERE id=1"] {
            let e = apply_result_edits(
                &state,
                "p",
                "t1",
                vec![one("UPDATE kiri_result_edit_t SET v='e' WHERE id=1"), one(bad)],
            )
            .await
            .unwrap_err();
            assert!(e.contains("取り消しました"), "{e}");
            assert_eq!(run(GET).await.as_deref(), Some("c"));
        }

        if is_mysql {
            // autocommit=0 のタブでは勝手に確定しない
            run("SET autocommit=0").await;
            let r = apply_result_edits(&state, "p", "t1", vec![one("UPDATE kiri_result_edit_t SET v='f' WHERE id=1")]).await.unwrap();
            assert!(r.in_transaction);
            run("ROLLBACK").await;
            assert_eq!(run(GET).await.as_deref(), Some("c"));
        }
        run("DROP TABLE kiri_result_edit_t").await;

        test_session_for_url(&state, "ro", url, true).await;
        assert!(apply_result_edits(&state, "ro", "t1", vec![]).await.is_err());
    }

    #[tokio::test]
    async fn mysql_real_db() {
        match std::env::var("KIRISQL_TEST_MYSQL_URL") {
            Ok(url) => check_real_db(&url).await,
            Err(_) => eprintln!("KIRISQL_TEST_MYSQL_URL 未設定のためスキップ"),
        }
    }

    #[tokio::test]
    async fn pg_real_db() {
        match std::env::var("KIRISQL_TEST_PG_URL") {
            Ok(url) => check_real_db(&url).await,
            Err(_) => eprintln!("KIRISQL_TEST_PG_URL 未設定のためスキップ"),
        }
    }
}
