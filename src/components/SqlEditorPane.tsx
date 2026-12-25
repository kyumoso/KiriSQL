import React, { useCallback, useEffect, useRef, useState } from "react";
import { padForInsert } from "../dropSql";
import { Annotation, Compartment, EditorState, StateEffect, StateField, type Extension } from "@codemirror/state";

/** タブ切替などで外から本文を差し替えた変更（ユーザーの編集ではないので onChange に流さない） */
const externalSync = Annotation.define<boolean>();
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  tooltips,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentLess,
  indentMore,
  indentWithTab,
  redo,
  redoDepth,
  selectAll,
  undo,
  undoDepth,
} from "@codemirror/commands";
import {
  defaultHighlightStyle,
  HighlightStyle,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import {
  acceptCompletion,
  autocompletion,
  completionKeymap,
  completionStatus,
  currentCompletions,
  moveCompletionSelection,
  snippet,
  snippetCompletion,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { MySQL, PostgreSQL, SQLite, sql } from "@codemirror/lang-sql";
import { tags } from "@lezer/highlight";
import { searchKeymap } from "@codemirror/search";
import type { ColumnMeta, DbEngine, EditorSettings, SqlErrorLocation, SqlSnippet, TableMeta } from "../types";
import { hasSnippetPlaceholders, snippetPreviewLine } from "../sqlSnippets";
import { computeFormatChange } from "../sqlEditorFormat";
import { SqlEditorContextMenu, type EditorMenuEntry } from "./SqlEditorContextMenu";

const setErrorEffect = StateEffect.define<SqlErrorLocation | null>();

const errorDecorationField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    if (tr.docChanged) return Decoration.none;
    for (const eff of tr.effects) {
      if (eff.is(setErrorEffect)) {
        const loc = eff.value;
        if (!loc) return Decoration.none;
        const docLen = tr.state.doc.length;
        const decos = [];
        const safeLineNo = Math.min(Math.max(1, loc.lineNumber), tr.state.doc.lines);
        const line = tr.state.doc.line(safeLineNo);
        decos.push(Decoration.line({ class: "cm-kiri-err-line" }).range(line.from));
        if (
          loc.tokenStart !== null &&
          loc.tokenEnd !== null &&
          loc.tokenStart >= 0 &&
          loc.tokenEnd > loc.tokenStart &&
          loc.tokenEnd <= docLen
        ) {
          decos.push(
            Decoration.mark({ class: "cm-kiri-err-token" }).range(
              loc.tokenStart,
              loc.tokenEnd
            )
          );
        }
        return Decoration.set(decos, true);
      }
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const kiriDarkHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: "#66adff", fontWeight: "600" },
  { tag: tags.string, color: "#f28b73" },
  { tag: tags.comment, color: "#6bc97a", fontStyle: "italic" },
  { tag: tags.number, color: "#e5c07b" },
  { tag: tags.operator, color: "#c8d0dc" },
]);

const kiriLightHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: "#0033d9", fontWeight: "600" },
  { tag: tags.string, color: "#a31515" },
  { tag: tags.comment, color: "#00801f", fontStyle: "italic" },
  { tag: tags.number, color: "#098658" },
]);

const SQL_KEYWORDS = [
  "SELECT", "DISTINCT", "FROM", "WHERE", "INNER JOIN", "LEFT JOIN", "RIGHT JOIN",
  "FULL OUTER JOIN", "CROSS JOIN", "ON", "USING", "AND", "OR", "NOT", "IN",
  "NOT IN", "EXISTS", "NOT EXISTS", "BETWEEN", "LIKE", "ILIKE", "IS NULL",
  "IS NOT NULL", "GROUP BY", "ORDER BY", "ASC", "DESC", "HAVING", "LIMIT",
  "OFFSET", "UNION", "UNION ALL", "WITH", "AS", "CASE", "WHEN", "THEN", "ELSE",
  "END", "INSERT INTO", "VALUES", "UPDATE", "SET", "DELETE FROM",
  "CREATE TABLE", "ALTER TABLE", "DROP TABLE", "TRUNCATE TABLE",
  "BEGIN", "COMMIT", "ROLLBACK", "EXPLAIN",
];

const SQL_SNIPPETS: { label: string; template: string; detail: string; type: string }[] = [
  { label: "COUNT(*)", template: "COUNT(*)", detail: "集計 · 行数カウント", type: "function" },
  { label: "SUM()", template: "SUM(${col})", detail: "集計 · 合計", type: "function" },
  { label: "AVG()", template: "AVG(${col})", detail: "集計 · 平均", type: "function" },
  { label: "MIN()", template: "MIN(${col})", detail: "集計 · 最小値", type: "function" },
  { label: "MAX()", template: "MAX(${col})", detail: "集計 · 最大値", type: "function" },
  { label: "COALESCE()", template: "COALESCE(${expr}, ${fallback})", detail: "NULL置換", type: "function" },
  { label: "IFNULL()", template: "IFNULL(${expr}, ${fallback})", detail: "NULL置換 (MySQL)", type: "function" },
  { label: "NULLIF()", template: "NULLIF(${a}, ${b})", detail: "一致時NULL", type: "function" },
  { label: "CONCAT()", template: "CONCAT(${a}, ${b})", detail: "文字列結合", type: "function" },
  { label: "SUBSTRING()", template: "SUBSTRING(${str}, ${pos}, ${len})", detail: "部分文字列", type: "function" },
  { label: "DATE_FORMAT()", template: "DATE_FORMAT(${col}, '%Y-%m-%d')", detail: "日付フォーマット (MySQL)", type: "function" },
  { label: "TO_CHAR()", template: "TO_CHAR(${col}, 'YYYY-MM-DD')", detail: "日付フォーマット (PG)", type: "function" },
  { label: "CAST()", template: "CAST(${expr} AS ${type})", detail: "型変換", type: "function" },
  { label: "NOW()", template: "NOW()", detail: "現在日時", type: "function" },
  { label: "CURRENT_TIMESTAMP", template: "CURRENT_TIMESTAMP", detail: "現在タイムスタンプ", type: "function" },
  { label: "CURRENT_DATE", template: "CURRENT_DATE", detail: "現在日付", type: "function" },
  { label: "ROW_NUMBER()", template: "ROW_NUMBER() OVER (PARTITION BY ${part} ORDER BY ${ord})", detail: "ウィンドウ関数", type: "function" },
  { label: "CASE WHEN", template: "CASE\n    WHEN ${cond} THEN ${val}\n    ELSE ${other}\nEND", detail: "条件分岐テンプレート", type: "snippet" },
  { label: "SELECT template", template: "SELECT\n    *\nFROM ${table}\nWHERE ${cond}\nLIMIT 200;", detail: "SELECT雛形", type: "snippet" },
  { label: "INSERT template", template: "INSERT INTO ${table} (${cols})\nVALUES (${vals});", detail: "INSERT雛形", type: "snippet" },
  { label: "UPDATE template", template: "UPDATE ${table}\nSET ${col} = ${val}\nWHERE ${cond};", detail: "UPDATE雛形", type: "snippet" },
];

const ALIAS_STOPWORDS = new Set([
  "where", "on", "using", "set", "inner", "left", "right", "full", "cross",
  "outer", "join", "group", "order", "having", "limit", "offset", "union",
  "values", "select", "from", "and", "or", "as", "into",
]);

interface ParsedTableRef {
  schema: string | null;
  tableName: string;
  alias: string | null;
  meta: TableMeta;
  qualifier: string; // alias if present, else tableName
}

function getCurrentStatementRange(docText: string, pos: number): { text: string; offset: number } {
  let start = 0;
  let end = docText.length;
  let quote: string | null = null;
  for (let i = 0; i < docText.length; i++) {
    const ch = docText[i];
    if (quote) {
      if (ch === "\\" && (quote === "'" || quote === '"') && i + 1 < docText.length) {
        i++;
        continue;
      }
      if (ch === quote) {
        if (docText[i + 1] === quote) {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if ((ch === "-" && docText[i + 1] === "-") || ch === "#") {
      while (i < docText.length && docText[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && docText[i + 1] === "*") {
      i += 2;
      while (i + 1 < docText.length && !(docText[i] === "*" && docText[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (ch === ";") {
      if (i < pos) start = i + 1;
      else {
        end = i;
        break;
      }
    }
  }
  return { text: docText.slice(start, end), offset: start };
}

function parseTableRefs(stmt: string, tableByName: Map<string, TableMeta>): ParsedTableRef[] {
  const refs: ParsedTableRef[] = [];
  const re =
    /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:([`"\w]+)\.)?([`"\w]+)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stmt)) !== null) {
    const sc = m[1] ? m[1].replace(/[`"]/g, "") : null;
    const rawTbl = m[2].replace(/[`"]/g, "");
    const meta =
      (sc ? tableByName.get(`${sc}.${rawTbl}`.toLowerCase()) : undefined) ??
      tableByName.get(rawTbl.toLowerCase());
    if (!meta) continue;
    let alias: string | null = null;
    if (m[3] && !ALIAS_STOPWORDS.has(m[3].toLowerCase())) {
      alias = m[3];
    }
    refs.push({
      schema: sc,
      tableName: meta.name,
      alias,
      meta,
      qualifier: alias ?? meta.name,
    });
  }
  return refs;
}

function fuzzyScore(query: string, primary: string, secondary?: string | null): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const p = primary.toLowerCase();
  if (p === q) return 120;
  if (p.startsWith(q)) return 95;
  // snake_case / word boundary initials match (e.g. "obn" -> "official_bank_name")
  const parts = p.split("_").filter(Boolean);
  if (parts.length > 1) {
    const initials = parts.map((s) => s[0]).join("");
    if (initials.startsWith(q)) return 85;
  }
  if (p.includes(q)) return 70;
  if (secondary) {
    const sec = secondary.toLowerCase();
    if (sec.startsWith(q)) return 80;
    if (sec.includes(q)) return 65;
  }
  // Subsequence match
  let qi = 0;
  for (let i = 0; i < p.length && qi < q.length; i++) {
    if (p[i] === q[qi]) qi++;
  }
  if (qi === q.length) return 40;
  return 0;
}

function suggestJoinConditions(
  joined: ParsedTableRef,
  priors: ParsedTableRef[]
): { expr: string; detail: string; boost: number }[] {
  const out: { expr: string; detail: string; boost: number }[] = [];
  const seen = new Set<string>();
  const add = (expr: string, detail: string, boost: number) => {
    if (seen.has(expr)) return;
    seen.add(expr);
    out.push({ expr, detail, boost });
  };

  for (const prev of priors) {
    if (prev.meta.name === joined.meta.name && prev.qualifier === joined.qualifier) continue;
    // 1. Direct FK from joined -> prev
    for (const fk of joined.meta.foreignKeys ?? []) {
      if (fk.targetTable.toLowerCase() === prev.meta.name.toLowerCase()) {
        add(
          `${joined.qualifier}.${fk.sourceColumn} = ${prev.qualifier}.${fk.targetColumn}`,
          `FK: ${joined.meta.name} -> ${prev.meta.name}`,
          100
        );
      }
    }
    // 2. Reverse FK from prev -> joined
    for (const fk of prev.meta.foreignKeys ?? []) {
      if (fk.targetTable.toLowerCase() === joined.meta.name.toLowerCase()) {
        add(
          `${joined.qualifier}.${fk.targetColumn} = ${prev.qualifier}.${fk.sourceColumn}`,
          `FK: ${prev.meta.name} -> ${joined.meta.name}`,
          100
        );
      }
    }
    // 3. Same-name PK/key columns (e.g. bank_code, company_id, user_id)
    const prevColMap = new Map<string, ColumnMeta>();
    for (const c of prev.meta.columns) prevColMap.set(c.name.toLowerCase(), c);
    for (const c of joined.meta.columns) {
      const low = c.name.toLowerCase();
      if (low === "created_at" || low === "updated_at" || low === "deleted_at" || low === "del_flg") {
        continue;
      }
      const match = prevColMap.get(low);
      if (match && (c.isPrimaryKey || match.isPrimaryKey || low.endsWith("_id") || low.endsWith("_code") || low.endsWith("_cd"))) {
        add(
          `${joined.qualifier}.${c.name} = ${prev.qualifier}.${match.name}`,
          `共通キー (${c.logicalComment || c.dataType})`,
          85
        );
      }
    }
  }
  return out;
}

function toggleSqlLineComment(view: EditorView): boolean {
  const { from, to } = view.state.selection.main;
  const startLine = view.state.doc.lineAt(from);
  const endLine = view.state.doc.lineAt(to);
  const lines: { from: number; to: number; text: string }[] = [];
  for (let n = startLine.number; n <= endLine.number; n++) {
    const ln = view.state.doc.line(n);
    lines.push({ from: ln.from, to: ln.to, text: ln.text });
  }
  const nonEmpty = lines.filter((l) => l.text.trim().length > 0);
  const allCommented =
    nonEmpty.length > 0 && nonEmpty.every((l) => l.text.trimStart().startsWith("--"));

  const changes = lines.map((l) => {
    if (allCommented) {
      const idx = l.text.indexOf("--");
      if (idx >= 0) {
        const removeLen = l.text.slice(idx, idx + 3) === "-- " ? 3 : 2;
        return { from: l.from + idx, to: l.from + idx + removeLen, insert: "" };
      }
      return { from: l.from, to: l.from, insert: "" };
    }
    return l.text.length > 0
      ? { from: l.from, to: l.from, insert: "-- " }
      : { from: l.from, to: l.from, insert: "" };
  });
  view.dispatch({ changes });
  return true;
}

/** 補完候補の説明欄に出す、スニペットの SQL 全文 */
function snippetInfo(sn: SqlSnippet) {
  return () => {
    const wrap = document.createElement("div");
    wrap.className = "kiri-snippet-info";
    if (sn.description) {
      const memo = document.createElement("div");
      memo.className = "kiri-snippet-info-memo";
      memo.textContent = sn.description;
      wrap.appendChild(memo);
    }
    const pre = document.createElement("pre");
    pre.textContent = sn.sql.length > 2000 ? `${sn.sql.slice(0, 2000)}\n…` : sn.sql;
    wrap.appendChild(pre);
    return wrap;
  };
}

/** ユーザーのスニペットを補完候補にする。`${…}` があれば Tab で移動できる入力欄として挿入 */
function userSnippetCompletion(sn: SqlSnippet): Completion {
  const base = {
    label: sn.name,
    type: "kiri-usersnippet",
    detail: sn.description ? `スニペット · ${sn.description}` : `スニペット · ${snippetPreviewLine(sn.sql)}`,
    info: snippetInfo(sn),
  };
  return hasSnippetPlaceholders(sn.sql) ? snippetCompletion(sn.sql, base) : { ...base, apply: sn.sql };
}

function buildKiriCompletionSource(
  tablesRef: React.MutableRefObject<TableMeta[]>,
  snippetsRef: React.MutableRefObject<SqlSnippet[]>
) {
  return (context: CompletionContext): CompletionResult | null => {
    try {
      const tables = tablesRef.current;
      const tableByName = new Map<string, TableMeta>();
      const tablesBySchema = new Map<string, TableMeta[]>();
      for (const t of tables) {
        tableByName.set(t.name.toLowerCase(), t);
        if (t.schema) {
          tableByName.set(`${t.schema}.${t.name}`.toLowerCase(), t);
          const list = tablesBySchema.get(t.schema.toLowerCase()) ?? [];
          list.push(t);
          tablesBySchema.set(t.schema.toLowerCase(), list);
        }
      }
      const docLen = context.state.doc.length;
      const winStart = Math.max(0, context.pos - 4000);
      const winEnd = Math.min(docLen, context.pos + 2000);
      const windowText = context.state.sliceDoc(winStart, winEnd);
      const localPos = context.pos - winStart;
      const { text: stmtText, offset: localStmtOffset } = getCurrentStatementRange(
        windowText,
        localPos
      );
      const relPos = Math.max(0, localPos - localStmtOffset);
      const beforeCursorInStmt = stmtText.slice(0, relPos);
      const refs = parseTableRefs(stmtText, tableByName);

    // 1. Dot-triggered completion: `alias.` / `table.` / `schema.` (triggers immediately on `.`)
    const dotMatch = context.matchBefore(/[A-Za-z0-9_`"]+\.[A-Za-z0-9_\u3040-\u30ff\u4e00-\u9fff]*/);
    if (dotMatch) {
      const dotIdx = dotMatch.text.indexOf(".");
      const prefix = dotMatch.text.slice(0, dotIdx).replace(/[`"]/g, "").toLowerCase();
      const typed = dotMatch.text.slice(dotIdx + 1);
      const from = dotMatch.from + dotIdx + 1;

      const refMatch = refs.find(
        (r) =>
          (r.alias && r.alias.toLowerCase() === prefix) ||
          r.tableName.toLowerCase() === prefix
      );
      const targetTbl = refMatch?.meta ?? tableByName.get(prefix);

      if (targetTbl) {
        const opts: (Completion & { _score: number })[] = [];
        for (const c of targetTbl.columns) {
          const sc = fuzzyScore(typed, c.name, c.logicalComment);
          if (typed && sc === 0) continue;
          const pkTag = c.isPrimaryKey ? "PK · " : "";
          opts.push({
            label: c.name,
            type: c.isPrimaryKey ? "constant" : "property",
            detail: `${pkTag}${[c.logicalComment, c.dataType].filter(Boolean).join(" · ")}`,
            _score: sc + (c.isPrimaryKey ? 20 : 10),
          });
        }
        if (!typed || "*".startsWith(typed)) {
          opts.push({
            label: "*",
            type: "keyword",
            detail: `${targetTbl.name} の全カラム`,
            _score: 5,
          });
        }
        if (!typed && targetTbl.columns.length > 0 && targetTbl.columns.length <= 40) {
          const qual = refMatch?.qualifier ?? targetTbl.name;
          const allCols = targetTbl.columns.map((c) => `${qual}.${c.name}`).join(",\n    ");
          opts.push({
            label: "(全カラム展開)",
            apply: (view, _comp, f, t) => {
              const replaceFrom = dotMatch.from;
              view.dispatch({
                changes: { from: replaceFrom, to: t, insert: allCols },
                selection: { anchor: replaceFrom + allCols.length },
              });
            },
            type: "snippet",
            detail: `${targetTbl.columns.length} カラムを展開`,
            _score: 4,
          });
        }
        opts.sort((a, b) => b._score - a._score);
        return {
          from,
          options: opts.map(({ _score, ...rest }) => rest),
          filter: false,
        };
      }

      const schemaTables = tablesBySchema.get(prefix);
      if (schemaTables) {
        const opts = schemaTables
          .map((t) => ({
            label: t.name,
            type: "class",
            detail: t.logicalComment ? `${t.logicalComment} (${t.tableType})` : t.tableType,
            _score: fuzzyScore(typed, t.name, t.logicalComment),
          }))
          .filter((o) => !typed || o._score > 0)
          .sort((a, b) => b._score - a._score);
        return {
          from,
          options: opts.map(({ _score, ...rest }) => rest),
          filter: false,
        };
      }
    }

    // Extract current word (supports ASCII identifiers + Japanese logical-name search!)
    const word = context.matchBefore(/[A-Za-z0-9_\u3040-\u30ff\u4e00-\u9fff]+/);
    const typed = word ? word.text : "";
    const from = word ? word.from : context.pos;
    const prefixBeforeWord = beforeCursorInStmt
      .slice(0, beforeCursorInStmt.length - typed.length)
      .trimEnd();

    // Determine SQL Clause Context
    const beforeWordRaw = beforeCursorInStmt.slice(0, beforeCursorInStmt.length - typed.length);
    const hasTrailingSpace = /\s$/.test(beforeWordRaw);
    const isTableClause = /\b(?:FROM|JOIN|INTO|UPDATE|TRUNCATE|TABLE)\s*$/i.test(prefixBeforeWord);
    const isJoinOnClause = /\bON\s*$/i.test(prefixBeforeWord) && /\bJOIN\b/i.test(prefixBeforeWord);
    const isAfterJoinTable =
      /\bJOIN\s+(?:[`"\w]+\.)?[`"\w]+(?:\s+(?:AS\s+)?[A-Za-z_][A-Za-z0-9_]*)?$/i.test(
        prefixBeforeWord
      ) && hasTrailingSpace;
    const isAfterSelectItem =
      /\bSELECT\b/i.test(prefixBeforeWord) &&
      !/\bFROM\b/i.test(prefixBeforeWord) &&
      /(?:\*|[A-Za-z0-9_`")\]])\s*$/.test(prefixBeforeWord) &&
      !/\b(?:SELECT|DISTINCT|AS|ALL|CASE|WHEN|THEN|ELSE|AND|OR|NOT)\s*$/i.test(prefixBeforeWord) &&
      hasTrailingSpace;
    const isAfterFromTable =
      /\bFROM\s+(?:[`"\w]+\.)?[`"\w]+(?:\s+(?:AS\s+)?[A-Za-z_][A-Za-z0-9_]*)?$/i.test(
        prefixBeforeWord
      ) && hasTrailingSpace;
    const isSelectStart = /\bSELECT(?:\s+DISTINCT)?\s*$/i.test(prefixBeforeWord);
    const isColumnClause =
      /\b(?:SELECT|DISTINCT|WHERE|AND|OR|HAVING|BY|SET)\s*$/i.test(prefixBeforeWord) ||
      /,\s*$/.test(prefixBeforeWord);
    const isAfterOperator = /(?:=|!=|<>|<=|>=|<|>|\bIS|\bIN\s*\()\s*$/i.test(prefixBeforeWord);

    // Auto-trigger immediately after SQL clauses (even with 0 chars typed!)
    const shouldAutoTriggerOnEmpty =
      !typed &&
      /\s$/.test(beforeCursorInStmt) &&
      (isTableClause ||
        isJoinOnClause ||
        isAfterJoinTable ||
        isAfterSelectItem ||
        isAfterFromTable ||
        isColumnClause ||
        isAfterOperator);

    if (!typed && !context.explicit && !shouldAutoTriggerOnEmpty) {
      return null;
    }

    const candidates: (Completion & { _score: number })[] = [];
    const seen = new Set<string>();
    const pushUnique = (key: string, score: number, item: Completion) => {
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ ...item, _score: score });
    };

    // Context 0a: Right after `SELECT * ` or `SELECT col ` -> prioritize `FROM`!
    if (isAfterSelectItem) {
      const nextClauses: { label: string; detail: string; base: number }[] = [
        { label: "FROM", detail: "対象テーブルを指定", base: 650 },
        { label: "AS", detail: "カラム別名を指定", base: 520 },
      ];
      for (const nc of nextClauses) {
        const sc = fuzzyScore(typed, nc.label);
        if (typed && sc === 0) continue;
        pushUnique(`kw:${nc.label}`, nc.base + sc, {
          label: nc.label,
          type: "keyword",
          detail: nc.detail,
        });
      }
    }

    // Context 0b: Right after `FROM table ` -> prioritize `WHERE`, `JOIN`, `ORDER BY`, `GROUP BY`, `LIMIT`
    if (isAfterFromTable) {
      const postFrom: { label: string; detail: string; base: number }[] = [
        { label: "WHERE", detail: "抽出条件", base: 620 },
        { label: "INNER JOIN", detail: "内部結合", base: 600 },
        { label: "LEFT JOIN", detail: "左外部結合", base: 595 },
        { label: "ORDER BY", detail: "並び替え", base: 580 },
        { label: "GROUP BY", detail: "グループ化", base: 570 },
        { label: "LIMIT", detail: "件数制限", base: 560 },
        { label: "AS", detail: "テーブル別名", base: 540 },
      ];
      for (const pf of postFrom) {
        const sc = fuzzyScore(typed, pf.label);
        if (typed && sc === 0) continue;
        pushUnique(`kw:${pf.label}`, pf.base + sc, {
          label: pf.label,
          type: "keyword",
          detail: pf.detail,
        });
      }
    }

    // Context 0c: Right after `SELECT ` -> include `*`
    if (isSelectStart && (!typed || "*".startsWith(typed))) {
      pushUnique("kw:*", 350, {
        label: "*",
        type: "keyword",
        detail: "全カラムを取得",
      });
    }

    // Context A: JOIN ... ON -> FK-aware join condition suggestions first!
    if ((isJoinOnClause || isAfterJoinTable) && refs.length >= 2) {
      const joined = refs[refs.length - 1];
      const priors = refs.slice(0, -1);
      for (const sug of suggestJoinConditions(joined, priors)) {
        const insertStr = isAfterJoinTable ? `ON ${sug.expr}` : sug.expr;
        const sc = typed ? fuzzyScore(typed, insertStr, sug.detail) : 100;
        if (!typed || sc > 0) {
          pushUnique(`join:${insertStr}`, 500 + sug.boost + sc, {
            label: insertStr,
            type: "interface",
            detail: sug.detail,
          });
        }
      }
    }

    // Context B: After FROM / JOIN / UPDATE / INTO -> Prioritize Tables & Schemas
    if (isTableClause) {
      for (const t of tables) {
        const sc = fuzzyScore(typed, t.name, t.logicalComment);
        if (typed && sc === 0) continue;
        pushUnique(`tbl:${t.schema}.${t.name}`, 300 + sc, {
          label: t.name,
          type: "class",
          detail: t.logicalComment ? `${t.logicalComment} (${t.schema})` : t.schema,
        });
      }
      for (const scName of tablesBySchema.keys()) {
        const sc = fuzzyScore(typed, scName);
        if (typed && sc === 0) continue;
        pushUnique(`sc:${scName}`, 240 + sc, {
          label: scName,
          type: "namespace",
          detail: "スキーマ",
        });
      }
    }

    // Context C: Columns of referenced tables (always high priority in SELECT/WHERE/ON/ORDER BY/GROUP BY/SET)
    if (refs.length > 0 && !isTableClause) {
      const multiRef = refs.length > 1;
      for (const r of refs) {
        // Also suggest alias/table qualifier itself (e.g. `a.` or `m_product.`)
        if (r.alias) {
          const alScore = fuzzyScore(typed, r.alias, r.meta.name);
          if (!typed || alScore > 0) {
            pushUnique(`al:${r.alias}`, 260 + alScore, {
              label: r.alias,
              type: "variable",
              detail: `エイリアス (${r.meta.name}${r.meta.logicalComment ? " · " + r.meta.logicalComment : ""})`,
            });
          }
        }
        for (const c of r.meta.columns) {
          const sc = fuzzyScore(typed, c.name, c.logicalComment);
          if (typed && sc === 0) continue;
          const label = multiRef ? `${r.qualifier}.${c.name}` : c.name;
          const pkTag = c.isPrimaryKey ? "PK · " : "";
          pushUnique(`col:${label.toLowerCase()}`, (isColumnClause || isJoinOnClause ? 320 : 250) + (c.isPrimaryKey ? 15 : 0) + sc, {
            label,
            type: c.isPrimaryKey ? "constant" : "property",
            detail: `${pkTag}${[c.logicalComment, `${r.meta.name}.${c.dataType}`].filter(Boolean).join(" · ")}`,
          });
        }
      }
    }

    // Context D: After comparison operator (`=`, `IS`, `IN (`) -> NULL / literals
    if (isAfterOperator) {
      for (const lit of ["NULL", "NOT NULL", "TRUE", "FALSE", "CURRENT_DATE", "CURRENT_TIMESTAMP"]) {
        const sc = fuzzyScore(typed, lit);
        if (typed && sc === 0) continue;
        pushUnique(`lit:${lit}`, 280 + sc, {
          label: lit,
          type: "keyword",
          detail: "リテラル",
        });
      }
    }

    // Context E: All tables (when typing outside FROM/JOIN or explicit)
    if (!isTableClause) {
      for (const t of tables) {
        const sc = fuzzyScore(typed, t.name, t.logicalComment);
        if (typed && sc === 0) continue;
        if (!typed && refs.length > 0 && isColumnClause) continue;
        pushUnique(`tbl:${t.name.toLowerCase()}`, 160 + sc, {
          label: t.name,
          type: "class",
          detail: t.logicalComment ? `${t.logicalComment} (${t.schema})` : t.schema,
        });
      }
    }

    // Context F0: ユーザーが保存した「よく使うSQL」（名前・メモであいまい検索。組み込みテンプレより上に出す）
    if (!isTableClause && !isAfterOperator) {
      for (const sn of snippetsRef.current) {
        const sc = fuzzyScore(typed, sn.name, sn.description);
        if (typed && sc === 0) continue;
        if (!typed && isColumnClause && refs.length > 0) continue;
        pushUnique(`us:${sn.id}`, 200 + sc, userSnippetCompletion(sn));
      }
    }

    // Context F: SQL Functions & Snippets
    if (!isTableClause) {
      for (const sn of SQL_SNIPPETS) {
        const sc = fuzzyScore(typed, sn.label, sn.detail);
        if (typed && sc === 0) continue;
        if (!typed && isColumnClause && refs.length > 0 && sn.type === "snippet") continue;
        pushUnique(`fn:${sn.label}`, 110 + sc, snippetCompletion(sn.template, {
          label: sn.label,
          type: sn.type,
          detail: sn.detail,
        }));
      }
    }

    // Context G: SQL Keywords
    if (!isTableClause || typed.length > 0) {
      for (const kw of SQL_KEYWORDS) {
        const sc = fuzzyScore(typed, kw);
        if (typed && sc === 0) continue;
        if (!typed && isTableClause) continue;
        pushUnique(`kw:${kw}`, 60 + sc, {
          label: kw,
          type: "keyword",
          detail: "SQL",
        });
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b._score - a._score);

    return {
      from,
      options: candidates.slice(0, 60).map(({ _score, ...rest }) => rest),
      filter: false,
    };
    } catch {
      return null;
    }
  };
}

/** ドラッグ中の名前を落とす位置（文書内の位置と、画面上の縦線の場所） */
export interface EditorDropPoint {
  pos: number;
  left: number;
  top: number;
  bottom: number;
}

export interface SqlEditorHandle {
  getSelection: () => { start: number; end: number };
  insertAtCursor: (text: string) => void;
  /** 画面上の座標に当たる文書の位置。エディターの外なら null */
  dropPointAt: (x: number, y: number) => EditorDropPoint | null;
  /** 指定した位置に差し込む（前後の単語とくっつくときは空白を足す） */
  insertAt: (pos: number, text: string) => void;
  /** スニペットを挿入（`${…}` は Tab で移動できる入力欄になる） */
  insertSnippet: (sql: string) => void;
  /** エディタの現在の全文 */
  getText: () => string;
  focus: () => void;
  undo: () => void;
  redo: () => void;
  toggleComment: () => void;
  indent: () => void;
  outdent: () => void;
  triggerCompletion: () => void;
  /** 選択範囲があればそこだけ、なければ全文を整形する。変化したら true */
  formatSql: (format: (sql: string) => string) => boolean;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
/** 右クリックメニューに出すショートカット表記 (例: "Mod-Enter" → ⌘↩ / Ctrl+Enter) */
function keyHint(key: string): string {
  const parts = key.split("-");
  if (IS_MAC) {
    const map: Record<string, string> = { Mod: "⌘", Shift: "⇧", Alt: "⌥", Enter: "↩" };
    return parts.map((p) => map[p] ?? p.toUpperCase()).join("");
  }
  return parts.map((p) => (p === "Mod" ? "Ctrl" : p.length === 1 ? p.toUpperCase() : p)).join("+");
}

interface EditorMenuState {
  x: number;
  y: number;
  hasSelection: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

const DEFAULT_EDITOR_SETTINGS: EditorSettings = { fontSize: 12.5, lineWrapping: false, tabSize: 2, showRuler: true };

/** 設定画面の「エディタ」欄（文字サイズ・折り返し・タブ幅）を CodeMirror の拡張にする */
function editorSettingsExtension(s: EditorSettings): Extension {
  const tab = Math.min(8, Math.max(1, Math.round(s.tabSize) || 2));
  const size = Math.min(28, Math.max(9, Number(s.fontSize) || 12.5));
  return [
    EditorView.theme({ "&": { fontSize: `${size}px` } }),
    EditorState.tabSize.of(tab),
    indentUnit.of(" ".repeat(tab)),
    s.lineWrapping ? EditorView.lineWrapping : [],
  ];
}

interface SqlEditorPaneProps {
  value: string;
  engine: DbEngine;
  tables: TableMeta[];
  dark: boolean;
  accentColor?: string;
  errorLocation: SqlErrorLocation | null;
  onChange: (next: string) => void;
  onExecute: () => void;
  onFormat?: () => void;
  onCursorChange: (line: number, col: number) => void;
  editorRef?: React.MutableRefObject<SqlEditorHandle | null>;
  /** 設定画面のエディタ設定 */
  editorSettings?: EditorSettings;
  /** よく使うSQL（補完候補に出す） */
  snippets?: SqlSnippet[];
}

const NO_SNIPPETS: SqlSnippet[] = [];

/**
 * 補完候補・ツールチップの置き場所。
 * CodeMirror が作る入れ物にはエディタのテーマ（height: 100%）も当たるため、body 直下に置くと
 * ページの高さが2画面分になり、画面全体が上へずれることがある。高さ 0 の要素の中に入れて防ぐ。
 */
function getTooltipHost(): HTMLElement {
  const id = "cm-tooltip-host";
  let host = document.getElementById(id);
  if (!host) {
    host = document.createElement("div");
    host.id = id;
    document.body.appendChild(host);
  }
  return host;
}

export const SqlEditorPane: React.FC<SqlEditorPaneProps> = ({
  value,
  engine,
  tables,
  dark,
  accentColor,
  errorLocation,
  onChange,
  onExecute,
  onFormat,
  onCursorChange,
  editorRef,
  editorSettings = DEFAULT_EDITOR_SETTINGS,
  snippets = NO_SNIPPETS,
}) => {
  const snippetsRef = useRef(snippets);
  snippetsRef.current = snippets;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const valueRef = useRef(value);
  const tablesRef = useRef(tables);
  const lastEmittedRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  const onExecuteRef = useRef(onExecute);
  const onFormatRef = useRef(onFormat);
  const onCursorRef = useRef(onCursorChange);
  const [menu, setMenu] = useState<EditorMenuState | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const settingsCompartment = useRef(new Compartment()).current;
  const editorSettingsRef = useRef(editorSettings);
  editorSettingsRef.current = editorSettings;
  valueRef.current = value;
  tablesRef.current = tables;
  onChangeRef.current = onChange;
  onExecuteRef.current = onExecute;
  onFormatRef.current = onFormat;
  onCursorRef.current = onCursorChange;

  useEffect(() => {
    if (!hostRef.current) return;
    const dialect =
      engine === "postgresql" ? PostgreSQL : engine === "sqlite" ? SQLite : MySQL;
    const kiriSource = buildKiriCompletionSource(tablesRef, snippetsRef);

    const runKeymap = keymap.of([
      {
        key: "Mod-Enter",
        run: () => {
          onExecuteRef.current();
          return true;
        },
      },
      {
        key: "F5",
        run: () => {
          onExecuteRef.current();
          return true;
        },
      },
      {
        key: "F9",
        run: () => {
          if (onFormatRef.current) {
            onFormatRef.current();
            return true;
          }
          return false;
        },
      },
      {
        key: "Mod-/",
        run: toggleSqlLineComment,
      },
      {
        key: "Ctrl-Space",
        run: startCompletion,
      },
      {
        key: "Alt-Escape",
        run: startCompletion,
      },
      {
        key: "Tab",
        run: (view) => {
          if (completionStatus(view.state) === "active") {
            const list = currentCompletions(view.state);
            if (list.length === 1) return acceptCompletion(view);
            return moveCompletionSelection(true)(view);
          }
          return false;
        },
      },
      {
        key: "Shift-Tab",
        run: (view) => {
          if (completionStatus(view.state) === "active") {
            return moveCompletionSelection(false)(view);
          }
          return false;
        },
      },
      ...completionKeymap,
      indentWithTab,
      ...defaultKeymap,
      ...historyKeymap,
      ...searchKeymap,
    ]);

    const state = EditorState.create({
      doc: valueRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        history(),
        tooltips({ parent: getTooltipHost() }),
        sql({ dialect, upperCaseKeywords: true }),
        autocompletion({
          activateOnTyping: true,
          activateOnTypingDelay: 40,
          maxRenderedOptions: 60,
          override: [kiriSource],
        }),
        syntaxHighlighting(dark ? kiriDarkHighlight : kiriLightHighlight),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        errorDecorationField,
        runKeymap,
        // 文字サイズ・折り返し・タブ幅（設定画面から変更。下の基本テーマには文字サイズを書かない）
        settingsCompartment.of(editorSettingsExtension(editorSettingsRef.current)),
        EditorView.domEventHandlers({
          contextmenu: (e, view) => {
            e.preventDefault();
            // 選択範囲の外を右クリックしたらカーソルをそこへ移す（選択範囲の中なら選択を残す）
            const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
            const sel = view.state.selection.main;
            if (pos !== null && (sel.empty || pos < sel.from || pos > sel.to)) {
              view.dispatch({ selection: { anchor: pos } });
            }
            view.focus();
            const st = view.state;
            setMenu({
              x: e.clientX,
              y: e.clientY,
              hasSelection: !st.selection.main.empty,
              canUndo: undoDepth(st) > 0,
              canRedo: redoDepth(st) > 0,
            });
            return true;
          },
          keydown: (e, view) => {
            if (e.ctrlKey && !e.metaKey && !e.altKey && (e.code === "Space" || e.key === " ")) {
              e.preventDefault();
              startCompletion(view);
              return true;
            }
            return false;
          },
        }),
        EditorView.updateListener.of((upd) => {
          if (upd.docChanged && !upd.transactions.some((t) => t.annotation(externalSync))) {
            const nextDoc = upd.state.doc.toString();
            lastEmittedRef.current = nextDoc;
            onChangeRef.current(nextDoc);
          }
          if (upd.selectionSet || upd.docChanged) {
            try {
              const head = upd.state.selection.main.head;
              const ln = upd.state.doc.lineAt(head);
              onCursorRef.current(ln.number, head - ln.from + 1);
            } catch {}
          }
        }),
        EditorView.theme(
          {
            "&": {
              height: "100%",
              fontFamily:
                'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace',
              backgroundColor: dark ? "#1c1f26" : "#ffffff",
              color: dark ? "#edf2fa" : "#1a1f28",
            },
            ".cm-content": {
              caretColor: dark ? "#ffffff" : "#0066cc",
            },
            ".cm-scroller": { overflow: "auto", fontFamily: "inherit" },
            ".cm-gutters": {
              backgroundColor: dark ? "#242630" : "#f2f3f6",
              color: dark ? "#9aa4b8" : "#5a6475",
              borderRight: `1px solid ${dark ? "#404759" : "#c9ced7"}`,
            },
            ".cm-activeLine": {
              backgroundColor: dark
                ? "rgba(255,255,255,0.035)"
                : "rgba(37,99,235,0.04)",
            },
            ".cm-activeLineGutter": {
              backgroundColor: dark
                ? "rgba(255,255,255,0.06)"
                : "rgba(37,99,235,0.08)",
            },
            ".cm-cursor, .cm-dropCursor": {
              borderLeft: `2px solid ${dark ? "#ffffff" : accentColor || "#0066cc"}`,
            },
            "&.cm-focused .cm-selectionBackground, ::selection": {
              backgroundColor: dark
                ? "rgba(59, 136, 232, 0.36)"
                : "rgba(0, 102, 204, 0.22)",
            },
          },
          { dark }
        ),
      ],
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;

    if (editorRef) {
      editorRef.current = {
        getSelection: () => {
          const sel = view.state.selection.main;
          return { start: sel.from, end: sel.to };
        },
        insertAtCursor: (text: string) => {
          const sel = view.state.selection.main;
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert: text },
            selection: { anchor: sel.from + text.length },
          });
          view.focus();
        },
        dropPointAt: (x, y) => {
          const box = view.scrollDOM.getBoundingClientRect();
          if (x < box.left || x > box.right || y < box.top || y > box.bottom) return null;
          // ダイアログなどが上に重なっているときは落とせない
          if (!view.dom.contains(document.elementFromPoint(x, y))) return null;
          const pos = view.posAtCoords({ x, y }, false);
          const c = view.coordsAtPos(pos);
          return c ? { pos, left: c.left, top: c.top, bottom: c.bottom } : null;
        },
        insertAt: (rawPos, text) => {
          const doc = view.state.doc;
          const pos = Math.min(rawPos, doc.length);
          const insert = padForInsert(text, doc.sliceString(pos - 1, pos), doc.sliceString(pos, pos + 1));
          view.dispatch({
            changes: { from: pos, insert },
            selection: { anchor: pos + insert.length },
            scrollIntoView: true,
            userEvent: "input.drop",
          });
          view.focus();
        },
        insertSnippet: (sqlText: string) => {
          const sel = view.state.selection.main;
          if (hasSnippetPlaceholders(sqlText)) {
            // `${…}` を Tab で順に移動できる入力欄として挿入
            snippet(sqlText)(view, null, sel.from, sel.to);
          } else {
            view.dispatch({
              changes: { from: sel.from, to: sel.to, insert: sqlText },
              selection: { anchor: sel.from + sqlText.length },
            });
          }
          view.focus();
        },
        getText: () => view.state.doc.toString(),
        focus: () => view.focus(),
        undo: () => {
          undo(view);
          view.focus();
        },
        redo: () => {
          redo(view);
          view.focus();
        },
        toggleComment: () => {
          toggleSqlLineComment(view);
          view.focus();
        },
        indent: () => {
          indentMore(view);
          view.focus();
        },
        outdent: () => {
          indentLess(view);
          view.focus();
        },
        triggerCompletion: () => {
          view.focus();
          startCompletion(view);
        },
        formatSql: (format) => {
          const sel = view.state.selection.main;
          const change = computeFormatChange(view.state.doc.toString(), sel.from, sel.to, format);
          if (!change) return false;
          view.dispatch({
            changes: change,
            // 選択範囲を整形したときは整形後の範囲を選択したままにする
            selection: sel.empty
              ? { anchor: Math.min(sel.head, change.insert.length) }
              : { anchor: change.from, head: change.from + change.insert.length },
            scrollIntoView: true,
            userEvent: "input.format",
          });
          view.focus();
          return true;
        },
      };
    }

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [engine, dark, accentColor]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: settingsCompartment.reconfigure(editorSettingsExtension(editorSettings)),
    });
  }, [editorSettings, settingsCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (lastEmittedRef.current === value) return;
    const cur = view.state.doc.toString();
    if (cur !== value) {
      lastEmittedRef.current = value;
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: value },
        annotations: externalSync.of(true),
      });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setErrorEffect.of(errorLocation) });
    if (errorLocation) {
      const safeLine = Math.min(
        Math.max(1, errorLocation.lineNumber),
        view.state.doc.lines
      );
      const pos = view.state.doc.line(safeLine).from;
      view.dispatch({
        effects: EditorView.scrollIntoView(pos, { y: "center" }),
      });
    }
  }, [errorLocation]);

  /** 右クリックメニューの項目。押された時点のエディタ状態で動かす */
  const buildMenuItems = (m: EditorMenuState): EditorMenuEntry[] => {
    const withView = (fn: (view: EditorView) => void) => () => {
      const view = viewRef.current;
      if (!view) return;
      fn(view);
      view.focus();
    };
    const selectedText = (view: EditorView) => {
      const sel = view.state.selection.main;
      return view.state.sliceDoc(sel.from, sel.to);
    };
    const replaceSelection = (view: EditorView, text: string, keepSelected: boolean) => {
      const sel = view.state.selection.main;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: text },
        selection: keepSelected
          ? { anchor: sel.from, head: sel.from + text.length }
          : { anchor: sel.from + text.length },
        scrollIntoView: true,
      });
    };
    return [
      {
        label: m.hasSelection ? "選択範囲を実行" : "実行",
        hint: keyHint("Mod-Enter"),
        run: () => onExecuteRef.current(),
      },
      null,
      {
        label: "切り取り",
        hint: keyHint("Mod-X"),
        disabled: !m.hasSelection,
        run: withView((view) => {
          const text = selectedText(view);
          void navigator.clipboard.writeText(text).then(
            () => replaceSelection(view, "", false),
            () => {}
          );
        }),
      },
      {
        label: "コピー",
        hint: keyHint("Mod-C"),
        disabled: !m.hasSelection,
        run: withView((view) => {
          void navigator.clipboard.writeText(selectedText(view)).catch(() => {});
        }),
      },
      {
        label: "貼り付け",
        hint: keyHint("Mod-V"),
        run: withView((view) => {
          void navigator.clipboard
            .readText()
            .then((txt) => {
              if (txt) replaceSelection(view, txt, false);
            })
            .catch(() => {});
        }),
      },
      {
        label: "すべて選択",
        hint: keyHint("Mod-A"),
        run: withView((view) => {
          selectAll(view);
        }),
      },
      null,
      {
        label: m.hasSelection ? "選択範囲を整形" : "SQL整形",
        hint: "F9",
        disabled: !onFormatRef.current,
        run: () => onFormatRef.current?.(),
      },
      {
        label: "コメントの切り替え",
        hint: keyHint("Mod-/"),
        run: withView((view) => {
          toggleSqlLineComment(view);
        }),
      },
      {
        label: "大文字に変換",
        disabled: !m.hasSelection,
        run: withView((view) => replaceSelection(view, selectedText(view).toUpperCase(), true)),
      },
      {
        label: "小文字に変換",
        disabled: !m.hasSelection,
        run: withView((view) => replaceSelection(view, selectedText(view).toLowerCase(), true)),
      },
      null,
      {
        label: "元に戻す",
        hint: keyHint("Mod-Z"),
        disabled: !m.canUndo,
        run: withView((view) => {
          undo(view);
        }),
      },
      {
        label: "やり直し",
        hint: keyHint(IS_MAC ? "Shift-Mod-Z" : "Mod-Y"),
        disabled: !m.canRedo,
        run: withView((view) => {
          redo(view);
        }),
      },
    ];
  };

  const showRuler = editorSettings.showRuler !== false;

  return (
    <div className="sql-editor-wrapper">
      {showRuler && <ColumnRuler viewRef={viewRef} editorSettings={editorSettings} />}
      <div
        className="sql-editor-host"
        style={{
          borderTop: accentColor ? `2px solid ${accentColor}` : undefined,
        }}
        ref={hostRef}
      />
      {menu && (
        <SqlEditorContextMenu x={menu.x} y={menu.y} items={buildMenuItems(menu)} onClose={closeMenu} />
      )}
    </div>
  );
};

/** 桁数ルーラーの文字列（"....+....10...+....20" のように 10 桁ごとに数字） */
function rulerText(cols: number): string {
  let out = "";
  for (let c = 1; c <= cols; c++) {
    if (c % 10 === 0) {
      const n = String(c);
      out = out.slice(0, out.length - (n.length - 1)) + n;
    } else out += c % 5 === 0 ? "+" : ".";
  }
  return out;
}

/**
 * エディタ上の桁数ルーラー。エディタと同じ文字サイズ・書体で描き、本文の 1 桁目に揃えて
 * 横スクロールにも付いていく。
 */
function ColumnRuler({
  viewRef,
  editorSettings,
}: {
  viewRef: React.MutableRefObject<EditorView | null>;
  editorSettings: EditorSettings;
}) {
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  const [offset, setOffset] = useState(42);
  const size = Math.min(28, Math.max(9, Number(editorSettings.fontSize) || 12.5));

  useEffect(() => {
    let raf = 0;
    let scroller: HTMLElement | null = null;
    const sync = () => {
      if (textRef.current && scroller) textRef.current.style.transform = `translateX(${-scroller.scrollLeft}px)`;
    };
    const measure = () => {
      const view = viewRef.current;
      const ruler = rulerRef.current;
      if (!view || !ruler) {
        raf = requestAnimationFrame(measure);
        return;
      }
      if (scroller !== view.scrollDOM) {
        scroller?.removeEventListener("scroll", sync);
        scroller = view.scrollDOM;
        scroller.addEventListener("scroll", sync, { passive: true });
      }
      const line = view.contentDOM.querySelector(".cm-line") as HTMLElement | null;
      const pad = line ? parseFloat(getComputedStyle(line).paddingLeft) || 0 : 0;
      const left = view.contentDOM.getBoundingClientRect().left + pad + scroller.scrollLeft;
      setOffset(Math.max(0, Math.round(left - ruler.getBoundingClientRect().left)));
      sync();
    };
    raf = requestAnimationFrame(measure);
    // 行数が増えて行番号の幅が変わったときも揃え直す
    const gutters = viewRef.current?.dom.querySelector(".cm-gutters");
    const ro = gutters ? new ResizeObserver(() => measure()) : null;
    if (gutters && ro) ro.observe(gutters);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      scroller?.removeEventListener("scroll", sync);
    };
  }, [viewRef, size]);

  return (
    <div className="sql-column-ruler" ref={rulerRef} style={{ paddingLeft: offset }}>
      <div className="sql-column-ruler-text" ref={textRef} style={{ fontSize: `${size}px` }}>
        {rulerText(240)}
      </div>
    </div>
  );
}
