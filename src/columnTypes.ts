/**
 * 実行結果の列の型名（"VARCHAR" "INT4" "DECIMAL" など）から、その列を数値として扱うかを決める。
 *
 * 以前は値ごとに「数字に見えるか」で判断していたため、文字列型の列（例: 顧客番号 VARCHAR）で
 * "030028" は左寄せ・"100041" は右寄せと、同じ列の中で揃わなかった。
 * src-tauri/src/column_types.rs と同じ判定にしておくこと。
 */

/** numeric: 数値型 / other: 数値以外の型（数字だけの値でも文字列扱い） / unknown: 型が取れなかった（値を見て判断） */
export type ColumnKind = "numeric" | "other" | "unknown";

const NUMERIC_TYPES = new Set([
  // MySQL / MariaDB
  "TINYINT", "SMALLINT", "MEDIUMINT", "INT", "INTEGER", "BIGINT", "DECIMAL", "NUMERIC", "DEC", "FIXED",
  "FLOAT", "DOUBLE", "DOUBLE PRECISION", "REAL", "YEAR",
  // PostgreSQL
  "INT2", "INT4", "INT8", "FLOAT4", "FLOAT8", "SERIAL", "SMALLSERIAL", "BIGSERIAL", "SERIAL2", "SERIAL4",
  "SERIAL8", "MONEY", "OID",
  // SQLite の宣言型でよく使われるもの
  "NUMBER",
]);

export function columnKind(typeName: string | null | undefined): ColumnKind {
  const t = (typeName ?? "").trim().toUpperCase();
  if (t === "" || t === "NULL") return "unknown";
  if (t.endsWith("[]")) return "other";
  const base = t
    .split("(")[0]
    .trim()
    .replace(/ (UNSIGNED ZEROFILL|ZEROFILL|UNSIGNED|SIGNED)$/, "")
    .trim();
  return NUMERIC_TYPES.has(base) ? "numeric" : "other";
}

/** 型が分かっていて、数値型ではない列か（値が数字だけでも文字列として扱う列） */
export function isTextColumn(typeName: string | null | undefined): boolean {
  return columnKind(typeName) === "other";
}

/** 列ごとの「文字列として扱う」フラグ（型名が足りない列は false = 値を見て判断） */
export function textColumnFlags(types: string[] | undefined, count: number): boolean[] {
  return Array.from({ length: count }, (_, i) => isTextColumn(types?.[i]));
}
