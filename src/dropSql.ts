import { quoteIdent } from "./excelClipboard";
import type { DbEngine, TableMeta } from "./types";

/** DBツリーからエディターへ落としたときに差し込む文字を作る */

/** 引用符なしで書くと、文法の語とぶつかりやすい名前 */
const RESERVED = new Set(
  (
    "ALL ALTER AND ANY AS ASC BETWEEN BY CASE CHECK COLUMN CONSTRAINT CREATE CROSS CURRENT_DATE CURRENT_USER " +
    "DATABASE DEFAULT DELETE DESC DISTINCT DROP ELSE END EXCEPT EXISTS FALSE FOR FOREIGN FROM FULL GRANT GROUP " +
    "HAVING IN INDEX INNER INSERT INTERSECT INTO IS JOIN KEY KEYS LEFT LIKE LIMIT NOT NULL OFFSET ON OR ORDER OUTER " +
    "PRIMARY RANK READ REFERENCES RIGHT SCHEMA SELECT SET TABLE THEN TO TRIGGER TRUE UNION UNIQUE UPDATE USER USING " +
    "VALUES WHEN WHERE WINDOW WITH"
  ).split(" ")
);

/** そのままで通じる名前なら引用符を付けない */
export function identForSql(name: string, engine: DbEngine): string {
  // PostgreSQL は引用符が無いと小文字として扱う
  const plain = engine === "postgresql" ? /^[a-z_][a-z0-9_]*$/ : /^[A-Za-z_][A-Za-z0-9_]*$/;
  return plain.test(name) && !RESERVED.has(name.toUpperCase()) ? name : quoteIdent(name, engine);
}

export interface DropChoice {
  id: string;
  label: string;
  /** 差し込む文字。DDL のように後から読むものは null */
  text: string | null;
}

export function tableDropChoices(table: TableMeta, engine: DbEngine, activeSchema: string): DropChoice[] {
  const id = (n: string) => identForSql(n, engine);
  const bare = id(table.name);
  const hasSchema = !!table.schema && !(engine === "sqlite" && table.schema === "main");
  const full = hasSchema ? `${id(table.schema)}.${bare}` : bare;
  // いま使っているスキーマの表なら名前だけ、ほかのスキーマの表ならスキーマ名も付ける
  const ref = hasSchema && table.schema !== activeSchema ? full : bare;
  const cols = table.columns.map((c) => id(c.name));
  const keys = table.columns.filter((c) => c.isPrimaryKey);
  const param = (n: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(n) ? `:${n}` : ":value");
  // 主キーが分からないときは、WHERE を書かずに流してしまわないよう必ずエラーになる形で止める
  const where = keys.length
    ? keys.map((c) => `${id(c.name)} = ${param(c.name)}`).join("\n  AND ")
    : "/* 条件を書いてください */";
  const sets = table.columns.filter((c) => !c.isPrimaryKey);

  const out: DropChoice[] = [{ id: "name", label: "テーブル名", text: ref }];
  if (ref !== full) out.push({ id: "full", label: "スキーマ名付き", text: full });
  if (cols.length > 0) {
    out.push({ id: "select", label: "SELECT 文", text: `SELECT\n  ${cols.join(",\n  ")}\nFROM ${ref};\n` });
    if (table.tableType !== "VIEW") {
      out.push({
        id: "insert",
        label: "INSERT 文",
        text: `INSERT INTO ${ref} (\n  ${cols.join(",\n  ")}\n) VALUES (\n  ${table.columns
          .map((c) => param(c.name))
          .join(",\n  ")}\n);\n`,
      });
      out.push({
        id: "update",
        label: "UPDATE 文",
        text: `UPDATE ${ref}\nSET\n  ${(sets.length ? sets : table.columns)
          .map((c) => `${id(c.name)} = ${param(c.name)}`)
          .join(",\n  ")}\nWHERE ${where};\n`,
      });
      out.push({ id: "delete", label: "DELETE 文", text: `DELETE FROM ${ref}\nWHERE ${where};\n` });
    }
  }
  out.push({ id: "ddl", label: table.tableType === "VIEW" ? "CREATE VIEW 文" : "CREATE TABLE 文", text: null });
  return out;
}

/** 前後が単語のときは、くっつかないよう空白を足す */
export function padForInsert(text: string, before: string, after: string): string {
  const word = /[\p{L}\p{N}_$`"]/u;
  return `${word.test(before) ? " " : ""}${text}${word.test(after) && !text.endsWith("\n") ? " " : ""}`;
}
