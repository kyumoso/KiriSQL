import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RESULT_NOT_STORED } from "../api";
import { sortRowIndices } from "../resultSort";
import { columnKind, isTextColumn } from "../columnTypes";
import {
  ArrowDown,
  BarChart3,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  Table2,
  Layers,
  Minus,
  Pencil,
  GitCompare,
  Pin,
  PinOff,
  Plus,
  Rows3,
  Search,
  X,
} from "lucide-react";
import { api } from "../api";
import ExplainPlanView from "./ExplainPlanView";
import RecordView from "./RecordView";
import ResultChartView from "./ResultChartView";
import ResultCompareView, { type CompareSource } from "./ResultCompareView";
import { MAX_PINNED_RESULTS, MAX_PINNED_ROWS, type PinnedResult } from "../resultCompare";
import {
  formatResultRowLimit,
  RESULT_ROW_LIMIT_CHOICES,
  useResultRowLimit,
} from "../resultRowLimit";
import { copyGridForExcel, escapeSqlStringLiteral, quoteIdent } from "../excelClipboard";
import { moveGridSelection, scrollToShow, type GridSel } from "../gridNav";
import { MAX_PASTE_CELLS, parseClipboardCells, planPaste } from "../gridPaste";
import { resultEditability } from "../resultEdit";
import { logicalMapForSql } from "../logicalNames";
import {
  DEFAULT_EXTRACTOR,
  EXTRACTORS,
  extractText,
  extractorLabel,
  isExtractorId,
  type ExtractorId,
} from "../resultExtractors";

const COPY_FORMAT_STORAGE_KEY = "kirisql.resultCopyFormat";

function loadCopyFormat(): ExtractorId {
  try {
    const v = localStorage.getItem(COPY_FORMAT_STORAGE_KEY);
    return isExtractorId(v) ? v : DEFAULT_EXTRACTOR;
  } catch {
    return DEFAULT_EXTRACTOR;
  }
}
import type {
  BatchStatementItem,
  DbEngine,
  ExplainResult,
  QueryResult,
  ResultEditStatement,
  SqlProgressEvent,
  TableMeta,
  XlsxSheetInput,
} from "../types";

/** 値が数値に見えるか（"030028" のような先頭 0 の値は数値とみなさない） */
function looksNumeric(v: string | null): boolean {
  if (!v || v.trim() === "") return false;
  if (v.length > 1 && v.startsWith("0") && !v.startsWith("0.")) return false;
  return !Number.isNaN(Number(v));
}

type SelectionMode = "single" | "range" | "rows" | "columns" | "all";

/** これより行数が多い結果は仮想スクロールで描画する */
const VIRTUALIZE_THRESHOLD = 300;
/** 仮想スクロール時に画面外の前後へ余分に描画する行数 */
const ROW_OVERSCAN = 30;

/** まだ DB に反映していない編集 */
interface StagedEdits {
  /** "行:列" → 新しい値 */
  edits: Record<string, string | null>;
  insertedRows: (string | null)[][];
  deletedRows: number[];
}
const NO_STAGED: StagedEdits = { edits: {}, insertedRows: [], deletedRows: [] };

export interface BatchStatusMeta {
  totalStatements: number;
  stoppedAtIndex: number | null;
  inTransaction: boolean;
  transactionState?: "open" | "closed" | "unknown";
  autoRolledBack: boolean;
  aborted?: boolean;
}

/** ファイル名に使えない文字を "_" に置き換える (Windows / macOS 共通で安全な形にする) */
const sanitizeFileNamePart = (s: string): string =>
  s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim();

/** Excel 出力の初期ファイル名: 「接続名_内容.xlsx」。接続名が無ければ「内容.xlsx」 */
const buildXlsxDefaultFileName = (connectionName: string | null | undefined, body: string): string => {
  const conn = sanitizeFileNamePart(connectionName ?? "");
  const main = sanitizeFileNamePart(body) || "結果";
  return `${conn ? `${conn}_` : ""}${main}.xlsx`;
};

interface ResultPaneProps {
  batch: BatchStatementItem[];
  totalMs: number;
  progress: SqlProgressEvent | null;
  batchMeta?: BatchStatusMeta | null;
  columnLogicalMap: Record<string, string>;
  engine: DbEngine;
  profileId: string | null;
  /** この結果を取り出したタブ。編集の反映も同じタブの接続で行う */
  tabId: string;
  /** 接続名 (ユーザーが付けたプロファイル名)。Excel 出力の初期ファイル名に使う */
  connectionName?: string | null;
  isReadOnly: boolean;
  tables: TableMeta[];
  embeddedMode?: boolean;
  externalSearchQuery?: string;
  primaryKeyColumns?: string[];
  notNullColumns?: string[];
  explainResult?: ExplainResult | null;
  onRequestExplain?: () => void;
  onRollbackTx?: () => void;
  onCancelExecution?: () => void;
  onToast: (msg: string) => void;
  /** 反映したあと、渡した結果を取り直す */
  onReloadCurrentQuery: (item: BatchStatementItem) => Promise<void>;
  /** このタブでピン留めした結果（再実行しても残る） */
  pinnedResults?: PinnedResult[];
  onPinnedChange?: (next: PinnedResult[]) => void;
}

export const ResultPane: React.FC<ResultPaneProps> = ({
  batch,
  totalMs,
  progress,
  batchMeta = null,
  columnLogicalMap: globalColumnLogicalMap,
  engine,
  profileId,
  tabId,
  connectionName = null,
  isReadOnly: connReadOnly,
  tables,
  embeddedMode = false,
  externalSearchQuery,
  primaryKeyColumns = [],
  notNullColumns = [],
  explainResult = null,
  onRequestExplain,
  onRollbackTx,
  onCancelExecution,
  onToast,
  onReloadCurrentQuery,
  pinnedResults = [],
  onPinnedChange,
}) => {
  const batchSheets = useMemo(
    () =>
      batch
        .filter((b) => !b.result.isError && b.result.columns.length > 0)
        .map((b, idx) => ({
          title: `結果${idx + 1} (${b.result.rows.length}件)`,
          sql: b.sql,
          preview: b.preview,
          result: b.result,
          resultId: b.resultId as string | undefined,
          item: b as BatchStatementItem | undefined,
          pinnedId: undefined as string | undefined,
        })),
    [batch]
  );
  // ピン留めした結果は、実行結果のタブの後ろに並べる（読み取り専用）
  const sheets = useMemo(
    () => [
      ...batchSheets,
      ...pinnedResults.map((p) => ({
        title: `${p.label} (${p.result.rows.length}件)`,
        sql: p.sql,
        preview: p.sql.slice(0, 200),
        result: p.result,
        resultId: undefined as string | undefined,
        item: undefined as BatchStatementItem | undefined,
        pinnedId: p.id as string | undefined,
      })),
    ],
    [batchSheets, pinnedResults]
  );

  const hasError = useMemo(() => batch.some((b) => b.result.isError), [batch]);
  const [activeTab, setActiveTab] = useState<number>(0);
  const [showLogical, setShowLogical] = useState<boolean>(true);
  /** 1 行を縦に並べて見せるレコードビュー */
  const [recordView, setRecordView] = useState<boolean>(false);
  /** 結果をグラフで表示 */
  const [chartView, setChartView] = useState<boolean>(false);
  /** ピン留めした結果との比較を表示中か（表示中なら前後の初期値） */
  const [compare, setCompare] = useState<{ beforeId: string; afterId: string } | null>(null);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [tabMenuOpen, setTabMenuOpen] = useState<boolean>(false);
  const [copyFormat, setCopyFormatState] = useState<ExtractorId>(loadCopyFormat);
  const [copyMenuOpen, setCopyMenuOpen] = useState<boolean>(false);
  // 結果ペインは overflow で切られるので、メニューは画面座標 (position: fixed) で出す
  const [copyMenuPos, setCopyMenuPos] = useState<React.CSSProperties>({});
  const copyAnchorRef = useRef<HTMLDivElement | null>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState<boolean>(false);
  const [exportMenuPos, setExportMenuPos] = useState<React.CSSProperties>({});
  const exportAnchorRef = useRef<HTMLDivElement | null>(null);
  const [elapsedLive, setElapsedLive] = useState<number>(0);

  // Column sorting & drag-resize widths
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState<boolean>(true);
  const [colWidths, setColWidths] = useState<Record<number, number>>({});
  const [rowLimit, setRowLimit] = useResultRowLimit();
  const [zoomEditor, setZoomEditor] = useState<{
    backingRow: number;
    c: number;
    colName: string;
    draft: string;
  } | null>(null);

  // Staged DML state
  // 結果タブごとに持つ（共有すると、結果1 の編集が結果2 の同じ位置のセルに化けて別テーブルへ反映されてしまう）
  const [stagedBySheet, setStagedBySheet] = useState<Record<number, StagedEdits>>({});
  const { edits, insertedRows, deletedRows } = stagedBySheet[activeTab] ?? NO_STAGED;
  const patchStaged = <K extends keyof StagedEdits>(key: K, u: React.SetStateAction<StagedEdits[K]>) =>
    setStagedBySheet((prev) => {
      const cur = prev[activeTab] ?? NO_STAGED;
      const value = typeof u === "function" ? (u as (p: StagedEdits[K]) => StagedEdits[K])(cur[key]) : u;
      return { ...prev, [activeTab]: { ...cur, [key]: value } };
    });
  const setEdits = (u: React.SetStateAction<StagedEdits["edits"]>) => patchStaged("edits", u);
  const setInsertedRows = (u: React.SetStateAction<StagedEdits["insertedRows"]>) => patchStaged("insertedRows", u);
  const setDeletedRows = (u: React.SetStateAction<StagedEdits["deletedRows"]>) => patchStaged("deletedRows", u);
  const [committing, setCommitting] = useState<boolean>(false);
  /** 反映後の取り直し中に見ていた結果タブ。取り直しで 1 つ目のタブやメッセージへ飛ばないための印 */
  const keepTabRef = useRef<number | null>(null);
  const [editingCell, setEditingCell] = useState<{
    backingRow: number;
    c: number;
    draft: string;
  } | null>(null);
  const [cellCtxMenu, setCellCtxMenu] = useState<{
    x: number;
    y: number;
    backingRow: number;
    c: number;
  } | null>(null);

  // Selection state (cell / range / rows / columns / all)
  const [selRange, setSelRange] = useState<{
    r1: number;
    c1: number;
    r2: number;
    c2: number;
  } | null>(null);
  const [selMode, setSelMode] = useState<SelectionMode>("single");
  const draggingSelRef = useRef<boolean>(false);
  const draggingRowsRef = useRef<boolean>(false);
  /** Esc で編集をやめたとき、入力欄の onBlur で値を入れないための印 */
  const cancelEditRef = useRef<boolean>(false);

  const tabStripRef = useRef<HTMLDivElement | null>(null);
  const msgPreRef = useRef<HTMLPreElement | null>(null);

  const pkSet = useMemo(
    () => new Set(primaryKeyColumns.map((s) => s.toLowerCase())),
    [primaryKeyColumns]
  );
  const nnSet = useMemo(
    () => new Set(notNullColumns.map((s) => s.toLowerCase())),
    [notNullColumns]
  );

  useEffect(() => {
    if (progress && !progress.done && keepTabRef.current === null) {
      setActiveTab(sheets.length);
    }
  }, [progress?.done, sheets.length]);

  useEffect(() => {
    const keep = keepTabRef.current;
    keepTabRef.current = null;
    if (keep !== null) {
      // 反映した結果だけを取り直した。ほかの結果タブの編集途中の内容と、見ていた場所は残す
      setStagedBySheet(({ [keep]: _applied, ...rest }) => rest);
      setEditingCell(null);
      setActiveTab(keep);
      return;
    }
    setStagedBySheet({});
    setEditingCell(null);
    setSelRange(null);
    setSelMode("single");
    setSortCol(null);
    setSortAsc(true);
    setColWidths({});
    if (hasError || sheets.length === 0) {
      setActiveTab(sheets.length);
    } else {
      setActiveTab(0);
    }
  }, [batch, hasError, batchSheets.length]);

  useEffect(() => {
    if (explainResult && !embeddedMode) {
      setActiveTab(sheets.length + 1);
    }
  }, [explainResult, embeddedMode, sheets.length]);

  useEffect(() => {
    if (!progress || progress.done) {
      setElapsedLive(0);
      return;
    }
    const started = performance.now();
    const timer = window.setInterval(() => {
      setElapsedLive((performance.now() - started) / 1000);
    }, 200);
    return () => window.clearInterval(timer);
  }, [progress?.done, progress?.totalCount]);

  useEffect(() => {
    if (msgPreRef.current && progress && !progress.done) {
      msgPreRef.current.scrollTop = msgPreRef.current.scrollHeight;
    }
  }, [progress]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSearchOpen((v) => !v);
      } else if (e.key === "Escape") {
        setCellCtxMenu(null);
        setCopyMenuOpen(false);
        setExportMenuOpen(false);
      }
    };
    const onClick = () => {
      setCellCtxMenu(null);
      setCopyMenuOpen(false);
      setExportMenuOpen(false);
    };
    const onUp = () => {
      draggingSelRef.current = false;
      draggingRowsRef.current = false;
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClick);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClick);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const currentSheet = activeTab < sheets.length ? sheets[activeTab] : null;
  // 結果の SQL が参照しているテーブルから論理名を引く（列名だけで引くと別テーブルの論理名が付く）
  const columnLogicalMap = useMemo(
    () => logicalMapForSql(tables, currentSheet?.sql, globalColumnLogicalMap),
    [tables, currentSheet?.sql, globalColumnLogicalMap]
  );
  /** 1 テーブルの全列をそのまま取った結果か（結合・一部の列・集計などは編集させない） */
  const editability = useMemo(
    () =>
      currentSheet?.item
        ? resultEditability(currentSheet.sql, currentSheet.result, tables, currentSheet.item.schema, engine)
        : null,
    [currentSheet, tables, engine]
  );
  /** 編集できない理由（編集できるときは null） */
  const editBlock = connReadOnly
    ? "保護ロック中のため編集できません。"
    : currentSheet?.pinnedId
      ? "ピン留めした結果は編集できません。"
      : editability && !editability.editable
        ? editability.detail
        : null;
  const isReadOnly = editBlock !== null;

  // ---- ピン留めと比較 ----
  const compareSources: CompareSource[] = useMemo(
    () =>
      sheets.map((s, i) => ({
        id: s.pinnedId ?? `cur:${i}`,
        label: s.pinnedId ? s.title : `いまの${s.title}`,
        result: s.result,
      })),
    [sheets]
  );
  const handleTogglePin = () => {
    if (!currentSheet || !onPinnedChange) return;
    if (currentSheet.pinnedId) {
      onPinnedChange(pinnedResults.filter((p) => p.id !== currentSheet.pinnedId));
      onToast("ピン留めを外しました");
      return;
    }
    if (currentSheet.result.rows.length > MAX_PINNED_ROWS) {
      onToast(`ピン留めできるのは ${MAX_PINNED_ROWS.toLocaleString("ja-JP")} 行までです`);
      return;
    }
    const now = new Date();
    const hhmmss = now.toLocaleTimeString("ja-JP", { hour12: false });
    const pin: PinnedResult = {
      id: `pin-${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
      label: `📌 ${hhmmss}`,
      sql: currentSheet.sql,
      pinnedAt: now.getTime(),
      // 未コミットの編集は含めず、取得したときの値を残す
      result: currentSheet.result,
    };
    const next = [...pinnedResults, pin];
    const dropped = next.length > MAX_PINNED_RESULTS ? next.length - MAX_PINNED_RESULTS : 0;
    onPinnedChange(next.slice(dropped));
    onToast(
      dropped > 0
        ? `ピン留めしました（${MAX_PINNED_RESULTS}件を超えたので一番古いピンを外しました）`
        : "ピン留めしました。SQL を流し直したあと「比較」で違いを確認できます"
    );
  };
  useEffect(() => {
    if (pinnedResults.length === 0) setCompare(null);
  }, [pinnedResults.length]);
  const openCompare = () => {
    if (pinnedResults.length === 0 || sheets.length < 2) return;
    const curIdx = currentSheet && !currentSheet.pinnedId ? activeTab : 0;
    const before = currentSheet?.pinnedId ?? pinnedResults[pinnedResults.length - 1].id;
    const after = batchSheets.length > 0 ? `cur:${curIdx}` : compareSources.find((c) => c.id !== before)!.id;
    setCompare({ beforeId: before, afterId: after });
  };
  const rawRowCount = currentSheet?.result.rows.length ?? 0;
  const colCount = currentSheet?.result.columns.length ?? 0;

  const columnTypes = currentSheet?.result.columnTypes;
  /** 列の型が文字列などで、数字だけの値でも文字列として扱う列か */
  const isTextCol = (ci: number) => isTextColumn(columnTypes?.[ci]);
  /**
   * 列ごとの右寄せ。列の型が分かればそれで決め（数値型だけ右寄せ）、
   * 型が取れない列（SQLite の式など）は、列の値がすべて数値に見えるときだけ右寄せにする。
   * どちらも列単位なので、同じ列の中で右寄せ・左寄せが混ざらない。
   */
  const colNumAlign = useMemo(() => {
    if (!currentSheet) return [] as boolean[];
    const { columns, rows } = currentSheet.result;
    return columns.map((_, ci) => {
      const kind = columnKind(currentSheet.result.columnTypes?.[ci]);
      if (kind !== "unknown") return kind === "numeric";
      let saw = false;
      for (const r of rows) {
        const v = r[ci];
        if (v === null || v === undefined || v.trim() === "") continue;
        if (!looksNumeric(v)) return false;
        saw = true;
      }
      return saw;
    });
  }, [currentSheet]);

  const getCellValue = (backingRow: number, col: number): string | null => {
    if (!currentSheet) return null;
    if (backingRow >= rawRowCount) {
      return insertedRows[backingRow - rawRowCount]?.[col] ?? null;
    }
    const key = `${backingRow}:${col}`;
    if (key in edits) return edits[key];
    return currentSheet.result.rows[backingRow]?.[col] ?? null;
  };

  const setCellValue = (backingRow: number, col: number, nextVal: string | null) => {
    if (!currentSheet) return;
    if (backingRow >= rawRowCount) {
      const insIdx = backingRow - rawRowCount;
      setInsertedRows((prev) =>
        prev.map((r, i) =>
          i === insIdx ? r.map((v, ci) => (ci === col ? nextVal : v)) : r
        )
      );
      return;
    }
    const orig = currentSheet.result.rows[backingRow]?.[col] ?? null;
    const key = `${backingRow}:${col}`;
    setEdits((prev) => {
      const next = { ...prev };
      if (nextVal === orig) {
        delete next[key];
      } else {
        next[key] = nextVal;
      }
      return next;
    });
  };

  const effectiveSearch = (
    externalSearchQuery !== undefined ? externalSearchQuery : searchQuery
  )
    .trim()
    .toLowerCase();

  // Visible backing row indices (filtered + sorted + newly inserted rows at bottom)
  const visibleBackingRows = useMemo(() => {
    if (!currentSheet) return [];
    const existing: number[] = [];
    currentSheet.result.rows.forEach((row, idx) => {
      if (
        !effectiveSearch ||
        row.some((cell) => (cell ?? "").toLowerCase().includes(effectiveSearch))
      ) {
        existing.push(idx);
      }
    });

    const sorted =
      sortCol !== null && sortCol >= 0 && sortCol < currentSheet.result.columns.length
        ? sortRowIndices(existing, (idx) => getCellValue(idx, sortCol), sortAsc)
        : existing;

    const out = [...sorted];
    for (let i = 0; i < insertedRows.length; i++) {
      out.push(rawRowCount + i);
    }
    return out;
  }, [currentSheet, effectiveSearch, sortCol, sortAsc, insertedRows.length, rawRowCount, edits]);

  // ---- 行の仮想スクロール ----
  // 取得上限を大きくしても重くならないよう、行数が多いときは見えている範囲＋前後だけを描画する。
  const gridScrollRef = useRef<HTMLDivElement | null>(null);
  const firstRowRef = useRef<HTMLTableRowElement | null>(null);
  const [gridScrollTop, setGridScrollTop] = useState(0);
  const [gridViewH, setGridViewH] = useState(600);
  const [rowH, setRowH] = useState(22);
  const [autoColMinW, setAutoColMinW] = useState<Record<number, number>>({});
  const totalVisRows = visibleBackingRows.length;
  const windowed = totalVisRows > VIRTUALIZE_THRESHOLD;
  const winStart = windowed
    ? Math.max(0, Math.floor(gridScrollTop / rowH) - ROW_OVERSCAN)
    : 0;
  const winEnd = windowed
    ? Math.min(totalVisRows, Math.ceil((gridScrollTop + gridViewH) / rowH) + ROW_OVERSCAN)
    : totalVisRows;

  useEffect(() => {
    const el = gridScrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setGridViewH(el.clientHeight));
    ro.observe(el);
    setGridViewH(el.clientHeight);
    return () => ro.disconnect();
  }, [currentSheet]);

  // 絞り込みなどで仮想スクロールに切り替わったときは、実際のスクロール位置から描画範囲を取り直す
  // （仮想スクロールでない間はスクロール位置を追っていないため、古い位置のままだと行が空白に見える）
  useLayoutEffect(() => {
    if (windowed && gridScrollRef.current) setGridScrollTop(gridScrollRef.current.scrollTop);
  }, [windowed, totalVisRows]);

  // 結果が切り替わったら先頭へ戻し、列幅の自動計測をやり直す
  useLayoutEffect(() => {
    setGridScrollTop(0);
    setAutoColMinW({});
    if (gridScrollRef.current) gridScrollRef.current.scrollTop = 0;
  }, [currentSheet?.result]);

  useLayoutEffect(() => {
    const tr = firstRowRef.current;
    if (tr) {
      const h = tr.getBoundingClientRect().height;
      if (h > 0 && Math.abs(h - rowH) > 0.5) setRowH(h);
    }
    // 描画範囲が変わるたびに列幅が伸び縮みしないよう、最初に描画したときの幅を最小幅として固定する
    if (windowed && Object.keys(autoColMinW).length === 0 && gridScrollRef.current) {
      const ths = gridScrollRef.current.querySelectorAll<HTMLTableCellElement>("thead th.sortable-th");
      const next: Record<number, number> = {};
      ths.forEach((th, i) => {
        next[i] = th.getBoundingClientRect().width;
      });
      if (ths.length > 0) setAutoColMinW(next);
    }
  });

  const handleHeaderSortClick = (ci: number, shiftKey: boolean) => {
    if (!currentSheet) return;
    if (shiftKey) {
      // Shift+Click header selects entire column
      const maxR = Math.max(0, visibleBackingRows.length - 1);
      setSelMode("columns");
      setSelRange({ r1: 0, c1: ci, r2: maxR, c2: ci });
      return;
    }
    if (sortCol === ci) {
      if (sortAsc) {
        setSortAsc(false);
      } else {
        setSortCol(null);
        setSortAsc(true);
      }
    } else {
      setSortCol(ci);
      setSortAsc(true);
    }
  };

  const handleSelectAll = () => {
    if (!currentSheet || colCount === 0) return;
    const maxR = Math.max(0, visibleBackingRows.length - 1);
    setSelMode("all");
    setSelRange({ r1: 0, c1: 0, r2: maxR, c2: colCount - 1 });
    onToast(`シート全体 (${visibleBackingRows.length}行 × ${colCount}列) を選択しました`);
  };

  const messageLogText = useMemo(() => {
    if (progress && !progress.done) {
      const runningLine = `[SQL #${progress.currentIndex + 1}/${progress.totalCount}] 実行中...  ${progress.preview}`;
      return [...progress.completedLogs, runningLine].join("\n");
    }
    if (batch.length === 0) {
      return "SQLを実行 (⌘Return / F5) すると結果セットおよび実行ログを表示します。";
    }
    return batch
      .map(
        (b, i) =>
          `[SQL #${i + 1}] ${b.preview}\n  -> ${b.result.statusMessage}\n`
      )
      .join("\n");
  }, [batch, progress]);

  const scrollTabs = (delta: number) => {
    if (tabStripRef.current) {
      tabStripRef.current.scrollBy({ left: delta, behavior: "smooth" });
    }
  };

  const normSel = useMemo(() => {
    if (!selRange) return null;
    return {
      rMin: Math.min(selRange.r1, selRange.r2),
      rMax: Math.max(selRange.r1, selRange.r2),
      cMin: Math.min(selRange.c1, selRange.c2),
      cMax: Math.max(selRange.c1, selRange.c2),
    };
  }, [selRange]);

  const selectionStats = useMemo(() => {
    if (!currentSheet || !normSel) return null;
    let cellCount = 0;
    let nonNull = 0;
    const nums: number[] = [];
    const maxCells = 50000;
    for (let vr = normSel.rMin; vr <= normSel.rMax && cellCount < maxCells; vr++) {
      const bRow = visibleBackingRows[vr];
      if (bRow === undefined) continue;
      for (let c = normSel.cMin; c <= normSel.cMax && cellCount < maxCells; c++) {
        cellCount++;
        const val = getCellValue(bRow, c);
        if (val !== null && val !== undefined && val.trim() !== "") {
          nonNull++;
          const n = Number(val.replace(/,/g, ""));
          if (!Number.isNaN(n) && Number.isFinite(n)) nums.push(n);
        }
      }
    }
    if (cellCount <= 1) return null;
    if (nums.length === 0) return `選択: ${cellCount}セル (値 ${nonNull}件)`;
    let sum = 0;
    let min = nums[0];
    let max = nums[0];
    for (const v of nums) {
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const avg = sum / nums.length;
    const fmt = (x: number) =>
      Number.isInteger(x)
        ? x.toLocaleString("ja-JP")
        : x.toLocaleString("ja-JP", { maximumFractionDigits: 4 });
    return `選択: ${cellCount}セル · SUM: ${fmt(sum)} · AVG: ${fmt(avg)} · MIN: ${fmt(min)} · MAX: ${fmt(max)}`;
  }, [currentSheet, normSel, visibleBackingRows, edits, insertedRows]);

  const handleAddRow = () => {
    if (!currentSheet) return;
    if (editBlock) {
      onToast(editBlock);
      return;
    }
    const newRow = currentSheet.result.columns.map(() => null);
    const nextBackingRow = rawRowCount + insertedRows.length;
    const nextVisRow = visibleBackingRows.length;
    setInsertedRows((prev) => [...prev, newRow]);
    setSelMode("single");
    setSelRange({ r1: nextVisRow, c1: 0, r2: nextVisRow, c2: 0 });
    setEditingCell({ backingRow: nextBackingRow, c: 0, draft: "" });
    onToast("新規行を追加しました（値を入力し ✓ ボタンでコミットできます）");
  };

  const handleDeleteRowToggle = () => {
    if (!currentSheet) return;
    if (editBlock) {
      onToast(editBlock);
      return;
    }
    if (!normSel) {
      onToast("削除する行を選択してください。");
      return;
    }
    const targetBackingRows = new Set<number>();
    for (let vr = normSel.rMin; vr <= normSel.rMax; vr++) {
      const b = visibleBackingRows[vr];
      if (b !== undefined) targetBackingRows.add(b);
    }

    const insertedToRemove = Array.from(targetBackingRows)
      .filter((b) => b >= rawRowCount)
      .map((b) => b - rawRowCount)
      .sort((a, b) => b - a);
    if (insertedToRemove.length > 0) {
      setInsertedRows((prev) =>
        prev.filter((_, idx) => !insertedToRemove.includes(idx))
      );
    }

    const existingTargets = Array.from(targetBackingRows).filter(
      (b) => b < rawRowCount
    );
    if (existingTargets.length > 0) {
      setDeletedRows((prev) => {
        const set = new Set(prev);
        for (const r of existingTargets) {
          if (set.has(r)) set.delete(r);
          else set.add(r);
        }
        return Array.from(set);
      });
    }
  };

  const handleStartEditActiveCell = () => {
    if (!currentSheet) return;
    if (editBlock) {
      onToast(editBlock);
      return;
    }
    const vr = selRange ? selRange.r2 : 0;
    const c = selRange ? selRange.c2 : 0;
    const bRow = visibleBackingRows[vr];
    if (bRow === undefined) return;
    const curVal = getCellValue(bRow, c);
    setEditingCell({ backingRow: bRow, c, draft: curVal ?? "" });
  };

  /** セルが見えるところまでスクロールする（見出しと行番号の列に隠れないように） */
  const scrollCellIntoView = (vr: number, c: number) => {
    const el = gridScrollRef.current;
    if (!el) return;
    const headH = el.querySelector("thead")?.getBoundingClientRect().height ?? 0;
    el.scrollTop = scrollToShow(el.scrollTop, el.clientHeight - headH, vr * rowH, (vr + 1) * rowH);
    const th = el.querySelectorAll<HTMLElement>("thead th.sortable-th")[c];
    if (th) {
      const left = th.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft;
      // 先頭の列では行番号まで見せる
      el.scrollLeft = c === 0 ? 0 : scrollToShow(el.scrollLeft, el.clientWidth, left, left + th.offsetWidth);
    }
  };

  const selectByKey = (next: GridSel) => {
    setSelMode(next.r1 === next.r2 && next.c1 === next.c2 ? "single" : "range");
    setSelRange(next);
    scrollCellIntoView(next.r2, next.c2);
  };

  /** Excel などでコピーしたセルを、選択中のセルから右下へ入れる（「反映」を押すまで DB は変わらない） */
  const handlePaste = async () => {
    if (!currentSheet) return;
    if (editBlock) {
      onToast(editBlock);
      return;
    }
    if (!normSel && visibleBackingRows.length > 0) {
      onToast("貼り付ける先のセルを選択してください。");
      return;
    }
    let text: string;
    try {
      text = await api.readClipboardText();
    } catch (e) {
      onToast(String(e));
      return;
    }
    const source = parseClipboardCells(text);
    if (source.length === 0) {
      onToast("クリップボードに貼り付けできる文字がありません。");
      return;
    }
    const sel = normSel ?? { rMin: 0, rMax: 0, cMin: 0, cMax: 0 };
    const isFill = source.length === 1 && source[0].length === 1;
    const cellCount = isFill
      ? (sel.rMax - sel.rMin + 1) * (sel.cMax - sel.cMin + 1)
      : source.reduce((n, r) => n + r.length, 0);
    if (cellCount > MAX_PASTE_CELLS) {
      onToast(
        `一度に貼り付けられるのは ${MAX_PASTE_CELLS.toLocaleString()} セルまでです。多いデータはテーブルの右クリック「CSV / Excel を取り込み」を使ってください。`
      );
      return;
    }
    const columns = currentSheet.result.columns;
    const plan = planPaste(source, {
      ...sel,
      rowCount: visibleBackingRows.length,
      columns,
      logicalNames: columns.map((c) => columnLogicalMap[c.toLowerCase()] ?? ""),
      numeric: columns.map((_, i) => columnKind(columnTypes?.[i]) === "numeric"),
    });
    const nextEdits = { ...edits };
    const nextInserted = insertedRows.map((r) => [...r]);
    for (const { row, col, value } of plan.cells) {
      const b = visibleBackingRows[row];
      if (b >= rawRowCount) {
        nextInserted[b - rawRowCount][col] = value;
        continue;
      }
      const key = `${b}:${col}`;
      if (value === (currentSheet.result.rows[b]?.[col] ?? null)) delete nextEdits[key];
      else nextEdits[key] = value;
    }
    nextInserted.push(...plan.newRows);
    setEdits(nextEdits);
    setInsertedRows(nextInserted);
    const width = Math.max(...source.map((r) => r.length)) - Math.max(0, plan.droppedCols);
    if (!isFill) {
      const height = source.length - plan.skippedHeaders;
      setSelMode(height === 1 && width === 1 ? "single" : "range");
      setSelRange({ r1: sel.rMin, c1: sel.cMin, r2: sel.rMin + height - 1, c2: sel.cMin + width - 1 });
    }
    const pasted = plan.cells.length + plan.newRows.length * width;
    const notes = [
      plan.newRows.length > 0 && `新しい行 ${plan.newRows.length.toLocaleString()} 行`,
      plan.skippedHeaders > 0 && "見出しの行は除きました",
      plan.droppedCols > 0 && `右にはみ出した ${plan.droppedCols} 列は入れていません`,
    ].filter(Boolean);
    onToast(
      `${pasted.toLocaleString()} セルを貼り付けました${notes.length ? `（${notes.join("、")}）` : ""}。「反映」を押すまでDBは変わりません。`
    );
  };

  const handleDiscardAllStaged = () => {
    setEdits({});
    setInsertedRows([]);
    setDeletedRows([]);
    setEditingCell(null);
    onToast("未コミットの編集内容をキャンセルしました。");
  };

  /** ⌘C / コピーボタンの範囲（範囲選択があればその範囲、なければ結果全体）を列番号と行番号で返す */
  const getCopyScopeIndices = () => {
    const allCols = currentSheet?.result.columns ?? [];
    const useRange =
      normSel &&
      (selMode === "all" ||
        selMode === "rows" ||
        selMode === "columns" ||
        normSel.rMax > normSel.rMin ||
        normSel.cMax > normSel.cMin);
    const colIndices = useRange
      ? Array.from({ length: normSel.cMax - normSel.cMin + 1 }, (_, i) => normSel.cMin + i)
      : allCols.map((_, i) => i);
    const visRows = useRange
      ? visibleBackingRows.slice(normSel.rMin, normSel.rMax + 1)
      : visibleBackingRows;
    return { allCols, colIndices, visRows };
  };

  /**
   * 行を Rust 側に保管している結果は、画面からは「どの行・列を、どの順で」だけを送り、
   * コピー内容の組み立てとクリップボードへの書き込みを Rust で行う（大きな結果で画面が固まらない）。
   * 保管が無い（古い結果・アプリ外の表示）ときは false を返すので、画面側の従来の方法でコピーする。
   */
  const copyViaRust = async (
    format: ExtractorId,
    extra: { tableName?: string | null; keyColumns?: string[] } = {}
  ): Promise<boolean> => {
    if (!currentSheet?.resultId) return false;
    const { allCols, colIndices, visRows } = getCopyScopeIndices();
    if (colIndices.length === 0) return true;
    const total = rawRowCount + insertedRows.length;
    const isAllRows = visRows.length === total && visRows.every((r, i) => r === i);
    const isAllCols = colIndices.length === allCols.length && colIndices.every((c, i) => c === i);
    const editList: [number, number, string | null][] = Object.entries(edits).map(([k, v]) => {
      const [r, c] = k.split(":").map(Number);
      return [r, c, v];
    });
    try {
      const res = await api.copyResult({
        resultId: currentSheet.resultId,
        rowIndices: isAllRows ? null : visRows,
        colIndices: isAllCols ? null : colIndices,
        edits: editList,
        insertedRows,
        format,
        engine,
        tableName: extra.tableName ?? null,
        keyColumns: extra.keyColumns ?? [],
        logicalHeaders: colIndices.map((ci) => columnLogicalMap[allCols[ci].toLowerCase()] ?? ""),
        includeLogicalRow: showLogical,
      });
      onToast(
        format === "excel"
          ? `Excel書式付きでコピーしました (${res.rows}行 × ${res.cols}列)`
          : `${extractorLabel(format)} 形式でコピーしました (${res.rows}行 × ${res.cols}列)`
      );
      return true;
    } catch (e) {
      // 保管が消えていたら従来の方法でコピーする
      if (String(e).includes(RESULT_NOT_STORED)) return false;
      onToast(`クリップボードへのコピーに失敗しました: ${String(e)}`);
      return true;
    }
  };

  const handleCopyExcel = async () => {
    if (!currentSheet) return;
    if (await copyViaRust("excel")) return;
    const { allCols, colIndices, visRows } = getCopyScopeIndices();
    const cols = colIndices.map((ci) => allCols[ci]);
    const logical = cols.map((c) => columnLogicalMap[c.toLowerCase()] ?? "");
    const rows = visRows.map((bRow) =>
      colIndices.map((ci) => getCellValue(bRow, ci))
    );
    await copyGridForExcel({
      columns: cols,
      textColumns: colIndices.map((ci) => isTextCol(ci)),
      logicalHeaders: logical,
      rows,
      includeHeaders: true,
      includeLogicalRow: showLogical,
    });
    onToast(`Excel書式付きでコピーしました (${rows.length}行 × ${cols.length}列)`);
  };

  const getSelectedMatrix = () => {
    if (!currentSheet) return { cols: [] as string[], textCols: [] as boolean[], rows: [] as (string | null)[][] };
    const allCols = currentSheet.result.columns;
    const useRange =
      normSel &&
      (selMode === "all" ||
        selMode === "rows" ||
        selMode === "columns" ||
        normSel.rMax > normSel.rMin ||
        normSel.cMax > normSel.cMin ||
        normSel.rMin === normSel.rMax);
    const colIndices = useRange && normSel
      ? Array.from({ length: normSel.cMax - normSel.cMin + 1 }, (_, i) => normSel.cMin + i)
      : allCols.map((_, i) => i);
    const visRows = useRange && normSel
      ? visibleBackingRows.slice(normSel.rMin, normSel.rMax + 1)
      : visibleBackingRows;
    return {
      cols: colIndices.map((ci) => allCols[ci]),
      textCols: colIndices.map((ci) => isTextCol(ci)),
      rows: visRows.map((bRow) => colIndices.map((ci) => getCellValue(bRow, ci))),
    };
  };

  const handleCopyValuesOnly = async () => {
    const { rows } = getSelectedMatrix();
    if (rows.length === 0) return;
    const tsv = rows.map((r) => r.map((v) => v ?? "").join("\t")).join("\n");
    await navigator.clipboard.writeText(tsv).catch(() => {});
    onToast(`値のみコピーしました (${rows.length}行)`);
  };

  const handleCopyInClause = async () => {
    const { rows, textCols } = getSelectedMatrix();
    const seen = new Set<string>();
    const lits: string[] = [];
    for (const r of rows) {
      r.forEach((v, i) => {
        if (v === null || seen.has(v)) return;
        seen.add(v);
        // 文字列型の列は数字だけの値でも '...' で囲む（PostgreSQL では varchar = 100041 がエラーになる）
        const isNum = !textCols[i] && looksNumeric(v);
        lits.push(isNum ? v : escapeSqlStringLiteral(v, engine));
      });
    }
    const txt = lits.length > 0 ? `(${lits.join(", ")})` : "(NULL)";
    await navigator.clipboard.writeText(txt).catch(() => {});
    onToast(`IN (...) 形式でコピーしました (${lits.length}件)`);
  };

  const handleCopyMarkdown = async () => {
    const { cols, rows } = getSelectedMatrix();
    if (cols.length === 0) return;
    const esc = (v: string | null) => (v === null ? "NULL" : v.replace(/\|/g, "\\|").replace(/\n/g, " "));
    const lines = [
      `| ${cols.map(esc).join(" | ")} |`,
      `| ${cols.map(() => "---").join(" | ")} |`,
      ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`),
    ];
    await navigator.clipboard.writeText(lines.join("\n")).catch(() => {});
    onToast(`Markdown テーブル形式でコピーしました (${rows.length}行 × ${cols.length}列)`);
  };

  const setCopyFormat = (id: ExtractorId) => {
    setCopyFormatState(id);
    try {
      localStorage.setItem(COPY_FORMAT_STORAGE_KEY, id);
    } catch {
      // 保存できなくても今回の選択は有効
    }
  };

  /** ⌘C / コピーボタンと同じ範囲 (範囲選択があればその範囲、なければ結果全体) */
  const getCopyScopeMatrix = () => {
    if (!currentSheet) return { cols: [] as string[], textCols: [] as boolean[], rows: [] as (string | null)[][] };
    const { allCols, colIndices, visRows } = getCopyScopeIndices();
    return {
      cols: colIndices.map((ci) => allCols[ci]),
      textCols: colIndices.map((ci) => isTextCol(ci)),
      rows: visRows.map((bRow) => colIndices.map((ci) => getCellValue(bRow, ci))),
    };
  };

  const resolveCopyTarget = (): { tableName: string | null; keyColumns: string[] } => {
    if (!currentSheet) return { tableName: null, keyColumns: [] };
    const tableName = inferTargetTable(currentSheet.sql);
    const meta = tableName
      ? tables.find(
          (t) =>
            t.name.toLowerCase() === tableName.toLowerCase() ||
            `${t.schema}.${t.name}`.toLowerCase() === tableName.toLowerCase()
        )
      : undefined;
    const keyColumns = meta
      ? meta.columns.filter((c) => c.isPrimaryKey).map((c) => c.name)
      : primaryKeyColumns;
    return { tableName, keyColumns };
  };

  const handleCopyAs = async (format: ExtractorId) => {
    if (!currentSheet) return;
    if (format === "excel") {
      await handleCopyExcel();
      return;
    }
    const { tableName, keyColumns } = resolveCopyTarget();
    if (await copyViaRust(format, { tableName, keyColumns })) return;
    const { cols, textCols, rows } = getCopyScopeMatrix();
    if (cols.length === 0) return;
    const text = extractText(format, {
      columns: cols,
      textColumns: textCols,
      rows,
      engine,
      tableName,
      keyColumns,
    });
    try {
      await navigator.clipboard.writeText(text);
      onToast(`${extractorLabel(format)} 形式でコピーしました (${rows.length}行 × ${cols.length}列)`);
    } catch (e) {
      onToast(`クリップボードへのコピーに失敗しました: ${String(e)}`);
    }
  };

  const startColResize = (ci: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const th = (e.currentTarget as HTMLElement).parentElement;
    const startX = e.clientX;
    const startW = colWidths[ci] ?? th?.getBoundingClientRect().width ?? 120;
    const onMove = (ev: MouseEvent) => {
      const nextW = Math.min(720, Math.max(48, Math.round(startW + (ev.clientX - startX))));
      setColWidths((prev) => ({ ...prev, [ci]: nextW }));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const autoFitColWidth = (ci: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!currentSheet) return;
    let maxChars = (currentSheet.result.columns[ci] ?? "").length;
    const sample = visibleBackingRows.slice(0, 200);
    for (const bRow of sample) {
      const v = getCellValue(bRow, ci);
      if (v) maxChars = Math.max(maxChars, Math.min(80, v.split("\n")[0].length));
    }
    setColWidths((prev) => ({ ...prev, [ci]: Math.min(540, Math.max(64, maxChars * 8 + 36)) }));
  };

  const handleExportXlsx = async (allTabs: boolean) => {
    const targetSheets: XlsxSheetInput[] = (
      allTabs ? sheets : currentSheet ? [currentSheet] : []
    ).map((s) => ({
      sheetTitle: s.title,
      columns: s.result.columns,
      columnTypes: s.result.columnTypes,
      logicalHeaders: s.result.columns.map(
        (c) => columnLogicalMap[c.toLowerCase()] ?? ""
      ),
      rows: s.result.rows,
    }));
    if (targetSheets.length === 0) return;
    const path = await api.saveFileDialog(
      buildXlsxDefaultFileName(
        connectionName,
        allTabs ? `全結果${targetSheets.length}シート` : targetSheets[0].sheetTitle
      ),
      [{ name: "Excel", extensions: ["xlsx"] }]
    );
    if (!path) return;
    try {
      const src = allTabs ? sheets : currentSheet ? [currentSheet] : [];
      // 行を Rust 側に保管している結果は、行を送らずに保存する
      const storedOk =
        src.every((s) => s.resultId) &&
        (await api
          .exportXlsxStored(
            path,
            src.map((s, i) => ({
              sheetTitle: targetSheets[i].sheetTitle,
              resultId: s.resultId!,
              logicalHeaders: targetSheets[i].logicalHeaders,
            })),
            showLogical
          )
          .then(() => true)
          .catch((e) => {
            if (String(e).includes(RESULT_NOT_STORED)) return false;
            throw e;
          }));
      if (!storedOk) await api.exportXlsx(path, targetSheets, showLogical);
      onToast(`Excel保存完了: ${path.split("/").pop()}`);
    } catch (e) {
      onToast(String(e));
    }
  };

  const handleExportDelimited = async (isTsv: boolean) => {
    if (!currentSheet) return;
    const ext = isTsv ? "tsv" : "csv";
    const path = await api.saveFileDialog(`${currentSheet.title}.${ext}`, [
      { name: ext.toUpperCase(), extensions: [ext] },
    ]);
    if (!path) return;
    try {
      const storedOk =
        !!currentSheet.resultId &&
        (await api
          .exportDelimitedStored(path, currentSheet.resultId, isTsv)
          .then(() => true)
          .catch((e) => {
            if (String(e).includes(RESULT_NOT_STORED)) return false;
            throw e;
          }));
      if (!storedOk)
        await api.exportDelimited(
          path,
          currentSheet.result.columns,
          currentSheet.result.rows,
          isTsv
        );
      onToast(`${ext.toUpperCase()}保存完了: ${path.split("/").pop()}`);
    } catch (e) {
      onToast(String(e));
    }
  };

  const inferTargetTable = (sqlStr: string): string | null => {
    const m = /\bFROM\s+([`"\w\.]+)/i.exec(sqlStr);
    return m ? m[1].replace(/[`"]/g, "") : null;
  };

  const stagedCount =
    Object.keys(edits).length + insertedRows.length + deletedRows.length;

  const handleCommitEdits = async () => {
    if (!currentSheet?.item || !profileId || isReadOnly || committing || stagedCount === 0) return;
    if (!editability?.editable) return;
    const item = currentSheet.item;
    const meta = editability.table;
    const pkCols = meta.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
    const cols = currentSheet.result.columns;

    const fmtLit = (v: string | null) => {
      if (v === null) return "NULL";
      return escapeSqlStringLiteral(v, engine);
    };

    const buildWhere = (origRow: (string | null)[]) => {
      const whereCols =
        pkCols.length > 0
          ? pkCols
              .map((pk) =>
                cols.findIndex((c) => c.toLowerCase() === pk.toLowerCase())
              )
              .filter((i) => i >= 0)
          : cols.map((_, i) => i);
      return whereCols
        .map((ci) => {
          const ov = origRow[ci];
          return ov === null
            ? `${quoteIdent(cols[ci], engine)} IS NULL`
            : `${quoteIdent(cols[ci], engine)} = ${fmtLit(ov)}`;
        })
        .join(" AND ");
    };

    const stmts: ResultEditStatement[] = [];
    // 実行後にタブの DB を切り替えていても同じテーブルへ書くよう、必ず DB / スキーマ付きで指定する
    const qTbl = `${quoteIdent(meta.schema, engine)}.${quoteIdent(meta.name, engine)}`;
    const deletedSet = new Set(deletedRows);
    // 主キーが無いテーブルでは全列の値で行を探す。同じ値の行が複数あると、MySQL は 1 行だけ更新し、
    // ほかの DB では「1 行に絞れない」として取り消される
    const limitSuffix = pkCols.length === 0 && engine === "mysql" ? " LIMIT 1" : "";

    for (const ri of deletedRows) {
      const origRow = currentSheet.result.rows[ri];
      if (!origRow) continue;
      stmts.push({ sql: `DELETE FROM ${qTbl} WHERE ${buildWhere(origRow)}${limitSuffix};`, expectOneRow: true });
    }

    const byRow = new Map<number, { colIdx: number; val: string | null }[]>();
    for (const k of Object.keys(edits)) {
      const [rStr, cStr] = k.split(":");
      const ri = Number(rStr);
      if (deletedSet.has(ri)) continue;
      const ci = Number(cStr);
      const list = byRow.get(ri) ?? [];
      list.push({ colIdx: ci, val: edits[k] });
      byRow.set(ri, list);
    }
    for (const [ri, changes] of byRow.entries()) {
      const origRow = currentSheet.result.rows[ri];
      const setClause = changes
        .map((ch) => `${quoteIdent(cols[ch.colIdx], engine)} = ${fmtLit(ch.val)}`)
        .join(", ");
      stmts.push({
        sql: `UPDATE ${qTbl} SET ${setClause} WHERE ${buildWhere(origRow)}${limitSuffix};`,
        expectOneRow: true,
      });
    }

    const pkLow = new Set(pkCols.map((c) => c.toLowerCase()));
    for (const row of insertedRows) {
      // 空の主キーは書かずに DB の採番に任せる（PostgreSQL は NULL を書くとエラーになる）
      const used = cols.map((_, i) => i).filter((i) => row[i] !== null || !pkLow.has(cols[i].toLowerCase()));
      const idx = used.length > 0 ? used : cols.map((_, i) => i);
      const colList = idx.map((i) => quoteIdent(cols[i], engine)).join(", ");
      const vals = idx.map((i) => fmtLit(row[i])).join(", ");
      stmts.push({ sql: `INSERT INTO ${qTbl} (${colList}) VALUES (${vals});`, expectOneRow: false });
    }

    if (stmts.length === 0) return;

    setCommitting(true);
    try {
      const res = await api.applyResultEdits(profileId, tabId, stmts);
      const done = res.inTransaction
        ? `${res.applied} 件の変更を反映しました。このタブはトランザクション中のため、COMMIT するまで確定しません。`
        : `${res.applied} 件の変更をコミットしました。`;
      keepTabRef.current = activeTab;
      try {
        await onReloadCurrentQuery(item);
        onToast(done);
      } catch (e) {
        keepTabRef.current = null;
        setStagedBySheet(({ [activeTab]: _applied, ...rest }) => rest);
        onToast(`${done} ただし結果を取り直せなかったため、表示は変更前のままです: ${String(e)}`);
      }
    } catch (e) {
      onToast(`反映できませんでした: ${String(e)}`);
    } finally {
      setCommitting(false);
    }
  };

  return (
    <div className="result-pane">
      {/* Row 1: Scrollable Result Tab Bar (HIDDEN in Table Editor embeddedMode, matching Swift KiriSQL!) */}
      {!embeddedMode && (
        <div className="result-tab-bar">
          <div
            className="result-tab-strip"
            ref={tabStripRef}
            onWheel={(e) => {
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                e.currentTarget.scrollLeft += e.deltaY;
              }
            }}
          >
            {sheets.map((s, idx) => (
              <button
                key={s.pinnedId ?? idx}
                className={`result-tab-btn ${activeTab === idx ? "active" : ""} ${s.pinnedId ? "pinned" : ""}`}
                onClick={() => setActiveTab(idx)}
                title={s.pinnedId ? `ピン留めした結果（読み取り専用）\n${s.preview}` : s.preview}
              >
                {s.title}
                {s.pinnedId && onPinnedChange && (
                  <span
                    className="result-tab-unpin"
                    title="ピン留めを外す"
                    onClick={(e) => {
                      e.stopPropagation();
                      onPinnedChange(pinnedResults.filter((p) => p.id !== s.pinnedId));
                      if (activeTab >= idx) setActiveTab(Math.max(0, activeTab - 1));
                    }}
                  >
                    <X size={10} />
                  </span>
                )}
              </button>
            ))}
            <button
              className={`result-tab-btn ${activeTab === sheets.length ? "active" : ""} ${
                hasError ? "has-err" : ""
              }`}
              onClick={() => setActiveTab(sheets.length)}
            >
              メッセージ
            </button>
            <button
              className={`result-tab-btn ${activeTab === sheets.length + 1 ? "active" : ""}`}
              title="現在のSQLの実行計画 (EXPLAIN) を表示"
              onClick={() => {
                setActiveTab(sheets.length + 1);
                if (onRequestExplain) onRequestExplain();
              }}
            >
              実行計画
            </button>
          </div>

          <div className="result-tab-nav">
            <button className="icon-mini-btn" title="前のタブへ" onClick={() => scrollTabs(-200)}>
              <ChevronLeft size={14} />
            </button>
            <button className="icon-mini-btn" title="次のタブへ" onClick={() => scrollTabs(200)}>
              <ChevronRight size={14} />
            </button>
            <div className="dropdown-anchor">
              <button
                className="icon-mini-btn"
                title="全結果タブ一覧"
                onClick={() => setTabMenuOpen((v) => !v)}
              >
                <ChevronDown size={14} />
              </button>
              {tabMenuOpen && (
                <div className="popup-menu right-align">
                  {sheets.map((s, idx) => (
                    <button
                      key={idx}
                      className={`popup-item ${activeTab === idx ? "selected" : ""}`}
                      onClick={() => {
                        setActiveTab(idx);
                        setTabMenuOpen(false);
                      }}
                    >
                      <span>{s.title}</span>
                      <span className="popup-hint">{s.preview.slice(0, 28)}</span>
                    </button>
                  ))}
                  <button
                    className={`popup-item ${activeTab === sheets.length ? "selected" : ""}`}
                    onClick={() => {
                      setActiveTab(sheets.length);
                      setTabMenuOpen(false);
                    }}
                  >
                    <span>メッセージ</span>
                    <span className="popup-hint">実行ログ</span>
                  </button>
                </div>
              )}
            </div>
            <span className="elapsed-label">
              {progress && !progress.done
                ? `実行中...`
                : totalMs > 0
                ? `処理時間: ${totalMs.toFixed(1)} ms`
                : ""}
            </span>
          </div>
        </div>
      )}

      {/* Row 2: Action Strip (+ / - / ✎ | ✓ / ✕ | 論理名 / 検索 / Copy / .xlsx / TSV / CSV) */}
      <div className="result-action-strip">
        <span className="result-summary">
          {currentSheet
            ? `${visibleBackingRows.length} / ${rawRowCount} 行 · ${colCount} 列${
                embeddedMode && totalMs > 0 ? ` (${totalMs.toFixed(1)} ms)` : ""
              }${stagedCount > 0 ? `  |  未コミット: ${stagedCount}件` : ""}${
                selectionStats ? `  |  ${selectionStats}` : ""
              }`
            : activeTab === sheets.length + 1
            ? "EXPLAIN 実行計画 (赤: 全表走査 / 橙: ソート・一時テーブル / 緑: インデックス使用 / バー: 重さ)"
            : hasError
            ? "エラーが発生しました"
            : "SQL実行メッセージ・処理時間ログ"}
        </span>

        {currentSheet && (
          <div className="result-toolbar-btns">
            {/* 編集: 行追加・削除・セル編集。変更があるときだけ「反映 / 取消」を出す */}
            <button
              className="icon-mini-btn"
              title={editBlock ?? "行追加 — 新規行を追加"}
              disabled={isReadOnly}
              onClick={handleAddRow}
            >
              <Plus size={14} className="ico-green" />
            </button>
            <button
              className="icon-mini-btn"
              title={editBlock ?? "行削除 — 選択行の削除マーク切替"}
              disabled={isReadOnly || !normSel}
              onClick={handleDeleteRowToggle}
            >
              <Minus size={14} className="ico-crimson" />
            </button>
            <button
              className="icon-mini-btn"
              title={editBlock ?? "セル編集 (ダブルクリック / Enter でも編集可能)"}
              disabled={isReadOnly}
              onClick={handleStartEditActiveCell}
            >
              <Pencil size={13} className="ico-blue" />
            </button>
            {editability && !editability.editable && (
              <span className="rt-noedit" title={editability.detail}>
                編集不可<span className="rt-noedit-why">: {editability.label}</span>
              </span>
            )}
            {stagedCount > 0 && (
              <>
                <button
                  className="rt-pill commit"
                  title={`編集した内容を DB に反映（コミット）: ${stagedCount}件`}
                  disabled={isReadOnly || committing}
                  onClick={handleCommitEdits}
                >
                  <Check size={13} strokeWidth={2.5} /> 反映 {stagedCount}件
                </button>
                <button className="rt-pill" title="編集した内容をすべて取り消す" onClick={handleDiscardAllStaged}>
                  <X size={13} strokeWidth={2.5} /> 取消
                </button>
              </>
            )}

            <span className="bar-sep" />

            {/* 表示: 表 / 縦（レコード）/ グラフ の切替 */}
            <div className="rt-seg" role="group" aria-label="表示の切替">
              <button
                className={!recordView && !chartView ? "on" : ""}
                title="表で表示"
                onClick={() => {
                  setRecordView(false);
                  setChartView(false);
                }}
              >
                <Table2 size={13} /> 表
              </button>
              <button
                className={recordView && !chartView ? "on" : ""}
                title="レコードビュー: 選んだ行を縦に表示 (⇧⌘R / 行番号をダブルクリック)"
                onClick={() => {
                  setRecordView(true);
                  setChartView(false);
                }}
              >
                <Rows3 size={13} /> 縦
              </button>
              <button
                className={chartView ? "on" : ""}
                title="結果をグラフで表示（棒・折れ線）"
                onClick={() => {
                  setChartView(true);
                  setRecordView(false);
                }}
              >
                <BarChart3 size={13} /> グラフ
              </button>
            </div>
            <button
              className={`mini-pill ${showLogical ? "active" : ""}`}
              title="論理名2段ヘッダ表示切替"
              onClick={() => setShowLogical((v) => !v)}
            >
              論理名
            </button>
            {!embeddedMode && (
              <button
                className={`icon-mini-btn ${searchOpen ? "active" : ""}`}
                title="結果内検索・絞り込み (⌥⌘F)"
                onClick={() => setSearchOpen((v) => !v)}
              >
                <Search size={13} />
              </button>
            )}

            {onPinnedChange && <span className="bar-sep" />}
            {onPinnedChange && (
              <button
                className={`icon-mini-btn ${currentSheet?.pinnedId ? "active" : ""}`}
                title={
                  currentSheet?.pinnedId
                    ? "ピン留めを外す"
                    : "この結果をピン留め（SQL を流し直しても残り、あとで比較できます）"
                }
                disabled={!currentSheet}
                onClick={handleTogglePin}
              >
                {currentSheet?.pinnedId ? (
                  <PinOff size={13} className="ico-amber" />
                ) : (
                  <Pin size={13} className="ico-amber" />
                )}
              </button>
            )}
            {onPinnedChange && (
              <button
                className={`icon-mini-btn ${compare ? "active" : ""}`}
                title={
                  pinnedResults.length === 0
                    ? "ピン留めした結果があると、いまの結果と比較できます"
                    : "ピン留めした結果と比較"
                }
                disabled={pinnedResults.length === 0 || sheets.length < 2}
                onClick={() => (compare ? setCompare(null) : openCompare())}
              >
                <GitCompare size={13} className="ico-purple" />
              </button>
            )}

            <span className="bar-sep" />

            <div className="dropdown-anchor copy-split" ref={copyAnchorRef}>
              <button
                className="icon-mini-btn copy-split-main"
                title={`結果をコピー — 形式: ${extractorLabel(copyFormat)} (⌘C)`}
                onClick={() => handleCopyAs(copyFormat)}
              >
                <Copy size={13} className="ico-slate" />
              </button>
              <button
                className={`icon-mini-btn copy-split-toggle ${copyMenuOpen ? "active" : ""}`}
                title="コピー形式を選ぶ (データ抽出)"
                onClick={(e) => {
                  e.stopPropagation();
                  // 結果ペインが画面下部にあるので、下に入りきらなければ上向きに開く
                  const rect = copyAnchorRef.current?.getBoundingClientRect();
                  if (rect) {
                    const below = window.innerHeight - rect.bottom - 12;
                    const above = rect.top - 12;
                    const up = below < 360 && above > below;
                    const right = Math.max(8, window.innerWidth - rect.right);
                    setCopyMenuPos(
                      up
                        ? { position: "fixed", right, bottom: window.innerHeight - rect.top + 4, top: "auto", maxHeight: Math.min(520, above) }
                        : { position: "fixed", right, top: rect.bottom + 4, maxHeight: Math.min(520, below) }
                    );
                  }
                  setCopyMenuOpen((v) => !v);
                }}
              >
                <ChevronDown size={11} />
              </button>
              {copyMenuOpen && (
                <div
                  className="popup-menu copy-format-menu"
                  style={copyMenuPos}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="popup-title">データ抽出 (コピー形式)</div>
                  {EXTRACTORS.map((ex, i) => (
                    <React.Fragment key={ex.id}>
                      {(i === 0 || EXTRACTORS[i - 1].group !== ex.group) && (
                        <div className="popup-group-label">{ex.group}</div>
                      )}
                      <button
                        className={`popup-item ${copyFormat === ex.id ? "selected" : ""}`}
                        onClick={() => {
                          setCopyFormat(ex.id);
                          setCopyMenuOpen(false);
                          handleCopyAs(ex.id);
                        }}
                      >
                        <span>
                          <span className="popup-check">{copyFormat === ex.id ? "✓" : ""}</span>
                          {ex.label}
                        </span>
                      </button>
                    </React.Fragment>
                  ))}
                  <div className="popup-sep" />
                  <div className="popup-foot-note">
                    選んだ形式は ⌘C にも使われます。範囲選択中はその範囲、それ以外は結果全体をコピーします。
                  </div>
                </div>
              )}
            </div>
            <div className="dropdown-anchor" ref={exportAnchorRef}>
              <button
                className={`rt-pill ${exportMenuOpen ? "active" : ""}`}
                title="ファイルに保存（Excel / CSV / TSV）"
                onClick={(e) => {
                  e.stopPropagation();
                  setCopyMenuOpen(false);
                  const rect = exportAnchorRef.current?.getBoundingClientRect();
                  if (rect) {
                    const below = window.innerHeight - rect.bottom - 12;
                    const up = below < 200 && rect.top > below;
                    const right = Math.max(8, window.innerWidth - rect.right);
                    setExportMenuPos(
                      up
                        ? { position: "fixed", right, bottom: window.innerHeight - rect.top + 4, top: "auto" }
                        : { position: "fixed", right, top: rect.bottom + 4 }
                    );
                  }
                  setExportMenuOpen((v) => !v);
                }}
              >
                <Download size={12} className="ico-amber" /> 保存
                <ChevronDown size={11} />
              </button>
              {exportMenuOpen && (
                <div className="popup-menu export-menu" style={exportMenuPos} onClick={(e) => e.stopPropagation()}>
                  <button
                    className="popup-item tool-item"
                    onClick={() => {
                      setExportMenuOpen(false);
                      handleExportXlsx(false);
                    }}
                  >
                    <span className="popup-item-label">
                      <span className="tool-item-icon"><FileSpreadsheet size={14} className="ico-green" /></span>
                      Excel (.xlsx) — この結果
                    </span>
                  </button>
                  {!embeddedMode && sheets.length > 1 && (
                    <button
                      className="popup-item tool-item"
                      onClick={() => {
                        setExportMenuOpen(false);
                        handleExportXlsx(true);
                      }}
                    >
                      <span className="popup-item-label">
                        <span className="tool-item-icon"><Layers size={14} className="ico-teal" /></span>
                        Excel (.xlsx) — 全部の結果タブを 1 ファイルに
                      </span>
                    </button>
                  )}
                  <div className="popup-sep" />
                  <button
                    className="popup-item tool-item"
                    onClick={() => {
                      setExportMenuOpen(false);
                      handleExportDelimited(false);
                    }}
                  >
                    <span className="popup-item-label">
                      <span className="tool-item-icon"><FileText size={14} className="ico-amber" /></span>
                      CSV (UTF-8 BOM 付き)
                    </span>
                  </button>
                  <button
                    className="popup-item tool-item"
                    onClick={() => {
                      setExportMenuOpen(false);
                      handleExportDelimited(true);
                    }}
                  >
                    <span className="popup-item-label">
                      <span className="tool-item-icon"><FileText size={14} className="ico-slate" /></span>
                      TSV (タブ区切り)
                    </span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Optional Row 2.5: Live Execution Progress Bar */}
      {progress && !progress.done && (
        <div className="exec-progress-strip">
          <div className="exec-progress-track">
            <div
              className="exec-progress-fill"
              style={{
                width:
                  progress.totalCount > 1
                    ? `${Math.min(100, Math.round((progress.currentIndex / progress.totalCount) * 100))}%`
                    : "45%",
              }}
            />
          </div>
          <span className="exec-progress-count">
            {progress.currentIndex + 1} / {progress.totalCount} (
            {progress.totalCount > 0
              ? Math.round((progress.currentIndex / progress.totalCount) * 100)
              : 0}
            %)
          </span>
          <span className="exec-progress-sql">実行中: {progress.preview}</span>
          <span className="exec-progress-elapsed">経過 {elapsedLive.toFixed(1)} 秒</span>
          {onCancelExecution && (
            <button
              className="mini-pill danger"
              onClick={onCancelExecution}
              title="実行中のSQLを中断して接続をリセットします"
            >
              中断
            </button>
          )}
        </div>
      )}

      {/* Optional Row 2.6: Grid Search Strip */}
      {!embeddedMode && searchOpen && currentSheet && (
        <div className="grid-search-strip">
          <Search size={13} />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="結果グリッド内を絞り込み..."
            autoFocus
          />
          <span className="search-count">
            {visibleBackingRows.length} / {rawRowCount} 行
          </span>
          <button
            className="icon-mini-btn"
            onClick={() => {
              setSearchQuery("");
              setSearchOpen(false);
            }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Optional Row 2.65: Large Result Set Truncation Warning Banner */}
      {currentSheet?.result.truncated && (
        <div className="truncated-notice-banner">
          <span>
            取得上限（{rawRowCount.toLocaleString("ja-JP")}件）に達したため表示を打ち切りました。上限を変えて再実行するか、WHERE / LIMIT 条件の追加・SQLダンプをご利用ください。
          </span>
          <label className="truncated-limit-select">
            取得上限
            <select
              value={rowLimit}
              onChange={(e) => setRowLimit(Number(e.target.value))}
              title="次回の実行から反映されます（メニューからも変更できます）"
            >
              {RESULT_ROW_LIMIT_CHOICES.map((n) => (
                <option key={n} value={n}>
                  {formatResultRowLimit(n)}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {/* Optional Row 2.7: Error Stop & Transaction Status Banner */}
      {!embeddedMode && batchMeta?.stoppedAtIndex != null && (progress == null || progress.done) && (
        <div
          className={`error-stop-banner ${
            batchMeta.aborted
              ? "tx-rolled"
              : batchMeta.autoRolledBack
              ? "tx-rolled"
              : batchMeta.transactionState === "open" || batchMeta.inTransaction
              ? "tx-open"
              : batchMeta.transactionState === "unknown"
              ? "tx-rolled"
              : "tx-closed"
          }`}
        >
          <span className="error-stop-index">
            {batchMeta.aborted
              ? `#${batchMeta.stoppedAtIndex} / ${batchMeta.totalStatements} 文目で中断`
              : `#${batchMeta.stoppedAtIndex} / ${batchMeta.totalStatements} 文目でエラー停止`}
          </span>
          <span className="error-stop-tx">
            {batchMeta.aborted
              ? "ユーザー操作により実行を中断しました"
              : batchMeta.autoRolledBack
              ? "自動 ROLLBACK を実行済み（トランザクション終了）"
              : batchMeta.transactionState === "open" || batchMeta.inTransaction
              ? "トランザクションが開いたままです（未コミット）"
              : batchMeta.transactionState === "unknown"
              ? "トランザクション状態: 不明（判定クエリ取得不可）"
              : "トランザクションは開いていません"}
          </span>
          {(batchMeta.transactionState === "open" ||
            batchMeta.transactionState === "unknown" ||
            batchMeta.inTransaction) &&
            !batchMeta.autoRolledBack &&
            !batchMeta.aborted &&
            onRollbackTx && (
              <button className="error-stop-rb-btn" onClick={onRollbackTx}>
                ROLLBACK を実行
              </button>
            )}
        </div>
      )}

      {/* Row 3: Grid or Message Log */}
      <div className="result-body">
        {compare && sheets.length >= 2 ? (
          <ResultCompareView
            sources={compareSources}
            initialBeforeId={compare.beforeId}
            initialAfterId={compare.afterId}
            columnLogicalMap={columnLogicalMap}
            showLogical={showLogical}
            primaryKeyColumns={primaryKeyColumns}
            onClose={() => setCompare(null)}
          />
        ) : currentSheet && chartView ? (
          <ResultChartView
            result={currentSheet.result}
            columnLogicalMap={columnLogicalMap}
            onSaveSvg={async (svg) => {
              const path = await api.saveFileDialog(
                buildXlsxDefaultFileName(connectionName, "グラフ").replace(/\.xlsx$/, ".svg"),
                [{ name: "SVG 画像", extensions: ["svg"] }]
              );
              if (!path) return;
              try {
                await api.writeTextFile(path, svg);
                onToast(`グラフを保存しました: ${path}`);
              } catch (e) {
                onToast(`保存に失敗しました: ${String(e)}`);
              }
            }}
            onClose={() => setChartView(false)}
          />
        ) : currentSheet && recordView ? (
          <RecordView
            columns={currentSheet.result.columns}
            columnTypes={currentSheet.result.columnTypes}
            columnLogicalMap={columnLogicalMap}
            showLogical={showLogical}
            totalRows={visibleBackingRows.length}
            rowFrom={normSel?.rMin ?? 0}
            rowTo={normSel ? (normSel.rMax > normSel.rMin ? normSel.rMax : normSel.rMin) : 0}
            getRowValues={(vr) => {
              const b = visibleBackingRows[vr];
              return currentSheet.result.columns.map((_, ci) => (b === undefined ? null : getCellValue(b, ci)));
            }}
            isEdited={(vr, ci) => {
              const b = visibleBackingRows[vr];
              return b !== undefined && (b >= rawRowCount || `${b}:${ci}` in edits);
            }}
            onMove={(vr) => {
              const c = normSel?.cMin ?? 0;
              setSelMode("single");
              setSelRange({ r1: vr, c1: c, r2: vr, c2: c });
            }}
            onCopy={(text, label) => {
              navigator.clipboard.writeText(text).catch(() => {});
              onToast(`${label} をコピーしました`);
            }}
            onClose={() => setRecordView(false)}
          />
        ) : currentSheet ? (
          <div
            className="grid-scroll"
            ref={gridScrollRef}
            onScroll={(e) => {
              if (windowed) setGridScrollTop(e.currentTarget.scrollTop);
            }}
            tabIndex={0}
            onKeyDown={(e) => {
              if (editingCell) return;
              const next = moveGridSelection(
                selRange,
                { key: e.key, shift: e.shiftKey, mod: e.metaKey || e.ctrlKey, alt: e.altKey },
                visibleBackingRows.length,
                colCount,
                Math.floor(gridViewH / rowH) - 2
              );
              if (next) {
                e.preventDefault();
                selectByKey(next);
              } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "r") {
                e.preventDefault();
                setRecordView(true);
              } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
                e.preventDefault();
                handleSelectAll();
              } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
                e.preventDefault();
                handleCopyAs(copyFormat);
              } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") {
                e.preventDefault();
                void handlePaste();
              } else if ((e.key === "Enter" || e.key === "F2") && normSel) {
                e.preventDefault();
                handleStartEditActiveCell();
              }
            }}
          >
            <table className="kiri-grid kiri-result-grid">
              <thead>
                <tr>
                  <th
                    className={`row-num-th corner-select-all ${
                      selMode === "all" ? "hdr-selected" : ""
                    }`}
                    title="クリックでシート全体をすべて選択 (⌘A)"
                    onClick={handleSelectAll}
                  >
                    No
                  </th>
                  {currentSheet.result.columns.map((col, ci) => {
                    const lg = columnLogicalMap[col.toLowerCase()];
                    const isSorted = sortCol === ci;
                    const isColSelected =
                      selMode === "all" ||
                      (selMode === "columns" &&
                        !!normSel &&
                        ci >= normSel.cMin &&
                        ci <= normSel.cMax);
                    return (
                      <th
                        key={ci}
                        className={`sortable-th ${isColSelected ? "hdr-selected" : ""} ${
                          isSorted ? "hdr-sorted" : ""
                        }`}
                        style={
                          colWidths[ci]
                            ? { width: colWidths[ci], minWidth: colWidths[ci], maxWidth: colWidths[ci] }
                            : windowed && autoColMinW[ci]
                            ? { minWidth: autoColMinW[ci] }
                            : undefined
                        }
                        title="クリックでソート (昇順 / 降順 / 解除) · Shift+クリックで列選択 · 右端ドラッグで幅調整"
                        onClick={(e) => handleHeaderSortClick(ci, e.shiftKey)}
                      >
                        <div className="th-inner">
                          <div className="th-titles">
                            {showLogical && lg && <div className="th-logic">{lg}</div>}
                            <div className="th-phys">{col}</div>
                          </div>
                          <span className="th-sort-ico">
                            {isSorted ? (
                              sortAsc ? (
                                <ArrowUp size={12} className="ico-blue" />
                              ) : (
                                <ArrowDown size={12} className="ico-blue" />
                              )
                            ) : (
                              <ArrowUpDown size={11} className="th-sort-hint" />
                            )}
                          </span>
                        </div>
                        <span
                          className="th-resizer"
                          onClick={(e) => e.stopPropagation()}
                          onMouseDown={(e) => startColResize(ci, e)}
                          onDoubleClick={(e) => autoFitColWidth(ci, e)}
                        />
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {visibleBackingRows.length === 0 ? (
                  <tr
                    className="row-empty-placeholder"
                    onDoubleClick={() => {
                      if (!isReadOnly) handleAddRow();
                    }}
                    title={editBlock ? `0件 — ${editBlock}` : "ダブルクリックまたは「+」で行を追加"}
                  >
                    <td className="row-num-td">-</td>
                    {currentSheet.result.columns.map((_, ci) => (
                      <td
                        key={ci}
                        className="cell-null"
                        style={
                          colWidths[ci]
                            ? {
                                width: colWidths[ci],
                                minWidth: colWidths[ci],
                                maxWidth: colWidths[ci],
                              }
                            : undefined
                        }
                      >
                        &nbsp;
                      </td>
                    ))}
                  </tr>
                ) : (
                <>
                {winStart > 0 && (
                  <tr className="grid-spacer-row" aria-hidden style={{ height: winStart * rowH }}>
                    <td colSpan={currentSheet.result.columns.length + 1} />
                  </tr>
                )}
                {visibleBackingRows.slice(winStart, winEnd).map((bRow, i) => {
                  const visIdx = winStart + i;
                  const isInserted = bRow >= rawRowCount;
                  const isDeleted = !isInserted && deletedRows.includes(bRow);
                  const isRowInRange =
                    !!normSel && visIdx >= normSel.rMin && visIdx <= normSel.rMax;
                  const isRowFullSelected =
                    isRowInRange && (selMode === "rows" || selMode === "all");
                  return (
                    <tr
                      key={bRow}
                      ref={i === 0 ? firstRowRef : undefined}
                      className={`${isInserted ? "row-inserted" : ""} ${
                        isDeleted ? "row-deleted" : ""
                      }`}
                    >
                      <td
                        className={`row-num-td ${
                          isRowFullSelected
                            ? "row-num-selected"
                            : isRowInRange
                            ? "row-num-active"
                            : ""
                        }`}
                        title="クリックまたはドラッグで行を選択 / ダブルクリックでレコードビュー"
                        onDoubleClick={() => {
                          setSelMode("rows");
                          setSelRange({ r1: visIdx, c1: 0, r2: visIdx, c2: colCount - 1 });
                          setRecordView(true);
                        }}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return;
                          e.preventDefault();
                          // 続けてキーボードで操作できるように、表へフォーカスを移す
                          gridScrollRef.current?.focus({ preventScroll: true });
                          draggingRowsRef.current = true;
                          setSelMode("rows");
                          if (e.shiftKey && selRange) {
                            setSelRange({
                              r1: selRange.r1,
                              c1: 0,
                              r2: visIdx,
                              c2: colCount - 1,
                            });
                          } else {
                            setSelRange({
                              r1: visIdx,
                              c1: 0,
                              r2: visIdx,
                              c2: colCount - 1,
                            });
                          }
                        }}
                        onMouseEnter={() => {
                          if (draggingRowsRef.current) {
                            setSelRange((prev) =>
                              prev
                                ? { ...prev, r2: visIdx, c2: colCount - 1 }
                                : null
                            );
                          }
                        }}
                      >
                        {isDeleted ? "削除" : isInserted ? "+" : visIdx + 1}
                      </td>
                      {currentSheet.result.columns.map((colName, ci) => {
                        const key = `${bRow}:${ci}`;
                        const isEdited = isInserted || key in edits;
                        const val = getCellValue(bRow, ci);
                        const isEditing =
                          editingCell?.backingRow === bRow && editingCell?.c === ci;
                        const isSelected =
                          !!normSel &&
                          visIdx >= normSel.rMin &&
                          visIdx <= normSel.rMax &&
                          ci >= normSel.cMin &&
                          ci <= normSel.cMax;
                        const isFocus =
                          selRange?.r2 === visIdx && selRange?.c2 === ci;
                        const colLow = colName.toLowerCase();
                        const isPkCol = pkSet.has(colLow);
                        const isNnCol = !isPkCol && nnSet.has(colLow);
                        const numAlign = val !== null && !!colNumAlign[ci];
                        return (
                          <td
                            key={ci}
                            className={`${val === null ? "cell-null" : ""} ${
                              numAlign ? "cell-num" : ""
                            } ${isPkCol ? "cell-pk-col" : isNnCol ? "cell-nn-col" : ""} ${
                              isEdited && !isInserted ? "cell-edited" : ""
                            } ${isSelected ? "cell-selected" : ""} ${
                              isFocus ? "cell-focus" : ""
                            }`}
                            style={
                              colWidths[ci]
                                ? {
                                    width: colWidths[ci],
                                    minWidth: colWidths[ci],
                                    maxWidth: colWidths[ci],
                                  }
                                : undefined
                            }
                            title={val !== null && val.length > 36 ? val : undefined}
                            onMouseDown={(e) => {
                              if (e.button !== 0 || isEditing) return;
                              if (e.shiftKey && selRange) {
                                setSelMode("range");
                                setSelRange({ ...selRange, r2: visIdx, c2: ci });
                              } else {
                                draggingSelRef.current = true;
                                setSelMode("single");
                                setSelRange({
                                  r1: visIdx,
                                  c1: ci,
                                  r2: visIdx,
                                  c2: ci,
                                });
                              }
                            }}
                            onMouseEnter={() => {
                              if (draggingSelRef.current) {
                                setSelMode("range");
                                setSelRange((prev) =>
                                  prev ? { ...prev, r2: visIdx, c2: ci } : null
                                );
                              }
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              setSelMode("single");
                              setSelRange({
                                r1: visIdx,
                                c1: ci,
                                r2: visIdx,
                                c2: ci,
                              });
                              setCellCtxMenu({
                                x: e.clientX,
                                y: e.clientY,
                                backingRow: bRow,
                                c: ci,
                              });
                            }}
                            onDoubleClick={() => {
                              if (editBlock) {
                                onToast(editBlock);
                                return;
                              }
                              setEditingCell({
                                backingRow: bRow,
                                c: ci,
                                draft: val ?? "",
                              });
                            }}
                          >
                            {isEditing ? (
                              <input
                                className="inline-cell-input"
                                value={editingCell.draft}
                                autoFocus
                                onFocus={() => {
                                  cancelEditRef.current = false;
                                }}
                                onChange={(e) =>
                                  setEditingCell({
                                    ...editingCell,
                                    draft: e.target.value,
                                  })
                                }
                                onBlur={() => {
                                  if (cancelEditRef.current) {
                                    cancelEditRef.current = false;
                                    return;
                                  }
                                  const nextVal =
                                    editingCell.draft === ""
                                      ? null
                                      : editingCell.draft;
                                  setCellValue(bRow, ci, nextVal);
                                  setEditingCell(null);
                                }}
                                onKeyDown={(e) => {
                                  // 日本語の変換を確定する Enter では編集を終えない
                                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                  if (e.key === "Enter") {
                                    // 表へフォーカスを戻すと、この入力欄の onBlur で値が決まる
                                    e.stopPropagation();
                                    gridScrollRef.current?.focus({ preventScroll: true });
                                  } else if (e.key === "Escape") {
                                    e.stopPropagation();
                                    cancelEditRef.current = true;
                                    setEditingCell(null);
                                    gridScrollRef.current?.focus({ preventScroll: true });
                                  }
                                }}
                              />
                            ) : val === null ? (
                              "(NULL)"
                            ) : (
                              val
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
                {winEnd < totalVisRows && (
                  <tr
                    className="grid-spacer-row"
                    aria-hidden
                    style={{ height: (totalVisRows - winEnd) * rowH }}
                  >
                    <td colSpan={currentSheet.result.columns.length + 1} />
                  </tr>
                )}
                </>
                )}
              </tbody>
            </table>
          </div>
        ) : activeTab === sheets.length + 1 ? (
          <div className={explainResult && !explainResult.isError ? "explain-host" : "grid-scroll"}>
            {!explainResult ? (
              <pre className="message-log">
                ツールバーの「? (EXPLAIN)」ボタンまたはこの「実行計画」タブをクリックすると、現在のSQLの実行計画を表示します。
              </pre>
            ) : explainResult.isError ? (
              <pre className="message-log">{explainResult.statusMessage}</pre>
            ) : (
              <ExplainPlanView result={explainResult} />
            )}
          </div>
        ) : (
          <pre className="message-log" ref={msgPreRef}>
            {messageLogText}
          </pre>
        )}
      </div>

      {/* Cell Context Menu */}
      {cellCtxMenu && currentSheet && (
        <div
          className="ctx-menu"
          style={{ left: cellCtxMenu.x, top: cellCtxMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            disabled={isReadOnly}
            onClick={() => {
              const curVal = getCellValue(cellCtxMenu.backingRow, cellCtxMenu.c);
              setEditingCell({
                backingRow: cellCtxMenu.backingRow,
                c: cellCtxMenu.c,
                draft: curVal ?? "",
              });
              setCellCtxMenu(null);
            }}
          >
            このセルを編集
          </button>
          <button
            disabled={isReadOnly}
            onClick={() => {
              const curVal = getCellValue(cellCtxMenu.backingRow, cellCtxMenu.c);
              setZoomEditor({
                backingRow: cellCtxMenu.backingRow,
                c: cellCtxMenu.c,
                colName: currentSheet.result.columns[cellCtxMenu.c] ?? "",
                draft: curVal ?? "",
              });
              setCellCtxMenu(null);
            }}
          >
            このセルを拡大編集 (長文・JSON向け)...
          </button>
          <button
            disabled={isReadOnly}
            onClick={() => {
              setCellValue(cellCtxMenu.backingRow, cellCtxMenu.c, null);
              setCellCtxMenu(null);
            }}
          >
            NULL を設定
          </button>
          <div className="ctx-sep" />
          <button
            onClick={() => {
              handleSelectAll();
              setCellCtxMenu(null);
            }}
          >
            シート全体をすべて選択 (⌘A)
          </button>
          <button
            onClick={() => {
              handleCopyAs(copyFormat);
              setCellCtxMenu(null);
            }}
          >
            コピー — {extractorLabel(copyFormat)} (⌘C)
          </button>
          {copyFormat !== "excel" && (
            <button
              onClick={() => {
                handleCopyExcel();
                setCellCtxMenu(null);
              }}
            >
              Excel書式付きでコピー
            </button>
          )}
          <button
            onClick={() => {
              handleCopyValuesOnly();
              setCellCtxMenu(null);
            }}
          >
            値のみコピー (ヘッダなし)
          </button>
          <button
            disabled={isReadOnly}
            onClick={() => {
              void handlePaste();
              setCellCtxMenu(null);
            }}
          >
            Excel などから貼り付け (⌘V)
          </button>
          <button
            onClick={() => {
              handleCopyInClause();
              setCellCtxMenu(null);
            }}
          >
            IN ('a', 'b') 形式でコピー
          </button>
          <button
            onClick={() => {
              handleCopyMarkdown();
              setCellCtxMenu(null);
            }}
          >
            Markdown テーブル形式でコピー
          </button>
          <div className="ctx-sep" />
          <button
            disabled={isReadOnly}
            onClick={() => {
              handleAddRow();
              setCellCtxMenu(null);
            }}
          >
            新規行を追加
          </button>
          <button
            disabled={isReadOnly}
            onClick={() => {
              handleDeleteRowToggle();
              setCellCtxMenu(null);
            }}
          >
            選択行の削除マーク切替
          </button>
        </div>
      )}

      {/* Cell Zoom / Multi-line Popup Editor */}
      {zoomEditor && (
        <div className="modal-backdrop" onClick={() => setZoomEditor(null)}>
          <div className="modal-card cell-zoom-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>セル拡大編集 — {zoomEditor.colName}</h3>
              <button className="icon-mini-btn" onClick={() => setZoomEditor(null)}>
                <X size={16} />
              </button>
            </div>
            <textarea
              className="cell-zoom-textarea"
              value={zoomEditor.draft}
              onChange={(e) => setZoomEditor({ ...zoomEditor, draft: e.target.value })}
              autoFocus
            />
            <div className="modal-footer space-between">
              <div style={{ display: "flex", gap: "8px" }}>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    try {
                      const parsed = JSON.parse(zoomEditor.draft);
                      setZoomEditor({
                        ...zoomEditor,
                        draft: JSON.stringify(parsed, null, 2),
                      });
                    } catch {
                      onToast("有効な JSON ではありません。");
                    }
                  }}
                >
                  JSON 整形
                </button>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    setCellValue(zoomEditor.backingRow, zoomEditor.c, null);
                    setZoomEditor(null);
                  }}
                >
                  NULL に設定
                </button>
              </div>
              <div style={{ display: "flex", gap: "8px" }}>
                <button className="btn-secondary" onClick={() => setZoomEditor(null)}>
                  キャンセル
                </button>
                <button
                  className="btn-primary"
                  onClick={() => {
                    setCellValue(zoomEditor.backingRow, zoomEditor.c, zoomEditor.draft);
                    setZoomEditor(null);
                  }}
                >
                  適用
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
