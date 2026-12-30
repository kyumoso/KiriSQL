// 実行結果を編集できるかの判定 (src/resultEdit.ts) のテスト: npm run test:result-edit
import assert from "node:assert/strict";
import { resultEditability } from "../src/resultEdit.ts";

const table = (schema, name, cols, tableType = "TABLE") => ({
  schema, name, tableType, logicalComment: null, foreignKeys: [],
  columns: cols.map((c, i) => ({ name: c, dataType: "int", isNullable: true, defaultValue: null, isPrimaryKey: i === 0, logicalComment: null })),
});
const tables = [
  table("app", "users", ["id", "name", "age"]),
  table("other", "users", ["id", "name", "age"]),
  table("app", "orders", ["id", "user_id"]),
  table("app", "order", ["id"]),
  table("app", "v_users", ["id", "name", "age"], "VIEW"),
  table("app", "Mixed", ["id"]),
];
const ALL = ["id", "name", "age"];
const run = (sql, columns = ALL, engine = "mysql", schema = "app") => resultEditability(sql, { columns }, tables, schema, engine);

let n = 0;
const ok = (sql, want = "app.users", ...a) => {
  const r = run(sql, ...a);
  assert.ok(r.editable, `編集できるはず: ${sql} → ${r.label}`);
  assert.equal(`${r.table.schema}.${r.table.name}`, want, sql);
  n++;
};
const ng = (sql, label, ...a) => {
  const r = run(sql, ...a);
  assert.ok(!r.editable, `編集できないはず: ${sql}`);
  assert.equal(r.label, label, sql);
  n++;
};

ok("SELECT * FROM users");
ok("select * from users;");
ok("-- コメント, JOIN\nSELECT /* a, b */ * FROM users # UNION\n");
ok("SELECT * FROM `users` u WHERE u.name = 'a JOIN b' ORDER BY id DESC LIMIT 10, 5");
ok("SELECT u.* FROM app.users AS u WHERE id IN (SELECT user_id FROM orders GROUP BY user_id)");
ok("SELECT id, name, age FROM users");
ok("SELECT u.age, u.`id`, u.name FROM users u", "app.users", ["age", "id", "name"]);
ok("SELECT * FROM users FORCE INDEX (a, b) WHERE id > 1");
ok("SELECT * FROM users FOR UPDATE");
ok("SELECT * FROM users WHERE x.group = 1");
ok("SELECT * FROM `order`", "app.order", ["id"]);
ok("SELECT * FROM USERS");
ok("SELECT * FROM other.users", "other.users");
ok("SELECT * FROM users", "other.users", ALL, "mysql", "other");
ok("SELECT * FROM Users", "app.users", ALL, "postgresql");
ok('SELECT * FROM "Mixed"', "app.Mixed", ["id"], "postgresql");
ok("SELECT * FROM users WHERE name = E'it\\'s, x' FETCH FIRST 5 ROWS ONLY", "app.users", ALL, "postgresql");
ok("SELECT * FROM users WHERE name = $q$ UNION ; $q$", "app.users", ALL, "postgresql");

ng("SELECT id, name FROM users", "一部の列のみ", ["id", "name"]);
ng("SELECT name AS id, id AS name, age FROM users", "式・別名");
ng("SELECT name id, id name, age FROM users", "式・別名");
ng("SELECT id, UPPER(name) name, age FROM users", "式・別名");
ng("SELECT *, 1 AS x FROM users", "式・別名", [...ALL, "x"]);
ng("SELECT *, id FROM users", "列の重複", [...ALL, "id"]);
ng("SELECT * FROM users u JOIN orders o ON o.user_id = u.id", "結合", [...ALL, "id", "user_id"]);
ng("SELECT u.* FROM users u LEFT JOIN orders o ON o.user_id = u.id", "結合");
ng("SELECT u.* FROM users u, orders o", "結合");
ng("SELECT users.* FROM users NATURAL JOIN orders", "結合");
ng("SELECT u.* FROM users u USE INDEX (a), orders", "結合");
ng("SELECT DISTINCT * FROM users", "DISTINCT");
ng("SELECT * FROM users GROUP BY id", "集計");
ng("SELECT * FROM users UNION ALL SELECT * FROM other.users", "UNIONなど");
ng("SELECT * FROM (SELECT * FROM users) t", "副問い合わせ");
ng("WITH users AS (SELECT 1 id, 2 name, 3 age) SELECT * FROM users", "単純なSELECTではない");
ng("SELECT 1", "テーブルなし", ["1"]);
ng("SHOW TABLES", "単純なSELECTではない");
ng("SELECT * /*!50000 , 1 */ FROM users", "単純なSELECTではない");
ng("SELECT * FROM users FOR SYSTEM_TIME ALL", "単純なSELECTではない");
ng("SELECT * FROM users PARTITION (p0)", "単純なSELECTではない");
ng("SELECT * FROM generate_series(1, 3)", "単純なSELECTではない", ALL, "postgresql");
ng("SELECT * FROM v_users", "ビュー");
ng("SELECT * FROM nothing", "テーブル不明");
ng('SELECT * FROM "Users"', "テーブル不明", ALL, "postgresql");
ng("SELECT * FROM users", "列の不一致", [...ALL, "new_col"]);
ng("SELECT * FROM users", "列の不一致", ["id", "name"]);
console.log(`OK (${n} 件)`);
