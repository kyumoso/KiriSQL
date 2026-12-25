import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Code2, Copy, History, RefreshCw, Search, X } from "lucide-react";
import {
  loadWhereHistory,
  pushWhereHistory,
  removeWhereHistory,
  whereHistoryKey,
} from "../whereHistory";
import {
  addRowsToValueCache,
  detectValueContext,
  escapeSqlString,
  valueCandidates,
  type ValueCache,
} from "../whereValues";
import { columnKind } from "../columnTypes";
import { openQuoteIndex } from "../whereValues";
import { api } from "../api";
import { ResultPane } from "./ResultPane";
import type { BatchStatementItem, DbEngine, IndexMeta, TableMeta, TriggerMeta } from "../types";

interface TableEditorPaneProps {
  profileId: string;
  connectionName?: string;
  engine: DbEngine;
  activeSchema: string;
  isReadOnly: boolean;
  table: TableMeta;
  allTables: TableMeta[];
  indexes?: IndexMeta[];
  triggers?: TriggerMeta[];
  columnLogicalMap: Record<string, string>;
  onToast: (msg: string) => void;
  onOpenSqlInNewTab: (sql: string) => void;
  onOpenRelatedTable: (tableName: string) => void;
  onOpenRelatedRows: (table: TableMeta, where: string) => void;
  /** 開いたときの WHERE 条件。seq が変わるたびに適用する */
  initialFilter?: { where: string; seq: number };
}

const LIMIT_OPTIONS = [
  { label: "200件", value: 200 },
  { label: "500件", value: 500 },
  { label: "1,000件", value: 1000 },
  { label: "5,000件", value: 5000 },
  { label: "全件", value: 0 },
];

type WhereCandidate = {
  label: string;
  detail: string;
  kind: "pk" | "col" | "kw" | "val" | "his";
  score: number;
};

const WHERE_HEIGHT_KEY = "kirisql.whereInputHeight";
const WHERE_MIN_HEIGHT = 22;
const WHERE_MAX_HEIGHT = 240;
const WHERE_AUTO_MAX_HEIGHT = 160;

const WHERE_OPERATORS = [
  { label: "AND ", detail: "論理積 (条件追加)", kind: "kw" },
  { label: "OR ", detail: "論理和 (いずれか一致)", kind: "kw" },
  { label: "IS NULL", detail: "NULL判定", kind: "kw" },
  { label: "IS NOT NULL", detail: "非NULL判定", kind: "kw" },
  { label: "IN ()", detail: "複数値一致", kind: "kw" },
  { label: "LIKE '%%'", detail: "部分一致検索", kind: "kw" },
  { label: "BETWEEN ", detail: "範囲指定", kind: "kw" },
  { label: "ORDER BY ", detail: "並び順指定", kind: "kw" },
];

export const TableEditorPane: React.FC<TableEditorPaneProps> = ({
  profileId,
  connectionName,
  engine,
  activeSchema,
  isReadOnly,
  table,
  allTables,
  indexes = [],
  triggers = [],
  columnLogicalMap,
  onToast,
  onOpenSqlInNewTab,
  onOpenRelatedTable,
  onOpenRelatedRows,
  initialFilter,
}) => {
  const [subTab, setSubTab] = useState<"data" | "cols" | "idx" | "fk" | "revfk" | "trg" | "ddl">("data");
  const [whereClause, setWhereClause] = useState<string>("");
  const [limitVal, setLimitVal] = useState<number>(200);
  const [markerQuery, setMarkerQuery] = useState<string>("");
  const [batch, setBatch] = useState<BatchStatementItem[]>([]);
  const [totalMs, setTotalMs] = useState<number>(0);
  const [ddlText, setDdlText] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);

  // WHERE clause autocomplete state
  const [whereAcOpen, setWhereAcOpen] = useState<boolean>(false);
  const [whereAcIdx, setWhereAcIdx] = useState<number>(0);
  // Ctrl+Space で明示的に開いたときだけ、単語を打っていなくても候補を出す
  const [whereAcForced, setWhereAcForced] = useState<boolean>(false);
  const whereInputRef = useRef<HTMLTextAreaElement | null>(null);
  // WHERE 欄の高さ。右下をドラッグして伸ばした高さを覚える（中身が増えたら自動で伸びる）
  const [whereManualHeight, setWhereManualHeight] = useState<number>(() => {
    const v = Number(localStorage.getItem(WHERE_HEIGHT_KEY));
    return Number.isFinite(v) && v >= WHERE_MIN_HEIGHT ? Math.min(v, WHERE_MAX_HEIGHT) : WHERE_MIN_HEIGHT;
  });
  const whereAppliedHeightRef = useRef<number>(WHERE_MIN_HEIGHT);
  // 取得済みデータの列ごとの値（値の補完に使う。テーブルを切り替えたら捨てる）
  const valueCacheRef = useRef<ValueCache>(new Map());
  const [valueCacheVer, setValueCacheVer] = useState<number>(0);
  // WHERE 条件の履歴（テーブルごと）
  const historyKey = whereHistoryKey(profileId, table.schema, table.name);
  const [whereHistory, setWhereHistory] = useState<string[]>(() => loadWhereHistory(historyKey));
  const [historyOpen, setHistoryOpen] = useState<boolean>(false);

  const tableRef = useMemo(() => {
    if (table.schema && table.schema !== "main" && table.schema !== activeSchema) {
      return `${table.schema}.${table.name}`;
    }
    return table.name;
  }, [table, activeSchema]);

  const pkColumns = useMemo(
    () => table.columns.filter((c) => c.isPrimaryKey).map((c) => c.name),
    [table]
  );
  const nnColumns = useMemo(
    () => table.columns.filter((c) => !c.isPrimaryKey && !c.isNullable).map((c) => c.name),
    [table]
  );

  const reverseFks = useMemo(() => {
    const out: {
      constraint: string;
      childTable: string;
      childCol: string;
      parentCol: string;
    }[] = [];
    for (const other of allTables) {
      for (const fk of other.foreignKeys) {
        if (
          fk.targetTable.toLowerCase() === table.name.toLowerCase() ||
          fk.targetTable.toLowerCase() === `${table.schema}.${table.name}`.toLowerCase()
        ) {
          out.push({
            constraint: fk.constraintName,
            childTable: other.schema ? `${other.schema}.${other.name}` : other.name,
            childCol: fk.sourceColumn,
            parentCol: fk.targetColumn,
          });
        }
      }
    }
    return out;
  }, [allTables, table]);

  const buildSelectSql = (overrideWhere?: string, overrideLimit?: number) => {
    const w = (overrideWhere !== undefined ? overrideWhere : whereClause).trim();
    const lim = overrideLimit !== undefined ? overrideLimit : limitVal;
    let q = `SELECT * FROM ${tableRef}`;
    if (w) {
      if (/^ORDER\s+BY\b/i.test(w)) q += ` ${w}`;
      else q += ` WHERE ${w}`;
    }
    // 複数行・行コメント (-- / #) があっても LIMIT が消えないよう改行してから付ける
    if (lim > 0) q += `${w && /\n|--|#/.test(w) ? "\n" : " "}LIMIT ${lim}`;
    return q + ";";
  };

  const hasUnquotedSemicolon = (s: string): boolean => {
    let quote: string | null = null;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) {
        if (ch === "\\" && i + 1 < s.length) {
          i++;
          continue;
        }
        if (ch === quote) {
          if (s[i + 1] === quote) {
            i++;
          } else {
            quote = null;
          }
        }
      } else if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
      } else if (ch === ";") {
        return true;
      }
    }
    return false;
  };

  const loadData = async (overrideWhere?: string, overrideLimit?: number) => {
    const w = (overrideWhere !== undefined ? overrideWhere : whereClause).trim();
    if (w && hasUnquotedSemicolon(w)) {
      onToast("WHERE 条件にセミコロン (;) を含む複文は指定できません。");
      return;
    }
    setLoading(true);
    try {
      const q = buildSelectSql(overrideWhere, overrideLimit);
      const res = await api.executeSqlBatch({
        profileId,
        tabId: `table-${table.schema}.${table.name}`,
        fullText: q,
        selectedStart: null,
        selectedEnd: null,
        mode: "caret",
        stopOnError: true,
      });
      const items = res.items.map((it) => {
        if (!it.result.isError && it.result.columns.length === 0 && table.columns.length > 0) {
          return {
            ...it,
            result: {
              ...it.result,
              columns: table.columns.map((c) => c.name),
            },
          };
        }
        return it;
      });
      setBatch(items);
      setTotalMs(res.totalMs);
      const first = items[0]?.result;
      if (first && !first.isError) {
        addRowsToValueCache(valueCacheRef.current, first.columns, first.rows);
        setValueCacheVer((v) => v + 1);
        if (w) setWhereHistory(pushWhereHistory(historyKey, w));
      }
    } catch (e) {
      onToast(`テーブル読込エラー: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const tabKey = `table-${table.schema}.${table.name}`;
    const where = initialFilter?.where ?? "";
    if (where) setSubTab("data");
    setWhereClause(where);
    setMarkerQuery("");
    valueCacheRef.current = new Map();
    setWhereHistory(loadWhereHistory(whereHistoryKey(profileId, table.schema, table.name)));
    setHistoryOpen(false);
    loadData(where, limitVal);
    api
      .fetchTableDdl(profileId, table.schema, table.name)
      .then((d) => setDdlText(d))
      .catch(() => setDdlText(""));
    return () => {
      api.closeTabConnection(profileId, tabKey).catch(() => {});
    };
  }, [profileId, table.schema, table.name, initialFilter?.seq]);

  // 中身の行数に合わせて高さを決める（ドラッグで伸ばした高さより低くはしない）
  useLayoutEffect(() => {
    const el = whereInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const content = Math.min(el.scrollHeight + 2, WHERE_AUTO_MAX_HEIGHT);
    const h = Math.min(Math.max(whereManualHeight, content, WHERE_MIN_HEIGHT), WHERE_MAX_HEIGHT);
    el.style.height = `${h}px`;
    whereAppliedHeightRef.current = h;
  }, [whereClause, whereManualHeight, subTab]);

  const rememberWhereResize = () => {
    const el = whereInputRef.current;
    if (!el) return;
    const h = Math.round(el.getBoundingClientRect().height);
    if (Math.abs(h - whereAppliedHeightRef.current) < 2) return;
    const next = Math.min(Math.max(h, WHERE_MIN_HEIGHT), WHERE_MAX_HEIGHT);
    setWhereManualHeight(next);
    try {
      localStorage.setItem(WHERE_HEIGHT_KEY, String(next));
    } catch {
      /* 保存できなくても動作には影響しない */
    }
  };

  // Compute WHERE autocomplete candidates from current token
  const whereTokenInfo = useMemo(() => {
    const pos = whereInputRef.current?.selectionStart ?? whereClause.length;
    const before = whereClause.slice(0, pos);
    const m = /[A-Za-z0-9_\u3040-\u30ff\u4e00-\u9fff]*$/.exec(before);
    const token = m ? m[0] : "";
    const tokenStart = pos - token.length;
    const beforeToken = before.slice(0, tokenStart).trimEnd();
    const afterColName =
      /[A-Za-z0-9_`"]$/.test(beforeToken) &&
      !/\b(?:AND|OR|WHERE|NOT|BY)\s*$/i.test(beforeToken);
    // カーソルが文字列リテラル ('...') の中にあるか
    const inQuote = openQuoteIndex(before) >= 0;
    // 「列 = 」「列 IN (」の後ろなら、その列の値を候補に出す
    const valueCtx = detectValueContext(
      before,
      token,
      tokenStart,
      table.columns.map((c) => c.name)
    );
    return { pos, token, tokenStart, afterColName, inQuote, valueCtx };
  }, [whereClause, table.columns]);

  const whereCandidates = useMemo(() => {
    const q = whereTokenInfo.token.toLowerCase();
    const items: WhereCandidate[] = [];

    const vc = whereTokenInfo.valueCtx;
    if (vc) {
      for (const { value, count } of valueCandidates(valueCacheRef.current, vc.column, vc.partial)) {
        items.push({ label: value, detail: `取得済み ${count.toLocaleString("ja-JP")}件`, kind: "val", score: 0 });
      }
      return items;
    }
    if (whereTokenInfo.inQuote) return items;

    for (const c of table.columns) {
      const nameLow = c.name.toLowerCase();
      const lgLow = (c.logicalComment ?? "").toLowerCase();
      const initials = nameLow
        .split("_")
        .filter(Boolean)
        .map((s) => s[0])
        .join("");
      let score = 0;
      if (!q) score = whereTokenInfo.afterColName ? 20 : 100;
      else if (nameLow.startsWith(q)) score = 120;
      else if (initials.startsWith(q)) score = 105;
      else if (nameLow.includes(q) || lgLow.includes(q)) score = 85;
      if (score > 0) {
        items.push({
          label: c.name,
          detail: `${c.isPrimaryKey ? "PK · " : ""}${[c.logicalComment, c.dataType]
            .filter(Boolean)
            .join(" · ")}`,
          kind: c.isPrimaryKey ? "pk" : "col",
          score: score + (c.isPrimaryKey ? 15 : 0),
        });
      }
    }

    for (const op of WHERE_OPERATORS) {
      const low = op.label.toLowerCase();
      let score = 0;
      if (!q) score = whereTokenInfo.afterColName ? 130 : 30;
      else if (low.startsWith(q)) score = 95;
      else if (low.includes(q)) score = 60;
      if (score > 0) {
        items.push({
          label: op.label,
          detail: op.detail,
          kind: "kw",
          score,
        });
      }
    }

    items.sort((a, b) => b.score - a.score);
    return items.slice(0, 24);
  }, [table.columns, whereTokenInfo, valueCacheVer]);

  // 候補を出すのは「単語を打っている途中」か Ctrl+Space で開いたときだけ。
  // 文字列の中・空白や記号の直後・候補と完全一致した単語では閉じるので、
  // 条件を書き終えて Enter を押せばそのまま再読込される。
  const whereAcVisible = (() => {
    if (!whereAcOpen || whereCandidates.length === 0) return false;
    if (whereAcForced) return true;
    const { token, inQuote, valueCtx } = whereTokenInfo;
    // 値の候補は「列 = 」の直後から出す（打ち終えた値と完全一致したら閉じる）
    if (valueCtx) return !whereCandidates.some((c) => c.label === valueCtx.partial);
    if (!token || inQuote) return false;
    const low = token.toLowerCase();
    if (whereCandidates.some((c) => c.label.trim().toLowerCase() === low)) return false;
    return true;
  })();

  const popupItems: WhereCandidate[] = historyOpen
    ? whereHistory.map((h) => ({ label: h, detail: "", kind: "his" as const, score: 0 }))
    : whereAcVisible
      ? whereCandidates
      : [];

  const closePopup = () => {
    setWhereAcOpen(false);
    setWhereAcForced(false);
    setHistoryOpen(false);
  };

  const applyHistory = (cond: string) => {
    setWhereClause(cond);
    closePopup();
    loadData(cond);
  };

  const applyValueCandidate = (value: string) => {
    const vc = whereTokenInfo.valueCtx;
    if (!vc) return;
    const input = whereInputRef.current;
    const pos = input?.selectionStart ?? whereClause.length;
    let text: string;
    let end = pos;
    if (vc.quoted) {
      text = escapeSqlString(value) + "'";
      if (whereClause[pos] === "'") end = pos + 1;
    } else {
      const col = table.columns.find((c) => c.name === vc.column);
      const numeric = columnKind(col?.dataType) === "numeric" && /^-?\d+(\.\d+)?$/.test(value);
      text = numeric ? value : `'${escapeSqlString(value)}'`;
    }
    const nextText = whereClause.slice(0, vc.start) + text + whereClause.slice(end);
    setWhereClause(nextText);
    closePopup();
    setWhereAcIdx(0);
    window.requestAnimationFrame(() => {
      if (input) {
        const nextPos = vc.start + text.length;
        input.focus();
        input.setSelectionRange(nextPos, nextPos);
      }
    });
  };

  const applyPopupItem = (cand: WhereCandidate) => {
    if (cand.kind === "his") applyHistory(cand.label);
    else if (cand.kind === "val") applyValueCandidate(cand.label);
    else applyWhereCandidate(cand);
  };

  const applyWhereCandidate = (cand: { label: string }) => {
    const input = whereInputRef.current;
    const pos = input?.selectionStart ?? whereClause.length;
    const before = whereClause.slice(0, pos);
    const m = /[A-Za-z0-9_\u3040-\u30ff\u4e00-\u9fff]*$/.exec(before);
    const tokLen = m ? m[0].length : 0;
    const start = pos - tokLen;
    const nextText =
      whereClause.slice(0, start) + cand.label + whereClause.slice(pos);
    setWhereClause(nextText);
    setWhereAcOpen(false);
    setWhereAcForced(false);
    setWhereAcIdx(0);
    window.requestAnimationFrame(() => {
      if (input) {
        const nextPos = start + cand.label.length;
        input.focus();
        input.setSelectionRange(nextPos, nextPos);
      }
    });
  };

  return (
    <div className="table-editor-pane">
      {/* A5M2 Sub-Tab Bar (left raised tabs, right table title + logical name) */}
      <div className="table-editor-header">
        <div className="te-subtabs">
          <button className={subTab === "data" ? "active" : ""} onClick={() => setSubTab("data")}>
            データ
          </button>
          <button className={subTab === "cols" ? "active" : ""} onClick={() => setSubTab("cols")}>
            カラム ({table.columns.length})
          </button>
          <button className={subTab === "idx" ? "active" : ""} onClick={() => setSubTab("idx")}>
            インデックス ({indexes.length})
          </button>
          <button className={subTab === "fk" ? "active" : ""} onClick={() => setSubTab("fk")}>
            外部キー ({table.foreignKeys.length})
          </button>
          <button className={subTab === "revfk" ? "active" : ""} onClick={() => setSubTab("revfk")}>
            外部キー(PK側) ({reverseFks.length})
          </button>
          <button className={subTab === "trg" ? "active" : ""} onClick={() => setSubTab("trg")}>
            トリガー ({triggers.length})
          </button>
          <button className={subTab === "ddl" ? "active" : ""} onClick={() => setSubTab("ddl")}>
            ソース (DDL)
          </button>
        </div>
        <div className="te-title">
          <strong>
            {table.schema ? `${table.schema}.` : ""}
            {table.name}
          </strong>
          {table.logicalComment && <span className="te-logic">{table.logicalComment}</span>}
        </div>
      </div>

      {subTab === "data" && (
        <div className="te-data-body">
          {/* Authentic A5M2 Table Editor Control Bar */}
          <div className="te-filter-bar te-filter-bar-where">
            <button
              className="icon-mini-btn"
              title="再読込 — 現在のWHEREフィルタ・件数上限で再取得"
              disabled={loading}
              onClick={() => loadData()}
            >
              <RefreshCw size={14} className="ico-blue" />
            </button>

            <span className="te-where-badge">WHERE</span>
            <div className="te-where-ac-wrap">
              <textarea
                ref={whereInputRef}
                className="te-where-input"
                rows={1}
                spellCheck={false}
                value={whereClause}
                onMouseUp={rememberWhereResize}
                onChange={(e) => {
                  setWhereClause(e.target.value);
                  setWhereAcOpen(true);
                  setWhereAcForced(false);
                  setHistoryOpen(false);
                  setWhereAcIdx(0);
                }}
                onBlur={() => {
                  window.setTimeout(closePopup, 140);
                }}
                placeholder="条件を入力 (Ctrl+Spaceで候補 · ↓で履歴 · Enterで再読込 · Shift+Enterで改行)"
                onKeyDown={(e) => {
                  // 日本語入力の変換確定の Enter では何もしない
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if ((e.ctrlKey && e.code === "Space") || (e.altKey && e.key === "Escape")) {
                    e.preventDefault();
                    setHistoryOpen(false);
                    setWhereAcOpen(true);
                    setWhereAcForced(true);
                    setWhereAcIdx(0);
                    return;
                  }
                  const n = popupItems.length;
                  if (n > 0) {
                    if (e.key === "Tab" && !historyOpen) {
                      e.preventDefault();
                      setWhereAcIdx((idx) => (e.shiftKey ? (idx - 1 + n) % n : (idx + 1) % n));
                      return;
                    }
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setWhereAcIdx((idx) => (idx + 1) % n);
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setWhereAcIdx((idx) => (idx - 1 + n) % n);
                      return;
                    }
                    if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
                      e.preventDefault();
                      applyPopupItem(popupItems[whereAcIdx] ?? popupItems[0]);
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      closePopup();
                      return;
                    }
                  } else if (e.key === "ArrowDown" && !whereClause.trim() && whereHistory.length > 0) {
                    // 空欄で ↓ → 履歴を開く
                    e.preventDefault();
                    setHistoryOpen(true);
                    setWhereAcIdx(0);
                    return;
                  }
                  // Shift+Enter は改行。Enter / ⌘Enter / Ctrl+Enter で再読込
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    closePopup();
                    loadData();
                  }
                }}
              />
              {whereClause && (
                <button
                  type="button"
                  className="te-where-clear"
                  title="WHERE条件をクリア"
                  onClick={() => {
                    setWhereClause("");
                    closePopup();
                    loadData("", limitVal);
                  }}
                >
                  <X size={12} />
                </button>
              )}
              {popupItems.length > 0 && (
                <div className="te-where-popup">
                  {historyOpen && <div className="te-where-popup-head">このテーブルのWHERE履歴</div>}
                  {popupItems.map((cand, idx) => (
                    <button
                      key={`${cand.kind}:${cand.label}`}
                      type="button"
                      className={`te-where-opt ${idx === whereAcIdx ? "active" : ""}`}
                      title={cand.kind === "his" ? cand.label : undefined}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyPopupItem(cand);
                      }}
                    >
                      <span className="te-where-opt-left">
                        <span className={`te-ac-tag tag-${cand.kind}`}>
                          {cand.kind === "pk"
                            ? "PK"
                            : cand.kind === "col"
                              ? "COL"
                              : cand.kind === "val"
                                ? "値"
                                : cand.kind === "his"
                                  ? "履歴"
                                  : "SQL"}
                        </span>
                        <span className="te-where-opt-label">{cand.label}</span>
                      </span>
                      {cand.kind === "his" ? (
                        <span
                          className="te-where-opt-del"
                          title="履歴から削除"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const next = removeWhereHistory(historyKey, cand.label);
                            setWhereHistory(next);
                            if (next.length === 0) setHistoryOpen(false);
                            setWhereAcIdx((i) => Math.min(i, Math.max(0, next.length - 1)));
                          }}
                        >
                          <X size={11} />
                        </span>
                      ) : (
                        <span className="te-where-opt-detail">{cand.detail}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              className={`icon-mini-btn te-where-hist-btn ${historyOpen ? "active" : ""}`}
              title={whereHistory.length ? "WHERE条件の履歴（このテーブル）" : "WHERE条件の履歴はまだありません"}
              disabled={whereHistory.length === 0}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setWhereAcOpen(false);
                setWhereAcForced(false);
                setHistoryOpen((o) => !o);
                setWhereAcIdx(0);
                whereInputRef.current?.focus();
              }}
            >
              <History size={14} className="ico-slate" />
            </button>

            <select
              className="te-limit-select"
              value={limitVal}
              title="取得件数上限"
              onChange={(e) => {
                const nextLim = Number(e.target.value);
                setLimitVal(nextLim);
                loadData(whereClause, nextLim);
              }}
            >
              {LIMIT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <div className="te-marker-box">
              <Search size={12} className="ico-slate" />
              <input
                value={markerQuery}
                onChange={(e) => setMarkerQuery(e.target.value)}
                placeholder="結果内絞込"
              />
              {markerQuery && (
                <button
                  type="button"
                  className="te-where-clear"
                  onClick={() => setMarkerQuery("")}
                >
                  <X size={11} />
                </button>
              )}
            </div>

            <button
              className="icon-mini-btn"
              title="このテーブルのSELECT文を新規SQLタブで開く"
              onClick={() => onOpenSqlInNewTab(buildSelectSql())}
            >
              <Code2 size={14} className="ico-teal" />
            </button>
          </div>

          <div className="te-grid-wrap">
            <ResultPane
              batch={batch}
              totalMs={totalMs}
              progress={null}
              columnLogicalMap={columnLogicalMap}
              engine={engine}
              profileId={profileId}
              connectionName={connectionName}
              isReadOnly={isReadOnly}
              tables={allTables}
              embeddedMode={true}
              externalSearchQuery={markerQuery}
              primaryKeyColumns={pkColumns}
              notNullColumns={nnColumns}
              onToast={onToast}
              onReloadCurrentQuery={() => loadData()}
              onOpenRelatedRows={onOpenRelatedRows}
              activeSchema={activeSchema}
            />
          </div>
        </div>
      )}

      {subTab === "cols" && (
        <div className="grid-scroll">
          <table className="kiri-grid">
            <thead>
              <tr>
                <th className="row-num-th">No</th>
                <th>カラム名</th>
                <th>論理名</th>
                <th>データ型</th>
                <th>PK</th>
                <th>NULL許可</th>
                <th>デフォルト値</th>
              </tr>
            </thead>
            <tbody>
              {table.columns.map((c, idx) => (
                <tr
                  key={c.name}
                  className={
                    c.isPrimaryKey ? "te-row-pk" : !c.isNullable ? "te-row-notnull" : ""
                  }
                >
                  <td className="row-num-td">{idx + 1}</td>
                  <td>
                    <strong>{c.name}</strong>
                  </td>
                  <td className="col-logic">{c.logicalComment ?? ""}</td>
                  <td className="col-type">{c.dataType}</td>
                  <td>{c.isPrimaryKey ? "PK" : ""}</td>
                  <td>{c.isNullable ? "YES" : "NOT NULL"}</td>
                  <td>{c.defaultValue ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {subTab === "fk" && (
        <div className="grid-scroll">
          <table className="kiri-grid">
            <thead>
              <tr>
                <th>制約名</th>
                <th>自カラム</th>
                <th>参照先テーブル</th>
                <th>参照先カラム</th>
              </tr>
            </thead>
            <tbody>
              {table.foreignKeys.map((fk, idx) => (
                <tr key={idx}>
                  <td>{fk.constraintName}</td>
                  <td>{fk.sourceColumn}</td>
                  <td>
                    <button
                      className="link-btn"
                      onClick={() => onOpenRelatedTable(fk.targetTable)}
                    >
                      {fk.targetTable}
                    </button>
                  </td>
                  <td>{fk.targetColumn}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {subTab === "revfk" && (
        <div className="grid-scroll">
          <table className="kiri-grid">
            <thead>
              <tr>
                <th>制約名</th>
                <th>子テーブル</th>
                <th>子カラム</th>
                <th>自カラム (PK)</th>
              </tr>
            </thead>
            <tbody>
              {reverseFks.map((fk, idx) => (
                <tr key={idx}>
                  <td>{fk.constraint}</td>
                  <td>
                    <button
                      className="link-btn"
                      onClick={() => onOpenRelatedTable(fk.childTable)}
                    >
                      {fk.childTable}
                    </button>
                  </td>
                  <td>{fk.childCol}</td>
                  <td>{fk.parentCol}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {subTab === "idx" && (
        <div className="grid-scroll">
          <table className="kiri-grid">
            <thead>
              <tr>
                <th className="row-num-th">No</th>
                <th>インデックス名</th>
                <th>一意 (UNIQUE)</th>
                <th>対象カラム</th>
                <th>DDL</th>
              </tr>
            </thead>
            <tbody>
              {indexes.length === 0 ? (
                <tr>
                  <td colSpan={5} className="cell-null">
                    インデックスはありません
                  </td>
                </tr>
              ) : (
                indexes.map((ix, i) => (
                  <tr key={`${ix.name}-${i}`}>
                    <td className="row-num-td">{i + 1}</td>
                    <td>
                      <strong>{ix.name}</strong>
                    </td>
                    <td>{ix.isUnique ? "UNIQUE" : ""}</td>
                    <td className="col-type">{ix.columns.join(", ")}</td>
                    <td className="col-type">{ix.ddl}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {subTab === "trg" && (
        <div className="grid-scroll">
          <table className="kiri-grid">
            <thead>
              <tr>
                <th className="row-num-th">No</th>
                <th>トリガー名</th>
                <th>タイミング</th>
                <th>イベント</th>
                <th>DDL</th>
              </tr>
            </thead>
            <tbody>
              {triggers.length === 0 ? (
                <tr>
                  <td colSpan={5} className="cell-null">
                    トリガーはありません
                  </td>
                </tr>
              ) : (
                triggers.map((tr, i) => (
                  <tr key={`${tr.name}-${i}`}>
                    <td className="row-num-td">{i + 1}</td>
                    <td>
                      <strong>{tr.name}</strong>
                    </td>
                    <td>{tr.timing}</td>
                    <td>{tr.event}</td>
                    <td className="col-type">{tr.ddl}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {subTab === "ddl" && (
        <div className="te-data-body">
          <div className="te-filter-bar">
            <button
              className="mini-pill"
              onClick={async () => {
                await navigator.clipboard.writeText(ddlText || "").catch(() => {});
                onToast("CREATE TABLE 文をクリップボードにコピーしました。");
              }}
            >
              <Copy size={12} className="ico-blue" /> DDLをコピー
            </button>
            <button
              className="mini-pill"
              onClick={() => onOpenSqlInNewTab(ddlText || "")}
            >
              <Code2 size={12} className="ico-teal" /> 新規SQLタブへ送る
            </button>
          </div>
          <pre className="message-log">{ddlText || "-- DDLを取得できませんでした"}</pre>
        </div>
      )}
    </div>
  );
};
