// CSV / Excel をテーブルへ取り込むときの、画面側の下ごしらえ（純粋関数のみ）。
// 列の自動対応付け・値の整形（空欄→NULL、3桁区切りの数値など）・事前チェックをここにまとめる。
import { parseCsvRfc4180 } from "./excelClipboard";
import type { ColumnMeta, DbEngine } from "./types";

export type DelimiterChoice = "auto" | "comma" | "tab" | "semicolon";

export function resolveDelimiter(text: string, choice: DelimiterChoice): string {
  if (choice === "comma") return ",";
  if (choice === "tab") return "\t";
  if (choice === "semicolon") return ";";
  const sample = text.split(/\r?\n/).slice(0, 8).join("\n");
  const tabs = (sample.match(/\t/g) || []).length;
  const commas = (sample.match(/,/g) || []).length;
  const semis = (sample.match(/;/g) || []).length;
  if (tabs > 0 && tabs >= commas && tabs >= semis) return "\t";
  if (semis > commas) return ";";
  return ",";
}

export function parseDelimitedText(text: string, choice: DelimiterChoice): string[][] {
  return parseCsvRfc4180(text, resolveDelimiter(text, choice));
}

export interface SourceTable {
  headers: string[];
  /** データ行（見出しを除く） */
  rows: string[][];
  /** rows[0] がファイル上で何行目か (1 始まり) */
  firstLine: number;
}

export function splitHeader(matrix: string[][], firstRowIsHeader: boolean): SourceTable {
  const width = matrix.reduce((m, r) => Math.max(m, r.length), 0);
  if (firstRowIsHeader && matrix.length > 0) {
    const headers = Array.from({ length: width }, (_, i) => {
      const h = (matrix[0][i] ?? "").trim();
      return h || `列${i + 1}`;
    });
    return { headers, rows: matrix.slice(1), firstLine: 2 };
  }
  return {
    headers: Array.from({ length: width }, (_, i) => `列${i + 1}`),
    rows: matrix,
    firstLine: 1,
  };
}

const normName = (s: string) => s.toLowerCase().replace(/[\s_\-・()（）]/g, "");

/**
 * テーブルの列ごとに、取り込み元の何列目を入れるかを決める (null = 取り込まない)。
 * 見出しありなら 列名 → 論理名(コメント) の順で一致を探す。見出しなしなら左から順に対応させる。
 */
export function autoMapColumns(
  columns: ColumnMeta[],
  headers: string[],
  firstRowIsHeader: boolean
): (number | null)[] {
  if (!firstRowIsHeader) {
    return columns.map((_, i) => (i < headers.length ? i : null));
  }
  const used = new Set<number>();
  const find = (pred: (h: string) => boolean): number | null => {
    const idx = headers.findIndex((h, i) => !used.has(i) && pred(h));
    return idx >= 0 ? idx : null;
  };
  return columns.map((c) => {
    const name = c.name.toLowerCase();
    let idx = find((h) => h.trim().toLowerCase() === name);
    if (idx === null) idx = find((h) => normName(h) === normName(c.name));
    if (idx === null && c.logicalComment) {
      const logical = normName(c.logicalComment);
      idx = find((h) => normName(h) === logical);
    }
    if (idx !== null) used.add(idx);
    return idx;
  });
}

export type ColumnKind = "number" | "boolean" | "other";

export function columnKind(dataType: string): ColumnKind {
  const t = dataType.trim().toLowerCase();
  if (/^(bool|boolean)\b/.test(t) || t === "tinyint(1)" || t.startsWith("bit(1)") || t === "bit") {
    return "boolean";
  }
  if (
    /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|serial|bigserial|smallserial|number)\b/.test(
      t
    ) ||
    t === "double precision"
  ) {
    return "number";
  }
  return "other";
}

/** varchar(20) / char(3) などの最大文字数 */
export function maxLength(dataType: string): number | null {
  const m = dataType.match(/^\s*(?:var)?char(?:acter)?(?:\s+varying)?\s*\((\d+)\)/i);
  return m ? Number(m[1]) : null;
}

/** 値を入れないとエラーになる列 (NOT NULL で既定値なし。自動採番らしい主キーは除く) */
export function isRequiredColumn(c: ColumnMeta, engine: DbEngine): boolean {
  if (c.isNullable || c.defaultValue !== null) return false;
  if (c.isPrimaryKey && engine !== "postgresql" && columnKind(c.dataType) === "number") return false;
  return true;
}

export interface ValueOptions {
  emptyAsNull: boolean;
  nullWordAsNull: boolean;
}

const NUMERIC_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const GROUPED_NUMBER_RE = /^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/;

/** ファイル上の値を DB に渡す値にする */
export function normalizeValue(
  raw: string | undefined,
  kind: ColumnKind,
  engine: DbEngine,
  opts: ValueOptions
): string | null {
  const v = raw ?? "";
  if (v === "" && opts.emptyAsNull) return null;
  if (opts.nullWordAsNull && v.trim().toUpperCase() === "NULL") return null;
  if (kind === "number") {
    const t = v.trim();
    if (t === "" && opts.emptyAsNull) return null;
    // Excel の CSV でよくある 3 桁区切り (1,234,567) は区切りを外す
    if (GROUPED_NUMBER_RE.test(t)) return t.replace(/,/g, "");
    return t;
  }
  if (kind === "boolean" && engine !== "postgresql") {
    const low = v.trim().toLowerCase();
    if (low === "true") return "1";
    if (low === "false") return "0";
  }
  return v;
}

/** 事前チェック。問題があれば理由を返す（DB 側の判定が最終で、ここは目安） */
export function checkValue(
  value: string | null,
  col: ColumnMeta,
  kind: ColumnKind,
  engine: DbEngine
): string | null {
  if (value === null) {
    return isRequiredColumn(col, engine) ? "NOT NULL の列に空の値" : null;
  }
  if (kind === "number" && !NUMERIC_RE.test(value)) return "数値ではありません";
  if (kind === "boolean") {
    const ok = ["0", "1", "true", "false", "t", "f", "yes", "no", "y", "n", "on", "off"];
    if (!ok.includes(value.trim().toLowerCase())) return "真偽値ではありません";
  }
  const max = maxLength(col.dataType);
  if (max !== null && [...value].length > max) return `${max} 文字を超えています`;
  return null;
}

export interface PreparedImport {
  columns: ColumnMeta[];
  rows: (string | null)[][];
  /** rows[i] がファイル上で何行目か */
  lines: number[];
  /** 空行として飛ばした数 */
  blankRows: number;
}

/** 対応付けに従って DB へ送る表を作る。すべて空の行（Excel の末尾など）は飛ばす */
export function prepareImport(
  src: SourceTable,
  tableColumns: ColumnMeta[],
  mapping: (number | null)[],
  engine: DbEngine,
  opts: ValueOptions
): PreparedImport {
  const picked = tableColumns
    .map((c, i) => ({ c, src: mapping[i] }))
    .filter((x): x is { c: ColumnMeta; src: number } => x.src !== null && x.src !== undefined);
  const kinds = picked.map((p) => columnKind(p.c.dataType));
  const rows: (string | null)[][] = [];
  const lines: number[] = [];
  let blankRows = 0;
  src.rows.forEach((r, i) => {
    if (r.every((v) => v.trim() === "")) {
      blankRows++;
      return;
    }
    rows.push(picked.map((p, k) => normalizeValue(r[p.src], kinds[k], engine, opts)));
    lines.push(src.firstLine + i);
  });
  return { columns: picked.map((p) => p.c), rows, lines, blankRows };
}

export interface CellIssue {
  row: number;
  col: number;
  message: string;
}

export function findIssues(p: PreparedImport, engine: DbEngine, limit = 5000): { issues: CellIssue[]; total: number } {
  const kinds = p.columns.map((c) => columnKind(c.dataType));
  const issues: CellIssue[] = [];
  let total = 0;
  p.rows.forEach((r, ri) => {
    r.forEach((v, ci) => {
      const msg = checkValue(v, p.columns[ci], kinds[ci], engine);
      if (msg) {
        total++;
        if (issues.length < limit) issues.push({ row: ri, col: ci, message: msg });
      }
    });
  });
  return { issues, total };
}

/** 失敗した行をファイル上の行番号・エラー内容付きの CSV にする（BOM 付きで Excel でも文字化けしない） */
export function failedRowsCsv(
  headers: string[],
  src: SourceTable,
  failed: { line: number; message: string }[]
): string {
  const esc = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const out = [["行", "エラー", ...headers].map(esc).join(",")];
  for (const f of failed) {
    const r = src.rows[f.line - src.firstLine] ?? [];
    out.push([String(f.line), f.message, ...headers.map((_, i) => r[i] ?? "")].map(esc).join(","));
  }
  return "﻿" + out.join("\r\n") + "\r\n";
}
