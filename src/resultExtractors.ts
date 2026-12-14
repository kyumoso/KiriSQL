import type { DbEngine } from "./types";
import { escapeSqlStringLiteral, isPureNumericLiteral, quoteIdent, quoteQualifiedTable } from "./excelClipboard";

/**
 * 結果セットをクリップボード用テキストへ変換する「データ抽出」形式 (DataGrip の Data Extractor 相当)。
 * "excel" だけは HTML 付きの特別なコピー (copyGridForExcel) を使うため、ここではテキスト化しない。
 */
export type ExtractorId =
  | "excel"
  | "tsv"
  | "csv"
  | "pipe"
  | "semicolon"
  | "markdown"
  | "json"
  | "html"
  | "sql-insert"
  | "sql-insert-multirow"
  | "sql-update"
  | "where"
  | "in-list";

export interface ExtractorDef {
  id: ExtractorId;
  label: string;
  group: "表計算" | "区切り" | "テキスト" | "SQL";
}

export const EXTRACTORS: ExtractorDef[] = [
  { id: "excel", label: "Excel 書式付き", group: "表計算" },
  { id: "tsv", label: "TSV", group: "区切り" },
  { id: "csv", label: "CSV", group: "区切り" },
  { id: "pipe", label: "パイプ区切り", group: "区切り" },
  { id: "semicolon", label: "セミコロン区切り", group: "区切り" },
  { id: "markdown", label: "Markdown", group: "テキスト" },
  { id: "json", label: "JSON", group: "テキスト" },
  { id: "html", label: "HTML テーブル", group: "テキスト" },
  { id: "sql-insert", label: "SQL の INSERT", group: "SQL" },
  { id: "sql-insert-multirow", label: "SQL の INSERT (複数行)", group: "SQL" },
  { id: "sql-update", label: "SQL の UPDATE", group: "SQL" },
  { id: "where", label: "Where 句", group: "SQL" },
  { id: "in-list", label: "IN ('a', 'b')", group: "SQL" },
];

export const DEFAULT_EXTRACTOR: ExtractorId = "excel";

export function isExtractorId(v: unknown): v is ExtractorId {
  return typeof v === "string" && EXTRACTORS.some((e) => e.id === v);
}

export function extractorLabel(id: ExtractorId): string {
  return EXTRACTORS.find((e) => e.id === id)?.label ?? id;
}

export interface ExtractInput {
  columns: string[];
  rows: (string | null)[][];
  engine: DbEngine;
  /** INSERT / UPDATE の対象テーブル名。分からなければ null (仮の名前を使う) */
  tableName: string | null;
  /** UPDATE / Where 句で行を特定する列 (主キー)。空なら全列を使う */
  keyColumns: string[];
  /** 列ごとに、型が文字列などで数字だけの値でも文字列として扱うか（columnTypes.ts の textColumnFlags） */
  textColumns?: boolean[];
}

const PLACEHOLDER_TABLE = "table_name";

function delimitedField(v: string | null, sep: string): string {
  if (v === null) return "";
  if (v.includes(sep) || v.includes('"') || v.includes("\n") || v.includes("\r")) {
    return '"' + v.replace(/"/g, '""') + '"';
  }
  return v;
}

function toDelimited(cols: string[], rows: (string | null)[][], sep: string): string {
  return [cols, ...rows].map((r) => r.map((v) => delimitedField(v, sep)).join(sep)).join("\n");
}

/** text: 列の型が文字列などなら、数字だけの値でも '...' で囲む */
function sqlLiteral(v: string | null, engine: DbEngine, text = false): string {
  if (v === null) return "NULL";
  return !text && isPureNumericLiteral(v) ? v.trim() : escapeSqlStringLiteral(v, engine);
}

function jsonValue(v: string | null, text = false): string | number | null {
  if (v === null) return null;
  if (!text && isPureNumericLiteral(v)) {
    const n = Number(v);
    // 桁落ちする値 (巨大な ID など) は文字列のまま残す
    if (Number.isFinite(n) && String(n) === v.trim()) return n;
  }
  return v;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function keyIndices(cols: string[], keyColumns: string[]): number[] {
  const idx = keyColumns
    .map((k) => cols.findIndex((c) => c.toLowerCase() === k.toLowerCase()))
    .filter((i) => i >= 0);
  // 主キーがコピー範囲に全部含まれていなければ、行の特定には全列を使う
  if (idx.length === 0 || idx.length !== keyColumns.length) return cols.map((_, i) => i);
  return idx;
}

function whereCondition(
  cols: string[],
  textCols: boolean[],
  row: (string | null)[],
  keys: number[],
  engine: DbEngine
): string {
  return keys
    .map((ci) =>
      row[ci] === null
        ? `${quoteIdent(cols[ci], engine)} IS NULL`
        : `${quoteIdent(cols[ci], engine)} = ${sqlLiteral(row[ci], engine, !!textCols[ci])}`
    )
    .join(" AND ");
}

/** 指定形式のテキストを作る。"excel" はここでは TSV (ヘッダ付き) を返す */
export function extractText(id: ExtractorId, input: ExtractInput): string {
  const { columns: cols, rows, engine } = input;
  const textCols = input.textColumns ?? [];
  const table = quoteQualifiedTable(input.tableName || PLACEHOLDER_TABLE, engine);
  const colList = cols.map((c) => quoteIdent(c, engine)).join(", ");

  switch (id) {
    case "excel":
    case "tsv":
      return toDelimited(cols, rows, "\t");
    case "csv":
      return toDelimited(cols, rows, ",");
    case "pipe":
      return toDelimited(cols, rows, "|");
    case "semicolon":
      return toDelimited(cols, rows, ";");
    case "markdown": {
      const esc = (v: string | null) =>
        v === null ? "NULL" : v.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
      return [
        `| ${cols.map(esc).join(" | ")} |`,
        `| ${cols.map(() => "---").join(" | ")} |`,
        ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`),
      ].join("\n");
    }
    case "json": {
      const objs = rows.map((r) => {
        const o: Record<string, string | number | null> = {};
        cols.forEach((c, i) => {
          o[c] = jsonValue(r[i] ?? null, !!textCols[i]);
        });
        return o;
      });
      return JSON.stringify(objs, null, 2);
    }
    case "html": {
      const cell = (tag: "th" | "td", v: string | null) =>
        `<${tag}>${v === null ? "NULL" : escapeHtml(v)}</${tag}>`;
      return [
        "<table>",
        `  <tr>${cols.map((c) => cell("th", c)).join("")}</tr>`,
        ...rows.map((r) => `  <tr>${r.map((v) => cell("td", v)).join("")}</tr>`),
        "</table>",
      ].join("\n");
    }
    case "sql-insert":
      return rows
        .map(
          (r) =>
            `INSERT INTO ${table} (${colList}) VALUES (${r
              .map((v, ci) => sqlLiteral(v, engine, !!textCols[ci]))
              .join(", ")});`
        )
        .join("\n");
    case "sql-insert-multirow":
      if (rows.length === 0) return "";
      return (
        `INSERT INTO ${table} (${colList}) VALUES\n` +
        rows.map((r) => `  (${r.map((v, ci) => sqlLiteral(v, engine, !!textCols[ci])).join(", ")})`).join(",\n") +
        ";"
      );
    case "sql-update": {
      const keys = keyIndices(cols, input.keyColumns);
      const keySet = new Set(keys);
      const setIdx = cols.map((_, i) => i).filter((i) => !keySet.has(i));
      const setCols = setIdx.length > 0 ? setIdx : cols.map((_, i) => i);
      return rows
        .map(
          (r) =>
            `UPDATE ${table} SET ${setCols
              .map((ci) => `${quoteIdent(cols[ci], engine)} = ${sqlLiteral(r[ci], engine, !!textCols[ci])}`)
              .join(", ")} WHERE ${whereCondition(cols, textCols, r, keys, engine)};`
        )
        .join("\n");
    }
    case "where": {
      const keys = keyIndices(cols, input.keyColumns);
      if (rows.length === 0) return "";
      if (rows.length === 1) return whereCondition(cols, textCols, rows[0], keys, engine);
      return rows.map((r) => `(${whereCondition(cols, textCols, r, keys, engine)})`).join("\n OR ");
    }
    case "in-list": {
      const seen = new Set<string>();
      const lits: string[] = [];
      for (const r of rows) {
        r.forEach((v, ci) => {
          if (v === null || seen.has(v)) return;
          seen.add(v);
          lits.push(sqlLiteral(v, engine, !!textCols[ci]));
        });
      }
      return lits.length > 0 ? `(${lits.join(", ")})` : "(NULL)";
    }
  }
}
