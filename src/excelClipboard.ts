import { invoke } from "@tauri-apps/api/core";
import type { DbEngine, TableMeta } from "./types";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function isPureNumericLiteral(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (!/^-?\d+(\.\d+)?$/.test(s)) return false;
  const unsigned = s.startsWith("-") ? s.slice(1) : s;
  const intPart = unsigned.split(".")[0];
  if (intPart.length > 1 && intPart.startsWith("0")) return false;
  return true;
}

/**
 * Copies result rows to clipboard with both TSV (text/plain) and Excel-native MSO HTML (text/html):
 * - Green headers (#C6EFCE / #E2EFDA)
 * - .5pt solid #595959 borders on every cell
 * - Per-column unified text vs. numeric format (preserves leading zeros like "0001")
 * - No text wrapping (white-space: nowrap)
 */
export async function copyGridForExcel(params: {
  columns: string[];
  logicalHeaders: string[];
  rows: (string | null)[][];
  includeHeaders: boolean;
  includeLogicalRow: boolean;
  /** 列ごとに、型が文字列などで数字だけの値でも文字列として貼るか */
  textColumns?: boolean[];
}): Promise<void> {
  const { columns, logicalHeaders, rows, includeHeaders, includeLogicalRow } = params;
  const colCount = columns.length;
  const hasLogical =
    includeHeaders &&
    includeLogicalRow &&
    logicalHeaders.some((l) => l && l.trim().length > 0);

  // Per-column unified formatting check
  const colIsNumeric = new Array<boolean>(colCount).fill(false);
  for (let c = 0; c < colCount; c++) {
    if (params.textColumns?.[c]) continue;
    let sawVal = false;
    let allNum = true;
    for (const r of rows) {
      const v = r[c];
      if (v !== null && v !== undefined && v.trim() !== "") {
        sawVal = true;
        if (!isPureNumericLiteral(v)) {
          allNum = false;
          break;
        }
      }
    }
    colIsNumeric[c] = sawVal && allNum;
  }

  // Plain TSV
  const tsvLines: string[] = [];
  if (includeHeaders) {
    tsvLines.push(columns.join("\t"));
    if (hasLogical) {
      tsvLines.push(columns.map((_, i) => logicalHeaders[i] ?? "").join("\t"));
    }
  }
  for (const r of rows) {
    tsvLines.push(
      columns
        .map((_, c) => {
          const v = r[c];
          if (v === null || v === undefined) return "";
          return v.replace(/[\r\n\t]+/g, " ");
        })
        .join("\t")
    );
  }
  const tsvText = tsvLines.join("\n");

  // Excel-native MSO HTML
  // <style> だけだと貼り付け先や WebView の加工で書式が落ちることがあるので、各セルにも直接スタイルを書く
  const border = "border:.5pt solid #595959;";
  const base = `${border}padding:2px 5px;white-space:nowrap;vertical-align:middle;`;
  const stKh = `${base}background:#C6EFCE;color:#1B4D2E;font-weight:bold;mso-pattern:black none;`;
  const stKl = `${base}background:#E2EFDA;color:#2F5538;font-weight:normal;mso-pattern:black none;`;
  const stKt = `${base}mso-number-format:"\\@";`;
  const stKd = `${base}text-align:right;`;
  const stKn = `${base}color:#888888;font-style:italic;`;
  const htmlRows: string[] = [];
  if (includeHeaders) {
    htmlRows.push(
      "<tr>" +
        columns
          .map(
            (c) =>
              `<th class="kh" bgcolor="#C6EFCE" style='${stKh}'>${escapeHtml(c)}</th>`
          )
          .join("") +
        "</tr>"
    );
    if (hasLogical) {
      htmlRows.push(
        "<tr>" +
          columns
            .map(
              (_, i) =>
                `<th class="kl" bgcolor="#E2EFDA" style='${stKl}'>${escapeHtml(logicalHeaders[i] ?? "")}</th>`
            )
            .join("") +
          "</tr>"
      );
    }
  }
  for (const r of rows) {
    const cells = columns
      .map((_, c) => {
        const v = r[c];
        if (v === null || v === undefined) {
          return `<td class="kn" style='${stKn}'></td>`;
        }
        const cls = colIsNumeric[c] ? "kd" : "kt";
        return `<td class="${cls}" style='${colIsNumeric[c] ? stKd : stKt}'>${escapeHtml(v)}</td>`;
      })
      .join("");
    htmlRows.push(`<tr>${cells}</tr>`);
  }

  // Mac の Excel は <!--StartFragment--> / <!--EndFragment--> の目印が無い HTML を簡易モードで読み、
  // 文字色と太字しか反映しない (背景色・罫線・mso-number-format が落ちる)。Excel 自身のコピーと同じく
  // table の内側に目印を置く。Windows は arboard が CF_HTML の目印を外側に付けるので二重にしない。
  const needsFragmentMarkers = /Mac/i.test(navigator.userAgent);
  const fragStart = needsFragmentMarkers ? "<!--StartFragment-->" : "";
  const fragEnd = needsFragmentMarkers ? "<!--EndFragment-->" : "";
  const html = `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">
<head><meta charset="utf-8"><style>
table { border-collapse: collapse; font-family: "Yu Gothic UI", Meiryo, sans-serif; font-size: 10pt; }
th, td { border: .5pt solid #595959; padding: 2px 5px; white-space: nowrap; vertical-align: middle; }
th.kh { background: #C6EFCE; mso-pattern: black none; color: #1B4D2E; font-weight: bold; }
th.kl { background: #E2EFDA; mso-pattern: black none; color: #2F5538; font-weight: normal; }
td.kt { mso-number-format: "\\@"; }
td.kd { text-align: right; }
td.kn { color: #888888; font-style: italic; }
</style></head>
<body><table border="1" cellspacing="0" style="border-collapse:collapse;">${fragStart}${htmlRows.join("")}${fragEnd}</table></body></html>`;

  // アプリ内では OS のクリップボードへ直接書く (WebKit の Clipboard API は HTML の <style> を落とすため)
  if ((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
    try {
      await invoke("write_clipboard_html", { html, text: tsvText });
      return;
    } catch (e) {
      console.warn("write_clipboard_html failed, falling back to navigator.clipboard", e);
    }
  }

  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    const item = new ClipboardItem({
      "text/plain": new Blob([tsvText], { type: "text/plain" }),
      "text/html": new Blob([html], { type: "text/html" }),
    });
    await navigator.clipboard.write([item]);
  } else {
    await navigator.clipboard.writeText(tsvText);
  }
}

export function escapeSqlStringLiteral(val: string, engine: DbEngine): string {
  if (engine === "mysql") {
    return (
      "'" +
      val
        .replace(/\\/g, "\\\\")
        .replace(/'/g, "''")
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n") +
      "'"
    );
  }
  return "'" + val.replace(/'/g, "''") + "'";
}

/** F9 整形でキーワードとして大文字/小文字を変える語 */
const SQL_KEYWORDS = new Set(
  (
    "ADD ALL ALTER AND ANY AS ASC BEGIN BETWEEN BY CASE CAST COLUMN COMMIT CONSTRAINT CREATE CROSS " +
    "DATABASE DEFAULT DELETE DESC DISTINCT DROP ELSE END EXCEPT EXISTS EXPLAIN FALSE FOREIGN FROM FULL " +
    "GROUP HAVING IF IN INDEX INNER INSERT INTERSECT INTO IS JOIN KEY LEFT LIKE LIMIT NOT NULL OFFSET ON " +
    "OR ORDER OUTER PRIMARY REFERENCES REPLACE RETURNING RIGHT ROLLBACK SELECT SET TABLE THEN TO TRUE " +
    "TRUNCATE UNION UNIQUE UPDATE USING VALUES VIEW WHEN WHERE WITH"
  ).split(" ")
);

export interface SqlFormatOptions {
  /** キーワードを大文字 / 小文字にするか、そのままにするか */
  keywordCase: "upper" | "lower" | "keep";
  /** AND / OR を下げる空白数 */
  indentWidth: number;
}

const DEFAULT_FORMAT_OPTIONS: SqlFormatOptions = { keywordCase: "upper", indentWidth: 2 };

export function formatBasicSql(sql: string, options: SqlFormatOptions = DEFAULT_FORMAT_OPTIONS): string {
  const indent = " ".repeat(Math.min(8, Math.max(1, Math.floor(options.indentWidth) || 2)));
  const changeCase = (word: string): string => {
    if (options.keywordCase === "keep" || !SQL_KEYWORDS.has(word.toUpperCase())) return word;
    return options.keywordCase === "upper" ? word.toUpperCase() : word.toLowerCase();
  };
  const keywords = [
    "SELECT",
    "FROM",
    "WHERE",
    "INNER JOIN",
    "LEFT JOIN",
    "RIGHT JOIN",
    "FULL JOIN",
    "JOIN",
    "GROUP BY",
    "ORDER BY",
    "HAVING",
    "LIMIT",
    "UNION ALL",
    "UNION",
    "SET",
    "VALUES",
  ];
  const formatSegment = (seg: string): string => {
    let out = seg;
    for (const kw of keywords) {
      // 単独の JOIN は LEFT JOIN などの途中で改行しない
      const guard = kw === "JOIN" ? "(?<!\\b(?:INNER|LEFT|RIGHT|FULL|OUTER|CROSS))" : "";
      const re = new RegExp(`${guard}\\s+${kw.replace(/ /g, "\\s+")}\\b`, "gi");
      // 元の綴り（大文字/小文字）は残し、間の空白だけ 1 つにそろえる
      out = out.replace(re, (m) => `\n${m.trim().replace(/\s+/g, " ")}`);
    }
    out = out.replace(/\s+(AND|OR)\b/gi, `\n${indent}$1`);
    // 識別子の一部（t.select など）は変えない
    out = out.replace(/(^|[^.\w$])([A-Za-z_]+)(?![\w$])/g, (_m, pre: string, w: string) => pre + changeCase(w));
    return out;
  };
  // Split into protected tokens (string literals, quoted identifiers, comments) vs raw SQL
  const src = sql.trim();
  let out = "";
  let buf = "";
  let i = 0;
  const n = src.length;
  const flush = () => {
    if (buf) {
      out += formatSegment(buf);
      buf = "";
    }
  };
  while (i < n) {
    const ch = src[i];
    // Line comments
    if ((ch === "-" && src[i + 1] === "-") || ch === "#") {
      flush();
      const start = i;
      while (i < n && src[i] !== "\n") i++;
      out += src.slice(start, i);
      continue;
    }
    // Block comments
    if (ch === "/" && src[i + 1] === "*") {
      flush();
      const start = i;
      i += 2;
      while (i + 1 < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      out += src.slice(start, i);
      continue;
    }
    // Quoted strings & identifiers
    if (ch === "'" || ch === '"' || ch === "`") {
      flush();
      const q = ch;
      const start = i;
      i++;
      while (i < n) {
        if (src[i] === "\\" && (q === "'" || q === '"') && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === q) {
          if (src[i + 1] === q) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += src.slice(start, i);
      continue;
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

// MARK: - Bidirectional CSV/TSV <-> INSERT Converter (with Schema Type Auto-Detection)

export function quoteIdent(name: string, engine: DbEngine): string {
  if (engine === "mysql") return "`" + name.replace(/`/g, "``") + "`";
  return '"' + name.replace(/"/g, '""') + '"';
}

export function quoteQualifiedTable(table: string, engine: DbEngine): string {
  return table
    .split(".")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => quoteIdent(p.replace(/^[`"]|[`"]$/g, ""), engine))
    .join(".");
}

export function parseCsvRfc4180(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQ = false;
        }
      } else {
        cur += c;
      }
    } else {
      if (c === '"' && cur === "") {
        inQ = true;
      } else if (c === sep) {
        row.push(cur);
        cur = "";
      } else if (c === "\r" || c === "\n") {
        row.push(cur);
        cur = "";
        if (!(row.length === 1 && row[0] === "" && rows.length === 0)) {
          rows.push(row);
        }
        row = [];
        if (c === "\r" && text[i + 1] === "\n") i++;
      } else {
        cur += c;
      }
    }
  }
  if (cur !== "" || row.length > 0) {
    row.push(cur);
    rows.push(row);
  }
  if (rows.length > 0) {
    const last = rows[rows.length - 1];
    if (last.length === 1 && last[0] === "") rows.pop();
  }
  return rows;
}

function classifySchemaType(raw: string): "number" | "boolean" | "string" {
  const up = raw.trim().toUpperCase();
  if (up.startsWith("BOOL") || up === "TINYINT(1)" || up === "BIT(1)" || up === "BIT") {
    return "boolean";
  }
  const nums = [
    "INT", "TINYINT", "SMALLINT", "MEDIUMINT", "BIGINT", "INTEGER",
    "DECIMAL", "NUMERIC", "FLOAT", "DOUBLE", "REAL", "SERIAL", "NUMBER",
  ];
  if (nums.some((p) => up === p || up.startsWith(p + "(") || up.startsWith(p + " "))) {
    return "number";
  }
  return "string";
}

export function convertCsvToInsert(params: {
  text: string;
  tableName: string;
  engine: DbEngine;
  delimiter: "auto" | "comma" | "tab";
  style: "bulk" | "single" | "ignore";
  firstRowIsHeader: boolean;
  emptyAsNull: boolean;
  autoDetectTypes: boolean;
  matchedTable: TableMeta | null;
}): { sql: string; rowCount: number; colCount: number; summary: string } {
  const { text, tableName, engine, delimiter, style, firstRowIsHeader, emptyAsNull, autoDetectTypes, matchedTable } = params;
  let sep = ",";
  let delimLabel = "CSV (,)";
  if (delimiter === "tab") {
    sep = "\t";
    delimLabel = "TSV (Tab)";
  } else if (delimiter === "auto") {
    const sample = text.split(/\r?\n/).slice(0, 8).join("\n");
    const tabs = (sample.match(/\t/g) || []).length;
    const commas = (sample.match(/,/g) || []).length;
    if (tabs > 0 && tabs >= commas) {
      sep = "\t";
      delimLabel = "自動判別: TSV";
    } else {
      delimLabel = "自動判別: CSV";
    }
  }

  const matrix = parseCsvRfc4180(text, sep);
  if (matrix.length === 0) {
    return { sql: "", rowCount: 0, colCount: 0, summary: "入力データがありません" };
  }
  const headers = firstRowIsHeader
    ? matrix[0].map((v, i) => (v.trim() ? v.trim() : `col_${i + 1}`))
    : Array.from({ length: Math.max(...matrix.map((r) => r.length)) }, (_, i) => `col_${i + 1}`);
  const dataRows = firstRowIsHeader ? matrix.slice(1) : matrix;
  const colCount = headers.length;
  if (dataRows.length === 0) {
    return { sql: "", rowCount: 0, colCount, summary: "データ行がありません" };
  }

  const schemaMap = new Map<string, string>();
  if (matchedTable) {
    for (const c of matchedTable.columns) {
      schemaMap.set(c.name.toLowerCase(), c.dataType);
    }
  }

  let matchedCols = 0;
  let numCnt = 0;
  let boolCnt = 0;
  let strCnt = 0;
  const colTypes: ("number" | "boolean" | "string")[] = headers.map((h, ci) => {
    if (!autoDetectTypes) {
      strCnt++;
      return "string";
    }
    const scType = schemaMap.get(h.toLowerCase());
    if (scType) {
      matchedCols++;
      const t = classifySchemaType(scType);
      if (t === "number") numCnt++;
      else if (t === "boolean") boolCnt++;
      else strCnt++;
      return t;
    }
    let saw = false;
    let allNum = true;
    let allBool = true;
    for (const r of dataRows.slice(0, 500)) {
      const v = (r[ci] ?? "").trim();
      if (!v || v.toUpperCase() === "NULL") continue;
      saw = true;
      if (allNum && !isPureNumericLiteral(v)) allNum = false;
      if (allBool && v.toLowerCase() !== "true" && v.toLowerCase() !== "false") allBool = false;
      if (!allNum && !allBool) break;
    }
    if (saw && allBool) { boolCnt++; return "boolean"; }
    if (saw && allNum) { numCnt++; return "number"; }
    strCnt++;
    return "string";
  });

  const escapeVal = (raw: string, kind: "number" | "boolean" | "string"): string => {
    const trimmed = raw.trim();
    if (raw === "" && emptyAsNull) return "NULL";
    if (trimmed.toUpperCase() === "NULL") return "NULL";
    if (autoDetectTypes) {
      if (kind === "number" && isPureNumericLiteral(trimmed)) return trimmed;
      if (kind === "boolean") {
        const low = trimmed.toLowerCase();
        if (low === "true" || low === "1") return engine === "postgresql" ? "TRUE" : "1";
        if (low === "false" || low === "0") return engine === "postgresql" ? "FALSE" : "0";
      }
    }
    if (engine === "mysql") {
      return "'" + raw.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\r/g, "\\r").replace(/\n/g, "\\n") + "'";
    }
    return "'" + raw.replace(/'/g, "''") + "'";
  };

  const qTable = quoteQualifiedTable(tableName.trim() || "target_table", engine);
  const colList = firstRowIsHeader
    ? " (" + headers.map((h) => quoteIdent(h, engine)).join(", ") + ")"
    : "";
  const verb =
    style === "ignore"
      ? engine === "sqlite"
        ? "INSERT OR IGNORE INTO"
        : engine === "mysql"
        ? "INSERT IGNORE INTO"
        : "INSERT INTO"
      : "INSERT INTO";
  const suffix = style === "ignore" && engine === "postgresql" ? "\nON CONFLICT DO NOTHING;" : ";";

  const stmts: string[] = [];
  if (style === "single") {
    for (const r of dataRows) {
      const vals = headers.map((_, ci) => escapeVal(r[ci] ?? "", colTypes[ci])).join(", ");
      stmts.push(`${verb} ${qTable}${colList} VALUES (${vals})${suffix}`);
    }
  } else {
    for (let i = 0; i < dataRows.length; i += 200) {
      const chunk = dataRows.slice(i, i + 200);
      const tuples = chunk
        .map((r) => "    (" + headers.map((_, ci) => escapeVal(r[ci] ?? "", colTypes[ci])).join(", ") + ")")
        .join(",\n");
      stmts.push(`${verb} ${qTable}${colList} VALUES\n${tuples}${suffix}`);
    }
  }

  const typeInfo = !autoDetectTypes
    ? "型自動判定OFF"
    : matchedTable && matchedCols > 0
    ? `スキーマ参照 (${matchedTable.name}: ${matchedCols}/${colCount}列一致 · 数値${numCnt}/真偽${boolCnt}/文字列${strCnt})`
    : `値から自動判定 (数値${numCnt}/真偽${boolCnt}/文字列${strCnt})`;

  return {
    sql: stmts.join("\n\n"),
    rowCount: dataRows.length,
    colCount,
    summary: `${delimLabel} · ${typeInfo}`,
  };
}

export function convertInsertToCsv(params: {
  sql: string;
  outputTsv: boolean;
  includeHeader: boolean;
}): { csvText: string; rowCount: number; colCount: number; detectedTable: string | null } {
  const { sql, outputTsv, includeHeader } = params;
  let i = 0;
  const n = sql.length;
  let detectedTable: string | null = null;
  let columns: string[] = [];
  const rows: (string | null)[][] = [];

  const skipWs = () => {
    while (i < n) {
      if (/\s/.test(sql[i])) i++;
      else if (sql[i] === "-" && sql[i + 1] === "-") {
        while (i < n && sql[i] !== "\n") i++;
      } else if (sql[i] === "/" && sql[i + 1] === "*") {
        i += 2;
        while (i + 1 < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
        i = Math.min(n, i + 2);
      } else break;
    }
  };

  const readWord = (): string => {
    skipWs();
    const s = i;
    while (i < n && /[A-Za-z0-9_]/.test(sql[i])) i++;
    return sql.slice(s, i);
  };

  const readIdent = (): string => {
    skipWs();
    if (i >= n) return "";
    const c = sql[i];
    if (c === "`" || c === '"' || c === "[") {
      const close = c === "[" ? "]" : c;
      i++;
      let out = "";
      while (i < n) {
        if (sql[i] === close) {
          if (sql[i + 1] === close && close !== "]") {
            out += close;
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          out += sql[i++];
        }
      }
      return out;
    }
    const s = i;
    while (i < n && /[A-Za-z0-9_$]/.test(sql[i])) i++;
    return sql.slice(s, i);
  };

  const readSqlString = (): string => {
    i++; // skip opening '
    let out = "";
    while (i < n) {
      const c = sql[i];
      if (c === "\\" && i + 1 < n) {
        const nx = sql[i + 1];
        if (nx === "n") out += "\n";
        else if (nx === "r") out += "\r";
        else if (nx === "t") out += "\t";
        else out += nx;
        i += 2;
      } else if (c === "'") {
        if (sql[i + 1] === "'") {
          out += "'";
          i += 2;
        } else {
          i++;
          break;
        }
      } else {
        out += c;
        i++;
      }
    }
    return out;
  };

  while (i < n) {
    skipWs();
    if (i >= n) break;
    const w = readWord().toUpperCase();
    if (w !== "INSERT" && w !== "REPLACE") {
      if (sql[i] === "'") readSqlString();
      else i++;
      continue;
    }
    for (let g = 0; g < 5; g++) {
      const save = i;
      const m = readWord().toUpperCase();
      if (["IGNORE", "OR", "REPLACE", "INTO"].includes(m)) {
        if (m === "INTO") break;
      } else {
        i = save;
        break;
      }
    }
    const parts: string[] = [];
    while (i < n) {
      const p = readIdent();
      if (!p) break;
      parts.push(p);
      skipWs();
      if (sql[i] === ".") i++;
      else break;
    }
    if (!parts.length) continue;
    if (!detectedTable) detectedTable = parts.join(".");

    skipWs();
    const stmtCols: string[] = [];
    if (sql[i] === "(") {
      i++;
      while (i < n) {
        skipWs();
        if (sql[i] === ")") { i++; break; }
        const col = readIdent();
        if (col) stmtCols.push(col);
        skipWs();
        if (sql[i] === ",") i++;
        else if (sql[i] === ")") { i++; break; }
        else i++;
      }
    }
    if (columns.length === 0 && stmtCols.length > 0) columns = stmtCols;

    const vkw = readWord().toUpperCase();
    if (vkw !== "VALUES" && vkw !== "VALUE") continue;

    while (i < n) {
      skipWs();
      if (sql[i] !== "(") break;
      i++;
      const vals: (string | null)[] = [];
      while (i < n) {
        skipWs();
        if (sql[i] === ")") { i++; break; }
        if (sql[i] === "'") {
          vals.push(readSqlString());
        } else {
          const s = i;
          let depth = 0;
          while (i < n) {
            if (sql[i] === "'") { readSqlString(); continue; }
            if (sql[i] === "(") depth++;
            else if (sql[i] === ")") {
              if (depth === 0) break;
              depth--;
            } else if (sql[i] === "," && depth === 0) break;
            i++;
          }
          const raw = sql.slice(s, i).trim();
          vals.push(raw.toUpperCase() === "NULL" ? null : raw);
        }
        skipWs();
        if (sql[i] === ",") i++;
        else if (sql[i] === ")") { i++; break; }
        else break;
      }
      rows.push(vals);
      skipWs();
      if (sql[i] === ",") i++;
      else break;
    }
    while (i < n && sql[i] !== ";") {
      if (sql[i] === "'") readSqlString();
      else i++;
    }
    if (sql[i] === ";") i++;
  }

  if (rows.length === 0) {
    return { csvText: "", rowCount: 0, colCount: columns.length, detectedTable };
  }
  const colCount = Math.max(columns.length, ...rows.map((r) => r.length));
  while (columns.length < colCount) columns.push(`col_${columns.length + 1}`);
  const sep = outputTsv ? "\t" : ",";
  const esc = (v: string) => {
    if (outputTsv) return v.replace(/[\r\n\t]+/g, " ");
    if (/[",\r\n]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
    return v;
  };
  const lines: string[] = [];
  if (includeHeader) lines.push(columns.map(esc).join(sep));
  for (const r of rows) {
    lines.push(Array.from({ length: colCount }, (_, ci) => esc(r[ci] ?? "")).join(sep));
  }
  return { csvText: lines.join("\n"), rowCount: rows.length, colCount, detectedTable };
}
