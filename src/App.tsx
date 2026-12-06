import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlignLeft,
  ArrowLeftRight,
  CheckCircle2,
  ChevronDown,
  ClipboardPaste,
  Clock,
  Copy,
  Database,
  Download,
  Ellipsis,
  Eye,
  FilePlus,
  FileText,
  FolderOpen,
  GitBranch,
  GitCompare,
  Hash,
  HelpCircle,
  IndentDecrease,
  IndentIncrease,
  Lock,
  LockOpen,
  Network,
  PanelLeft,
  Play,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  Save,
  Scissors,
  Search,
  Sparkles,
  Star,
  Table2,
  Undo2,
  X,
  XCircle,
} from "lucide-react";
import { api } from "./api";
import { ConnectionModal } from "./components/ConnectionModal";
import { CsvInsertModal } from "./components/CsvInsertModal";
import { DataDiffModal } from "./components/DataDiffModal";
import { DummyDataModal } from "./components/DummyDataModal";
import { ErDiagramPane } from "./components/ErDiagramPane";
import { MigrationDdlModal } from "./components/MigrationDdlModal";
import { ResultPane, type BatchStatusMeta } from "./components/ResultPane";
import { SqlBatchRunModal } from "./components/SqlBatchRunModal";
import { SqlCompareModal } from "./components/SqlCompareModal";
import { SqlDumpModal } from "./components/SqlDumpModal";
import { SqlEditorPane, type SqlEditorHandle } from "./components/SqlEditorPane";
import { TableEditorPane } from "./components/TableEditorPane";
import { formatBasicSql } from "./excelClipboard";
import { generateInteractiveErHtml, generateSchemaHtml, generateSchemaMarkdown } from "./schemaDocExport";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { relaunch } from "@tauri-apps/plugin-process";
import { check } from "@tauri-apps/plugin-updater";
import {
  assessSqlSafety,
  extractBindParameters,
  normalizeSqlDelimiter,
  substituteBindParameters,
  type BindInputValue,
  type SqlSafetyAssessment,
} from "./sqlSafetyAndBind";
import {
  ENV_META,
  resolveProfileAccent,
  type ConnectionProfile,
  type HistoryEntry,
  type QueryResult,
  type SchemaSnapshot,
  type SqlDelimiter,
  type SqlProgressEvent,
  type SqlTabDoc,
  type TableMeta,
} from "./types";

const SESSION_KEY = "kirisql.workspace.tabs.v1";
const FAV_KEY = "kirisql.favorites.v1";
const EMPTY_TABLES: TableMeta[] = [];

const makeTab = (seq: number, boundProfileId: string | null): SqlTabDoc => ({
  id: crypto.randomUUID(),
  kind: "sql",
  title: `Query-${seq}`,
  sql: "",
  tableMeta: null,
  boundProfileId,
  isDirty: false,
  lastBatch: [],
  lastTotalMs: 0,
  errorLocation: null,
});

function loadInitialTabs(): SqlTabDoc[] {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { title: string; sql: string; boundProfileId: string | null }[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((p) => ({
          id: crypto.randomUUID(),
          kind: "sql",
          title: p.title || "Query-1",
          sql: p.sql || "",
          tableMeta: null,
          boundProfileId: p.boundProfileId ?? null,
          isDirty: false,
          lastBatch: [],
          lastTotalMs: 0,
          errorLocation: null,
        }));
      }
    }
  } catch {}
  return [makeTab(1, null)];
}

export const App: React.FC = () => {
  const [themeMode, setThemeMode] = useState<"system" | "light" | "dark">(() => {
    const saved = localStorage.getItem("kirisql.theme.v2");
    return saved === "light" || saved === "dark" ? saved : "system";
  });
  const [osDark, setOsDark] = useState<boolean>(() =>
    typeof window !== "undefined" && window.matchMedia
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false
  );
  const dark = themeMode === "system" ? osDark : themeMode === "dark";
  const [profiles, setProfiles] = useState<ConnectionProfile[]>([]);
  const [sessions, setSessions] = useState<Record<string, SchemaSnapshot>>({});
  const [connectingIds, setConnectingIds] = useState<Record<string, boolean>>({});

  const [tabs, setTabs] = useState<SqlTabDoc[]>(() => loadInitialTabs());
  const [activeTabId, setActiveTabId] = useState<string>("");
  const tabSeqRef = useRef<number>(tabs.length);
  const editorRef = useRef<SqlEditorHandle | null>(null);

  // Draggable layout state (matching Swift KiriSQL)
  const [sidebarVisible, setSidebarVisible] = useState<boolean>(true);
  const [sidebarWidth, setSidebarWidth] = useState<number>(320);
  const [editorRatio, setEditorRatio] = useState<number>(0.46);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);

  const [execMode, setExecMode] = useState<"caret" | "from_caret" | "all" | "procedure">("caret");
  const [treeFilter, setTreeFilter] = useState<string>("");
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({});
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(FAV_KEY) || "[]");
    } catch {
      return [];
    }
  });
  const [recentTables, setRecentTables] = useState<Record<string, string[]>>({});
  const [selectedTable, setSelectedTable] = useState<{
    profileId: string;
    table: TableMeta;
  } | null>(null);
  const [inspectorTab, setInspectorTab] = useState<"props" | "ddl" | "cols">("cols");
  const [selectedDdl, setSelectedDdl] = useState<string>("");
  const [hoverTip, setHoverTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    profileId: string;
    table: TableMeta;
  } | null>(null);

  const [progressByTab, setProgressByTab] = useState<Record<string, SqlProgressEvent | null>>({});
  const [statusMessage, setStatusMessage] = useState<string>(
    "データベースツリーの表示と非表示を切り替えるには F12 を押します。"
  );
  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({
    line: 1,
    col: 1,
  });

  const [showConnModal, setShowConnModal] = useState<boolean>(false);
  const [showTableSearchModal, setShowTableSearchModal] = useState<boolean>(false);
  const [tableSearchQuery, setTableSearchQuery] = useState<string>("");
  const [tableSearchProfileId, setTableSearchProfileId] = useState<string>("__all__");
  const [tableSearchSchema, setTableSearchSchema] = useState<string>("__all__");
  const [tableSearchType, setTableSearchType] = useState<"all" | "TABLE" | "VIEW">("all");
  const [tableSearchIndex, setTableSearchIndex] = useState<number>(0);
  const tableSearchInputRef = useRef<HTMLInputElement | null>(null);
  const tableSearchListRef = useRef<HTMLDivElement | null>(null);
  const [showCsvModal, setShowCsvModal] = useState<boolean>(false);
  const [showBatchRunModal, setShowBatchRunModal] = useState<boolean>(false);
  const [showDumpModal, setShowDumpModal] = useState<boolean>(false);
  const [dumpPreselect, setDumpPreselect] = useState<string | null>(null);
  const [showCompareModal, setShowCompareModal] = useState<boolean>(false);
  const [showDataDiffModal, setShowDataDiffModal] = useState<boolean>(false);
  const [showMigrationModal, setShowMigrationModal] = useState<boolean>(false);
  const [showDummyModal, setShowDummyModal] = useState<boolean>(false);
  const [dummyPreselect, setDummyPreselect] = useState<string | null>(null);
  const [docMenuOpen, setDocMenuOpen] = useState<boolean>(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState<boolean>(false);
  const [connDropOpen, setConnDropOpen] = useState<boolean>(false);
  const [runDropOpen, setRunDropOpen] = useState<boolean>(false);
  const [inspectorVisible, setInspectorVisible] = useState<boolean>(true);
  const [showHistoryModal, setShowHistoryModal] = useState<boolean>(false);
  const [historyItems, setHistoryItems] = useState<HistoryEntry[]>([]);
  const [explainByTab, setExplainByTab] = useState<Record<string, QueryResult | null>>({});
  const [sqlDelimiter, setSqlDelimiter] = useState<SqlDelimiter>(
    () => (localStorage.getItem("kirisql.sqlDelimiter") as SqlDelimiter) || ";"
  );
  const [rollbackOnError, setRollbackOnError] = useState<boolean>(
    () => localStorage.getItem("kirisql.rollbackOnError") === "1"
  );
  const [txStateByTab, setTxStateByTab] = useState<Record<string, BatchStatusMeta>>({});
  const [delimMenuOpen, setDelimMenuOpen] = useState<boolean>(false);
  const lastBindValuesRef = useRef<Record<string, BindInputValue>>({});
  const [pendingBind, setPendingBind] = useState<{
    params: string[];
    values: Record<string, BindInputValue>;
    rawSql: string;
    selStart: number;
    selEnd: number | null;
  } | null>(null);
  const [pendingSafety, setPendingSafety] = useState<{
    assessment: SqlSafetyAssessment;
    resolvedSql: string;
    selStart: number;
    selEnd: number | null;
  } | null>(null);
  const executingTabsRef = useRef<Set<string>>(new Set());
  const [executingTabs, setExecutingTabs] = useState<Record<string, boolean>>({});
  const sessionPasswordsRef = useRef<Record<string, string>>({});
  const [pendingPwdPrompt, setPendingPwdPrompt] = useState<{
    profile: ConnectionProfile;
    draft: string;
    resolve: (pwd: string | null) => void;
  } | null>(null);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId]
  );

  useEffect(() => {
    if (!activeTabId && tabs[0]) setActiveTabId(tabs[0].id);
  }, [tabs, activeTabId]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (ev: MediaQueryListEvent) => setOsDark(ev.matches);
    setOsDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    try {
      localStorage.setItem("kirisql.theme.v2", themeMode);
    } catch {}
  }, [dark, themeMode]);

  // Persist SQL tabs automatically (debounced + size-capped + QuotaExceededError-safe)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const sqlTabs = tabs
          .filter((t) => t.kind === "sql")
          .map((t) => ({
            title: t.title,
            sql: t.sql.length <= 120_000 ? t.sql : t.sql.slice(0, 120_000),
            boundProfileId: t.boundProfileId,
          }));
        if (sqlTabs.length > 0) {
          const serialized = JSON.stringify(sqlTabs);
          if (serialized.length <= 1_500_000) {
            localStorage.setItem(SESSION_KEY, serialized);
          }
        }
      } catch {
        // Ignore storage quota errors so pasting large SQL files never crashes the UI
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [tabs]);

  // Global keyboard shortcuts (F12 sidebar toggle, Esc & outside-click dismiss all popups)
  useEffect(() => {
    const closeAllPopups = () => {
      setCtxMenu(null);
      setDocMenuOpen(false);
      setMoreMenuOpen(false);
      setConnDropOpen(false);
      setRunDropOpen(false);
      setDelimMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        closeAllPopups();
        setTableSearchIndex(0);
        setShowTableSearchModal(true);
        window.setTimeout(() => tableSearchInputRef.current?.focus(), 0);
      } else if (e.key === "F12") {
        e.preventDefault();
        setSidebarVisible((v) => !v);
      } else if (e.key === "F1") {
        e.preventDefault();
        api.openHelpHtml().catch((err) => setStatusMessage(`ヘルプ起動エラー: ${String(err)}`));
      } else if (e.key === "Escape") {
        closeAllPopups();
        setShowTableSearchModal(false);
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target;
      if (
        !(target instanceof Element) ||
        !target.closest(
          ".dropdown-anchor, .split-run-wrap, .a5-conn-bar-wrap, .status-delim-wrap, .ctx-menu, .popup-menu"
        )
      ) {
        closeAllPopups();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("blur", closeAllPopups);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("blur", closeAllPopups);
    };
  }, []);

  useEffect(() => {
    api
      .loadProfiles()
      .then((list) => setProfiles(list))
      .catch(() => {});

    let unlisten: (() => void) | undefined;
    api
      .onSqlProgress((ev) => {
        setProgressByTab((prev) => ({
          ...prev,
          [ev.tabId]: ev.done ? null : ev,
        }));
        if (!ev.done) {
          setStatusMessage(
            `実行中 (${ev.currentIndex + 1}/${ev.totalCount}) — ${ev.preview}`
          );
        }
      })
      .then((u) => {
        unlisten = u;
      })
      .catch(() => {});

    return () => {
      unlisten?.();
    };
  }, []);

  const activeProfile = useMemo(() => {
    if (!activeTab?.boundProfileId) return null;
    return profiles.find((p) => p.id === activeTab.boundProfileId) ?? null;
  }, [activeTab, profiles]);

  const activeSession = useMemo(() => {
    if (!activeProfile) return null;
    return sessions[activeProfile.id] ?? null;
  }, [activeProfile, sessions]);

  const columnLogicalMap = useMemo(() => {
    const map: Record<string, string> = {};
    if (!activeSession) return map;
    for (const t of activeSession.tables) {
      for (const c of t.columns) {
        if (c.logicalComment) map[c.name.toLowerCase()] = c.logicalComment;
      }
    }
    return map;
  }, [activeSession]);

  const updateActiveTab = useCallback(
    (patch: Partial<SqlTabDoc>) => {
      setTabs((prev) =>
        prev.map((t) => (t.id === activeTab.id ? { ...t, ...patch } : t))
      );
    },
    [activeTab?.id]
  );

  const toggleNode = (key: string) =>
    setExpandedNodes((prev) => ({ ...prev, [key]: !prev[key] }));

  const toggleFavorite = (tableName: string) => {
    setFavorites((prev) => {
      const next = prev.includes(tableName)
        ? prev.filter((x) => x !== tableName)
        : [...prev, tableName];
      localStorage.setItem(FAV_KEY, JSON.stringify(next));
      return next;
    });
  };

  const handleSaveProfiles = async (next: ConnectionProfile[]) => {
    const synced: ConnectionProfile[] = [];
    for (const p of next) {
      const s = sessions[p.id];
      if (s && s.isReadOnly !== p.isReadOnly) {
        try {
          await api.setReadOnly(p.id, p.isReadOnly);
          setSessions((prev) => ({
            ...prev,
            [p.id]: { ...prev[p.id], isReadOnly: p.isReadOnly },
          }));
          synced.push(p);
        } catch (e) {
          setStatusMessage(`[${p.name}] ${String(e)}`);
          synced.push({ ...p, isReadOnly: s.isReadOnly });
        }
      } else {
        synced.push(p);
      }
    }
    setProfiles(synced);
    await api.saveProfiles(synced);
  };

  const requestPasswordForProfile = useCallback(
    (profile: ConnectionProfile): Promise<string | null> =>
      new Promise((resolve) => {
        setPendingPwdPrompt({ profile, draft: "", resolve });
      }),
    []
  );

  const handleConnectProfile = useCallback(
    async (profile: ConnectionProfile): Promise<SchemaSnapshot | null> => {
      let effectiveProfile = profile;
      if (profile.engine !== "sqlite" && !profile.savePassword) {
        const cached = sessionPasswordsRef.current[profile.id];
        if (profile.password) {
          sessionPasswordsRef.current[profile.id] = profile.password;
        } else if (cached !== undefined) {
          effectiveProfile = { ...profile, password: cached };
        } else {
          const entered = await requestPasswordForProfile(profile);
          if (entered === null) {
            setStatusMessage(`${profile.name} への接続をキャンセルしました。`);
            return null;
          }
          sessionPasswordsRef.current[profile.id] = entered;
          effectiveProfile = { ...profile, password: entered };
        }
      }
      setConnectingIds((prev) => ({ ...prev, [profile.id]: true }));
      setStatusMessage(`${profile.name} へ接続中...`);
      try {
        const snap = await api.connectDatabase(effectiveProfile);
        setSessions((prev) => ({ ...prev, [profile.id]: snap }));
        setExpandedNodes((prev) => ({
          ...prev,
          [`conn:${profile.id}`]: true,
          [`sc:${profile.id}:${snap.activeSchema}`]: true,
          [`tbls:${profile.id}:${snap.activeSchema}`]: true,
        }));
        updateActiveTab({ boundProfileId: profile.id });
        setStatusMessage(
          `${profile.name} へ接続完了 — テーブル ${snap.tables.length} 件を取得しました。`
        );
        return snap;
      } catch (e) {
        if (!profile.savePassword) {
          delete sessionPasswordsRef.current[profile.id];
        }
        updateActiveTab({ boundProfileId: profile.id });
        setStatusMessage(`接続エラー: ${String(e)}`);
        return null;
      } finally {
        setConnectingIds((prev) => ({ ...prev, [profile.id]: false }));
      }
    },
    [requestPasswordForProfile, updateActiveTab]
  );

  const handleDisconnectProfile = async (profileId: string) => {
    await api.disconnectDatabase(profileId).catch(() => {});
    delete sessionPasswordsRef.current[profileId];
    setSessions((prev) => {
      const next = { ...prev };
      delete next[profileId];
      return next;
    });
    const prof = profiles.find((p) => p.id === profileId);
    setStatusMessage(`「${prof?.name ?? "接続"}」を切断しました。`);
  };

  const handleRefreshSchema = async (profileId?: string) => {
    const pid = profileId ?? activeProfile?.id;
    if (!pid || !sessions[pid]) return;
    setStatusMessage("スキーマを再取得中...");
    try {
      const snap = await api.refreshSchema(pid);
      setSessions((prev) => ({ ...prev, [pid]: snap }));
      setStatusMessage(`スキーマ再取得完了（テーブル ${snap.tables.length} 件）`);
    } catch (e) {
      setStatusMessage(`再取得エラー: ${String(e)}`);
    }
  };

  const handleToggleReadOnly = async () => {
    if (!activeProfile) return;
    const currentRo = activeSession ? activeSession.isReadOnly : activeProfile.isReadOnly;
    const nextRo = !currentRo;
    try {
      if (activeSession) {
        await api.setReadOnly(activeProfile.id, nextRo);
        setSessions((prev) => ({
          ...prev,
          [activeProfile.id]: { ...prev[activeProfile.id], isReadOnly: nextRo },
        }));
      }
      const nextProfiles = profiles.map((p) =>
        p.id === activeProfile.id ? { ...p, isReadOnly: nextRo } : p
      );
      setProfiles(nextProfiles);
      await api.saveProfiles(nextProfiles);
      setStatusMessage(
        nextRo
          ? `[${activeProfile.name}] 読み取り専用保護ロックを有効化しました (READ ONLY)`
          : `[${activeProfile.name}] 保護ロックを解除しました${activeSession ? " (DBセッションも READ WRITE へ切替)" : ""}`
      );
    } catch (e) {
      setStatusMessage(`保護ロック切替エラー: ${String(e)}`);
    }
  };

  const handleCancelExecution = useCallback(() => {
    const tabId = activeTab.id;
    api.cancelSqlBatch(tabId).catch(() => {});
    setStatusMessage("SQL実行の中断を要求しました...");
  }, [activeTab.id]);

  const executeResolvedBatch = useCallback(
    async (
      resolvedSql: string,
      selStart: number,
      selEnd: number | null,
      sessionOverride?: SchemaSnapshot
    ) => {
      if (!activeProfile) return;
      const tabId = activeTab.id;
      if (executingTabsRef.current.has(tabId)) {
        setStatusMessage("このタブではすでにSQLを実行中です。完了を待つか「中断」を押してください。");
        return;
      }
      executingTabsRef.current.add(tabId);
      setExecutingTabs((prev) => ({ ...prev, [tabId]: true }));
      try {
        let sess = sessionOverride ?? activeSession;
        if (!sess) {
          sess = await handleConnectProfile(activeProfile);
          if (!sess) return;
        }
        const normalized = normalizeSqlDelimiter(resolvedSql, sqlDelimiter);
        updateActiveTab({ errorLocation: null });
        const runOnce = () =>
          api.executeSqlBatch({
            profileId: activeProfile.id,
            tabId,
            fullText: normalized,
            selectedStart: selStart,
            selectedEnd: selEnd,
            mode: execMode,
            stopOnError: true,
            rollbackOnError,
          });
        let res;
        try {
          res = await runOnce();
        } catch (err1) {
          const msg = String(err1);
          const isConnDropped =
            /未接続|切断|broken pipe|connection reset|gone away|closed|eof|timed out|connection refused/i.test(
              msg
            );
          if (isConnDropped) {
            setStatusMessage(`[${activeProfile.name}] 接続が切れていたため自動再接続中...`);
            const reconnected = await handleConnectProfile(activeProfile);
            if (!reconnected) return;
            res = await runOnce();
          } else {
            throw err1;
          }
        }
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  lastBatch: res.items,
                  lastTotalMs: res.totalMs,
                  errorLocation: res.firstError,
                }
              : t
          )
        );
        const txState =
          res.transactionState ?? (res.inTransaction ? "open" : "closed");
        setTxStateByTab((prev) => ({
          ...prev,
          [tabId]: {
            totalStatements: res.totalStatements ?? res.items.length,
            stoppedAtIndex: res.stoppedAtIndex ?? null,
            inTransaction: res.inTransaction ?? false,
            transactionState: txState,
            autoRolledBack: res.autoRolledBack ?? false,
            aborted: res.aborted ?? false,
          },
        }));
        if (res.aborted) {
          setStatusMessage(
            `[${activeProfile.name}] SQL実行を中断しました（タブ接続をリセット済み）`
          );
        } else if (res.stoppedAtIndex != null) {
          const txHint = res.autoRolledBack
            ? "自動ROLLBACK済"
            : txState === "open"
            ? "トランザクション継続中（未コミット）"
            : txState === "unknown"
            ? "トランザクション状態: 不明"
            : "トランザクション未開始";
          const lineHint = res.firstError ? `${res.firstError.lineNumber}行目 · ` : "";
          setStatusMessage(
            `[${activeProfile.name}] #${res.stoppedAtIndex}/${res.totalStatements} 文目でエラー停止 (${lineHint}${txHint})`
          );
        } else if (res.firstError) {
          setStatusMessage(
            `[${activeProfile.name}] エラー発生 (${res.firstError.lineNumber}行目) — ${res.firstError.message}`
          );
        } else {
          setStatusMessage(
            `[${activeProfile.name}] SQL実行完了 (${res.items.length} 文, ${res.totalMs.toFixed(1)} ms)${res.inTransaction ? " [TX進行中]" : ""}`
          );
        }
      } catch (e) {
        setStatusMessage(`実行エラー: ${String(e)}`);
      } finally {
        executingTabsRef.current.delete(tabId);
        setExecutingTabs((prev) => ({ ...prev, [tabId]: false }));
      }
    },
    [
      activeProfile,
      activeSession,
      activeTab.id,
      execMode,
      handleConnectProfile,
      rollbackOnError,
      sqlDelimiter,
      updateActiveTab,
    ]
  );

  const checkSafetyThenExecute = useCallback(
    (
      resolvedSql: string,
      selStart: number,
      selEnd: number | null,
      sessionOverride?: SchemaSnapshot
    ) => {
      if (!activeProfile) return;
      const sess = sessionOverride ?? activeSession;
      if (!sess) return;
      if (!sess.isReadOnly) {
        const targetSlice =
          selEnd !== null && selEnd > selStart
            ? resolvedSql.slice(selStart, selEnd)
            : resolvedSql;
        const assessment = assessSqlSafety(
          normalizeSqlDelimiter(targetSlice, sqlDelimiter),
          activeProfile.environment,
          activeProfile.engine
        );
        if (assessment.requiresConfirm) {
          setPendingSafety({ assessment, resolvedSql, selStart, selEnd });
          return;
        }
      }
      executeResolvedBatch(resolvedSql, selStart, selEnd, sess);
    },
    [activeProfile, activeSession, sqlDelimiter, executeResolvedBatch]
  );

  const handleExecuteSql = useCallback(async () => {
    if (!activeProfile) {
      setStatusMessage("接続先が未選択です。上部のDBプルダウンから接続先を選んでください。");
      return;
    }
    if (activeTab.kind !== "sql") return;
    if (executingTabsRef.current.has(activeTab.id)) {
      setStatusMessage("このタブではすでにSQLを実行中です。完了を待つか「中断」を押してください。");
      return;
    }
    let sess = activeSession;
    if (!sess) {
      sess = await handleConnectProfile(activeProfile);
      if (!sess) return;
    }
    const sel = editorRef.current?.getSelection() ?? { start: 0, end: 0 };
    const selEnd = sel.end > sel.start ? sel.end : null;
    const fullText = activeTab.sql;
    const targetSlice = selEnd !== null ? fullText.slice(sel.start, selEnd) : fullText;
    const bindParams = extractBindParameters(targetSlice, activeProfile.engine);
    if (bindParams.length > 0) {
      const initVals: Record<string, BindInputValue> = {};
      for (const p of bindParams) {
        initVals[p] = lastBindValuesRef.current[p] ?? {
          value: "",
          isNull: false,
          isRaw: false,
        };
      }
      setPendingBind({
        params: bindParams,
        values: initVals,
        rawSql: fullText,
        selStart: sel.start,
        selEnd,
      });
      return;
    }
    checkSafetyThenExecute(fullText, sel.start, selEnd, sess);
  }, [activeProfile, activeSession, activeTab, checkSafetyThenExecute, handleConnectProfile]);

  const handleExecuteExplain = async () => {
    if (!activeProfile || activeTab.kind !== "sql") return;
    if (!activeTab.sql.trim()) {
      setStatusMessage("EXPLAIN 対象のSQL文がありません。");
      return;
    }
    if (!activeSession) {
      const sess = await handleConnectProfile(activeProfile);
      if (!sess) return;
    }
    try {
      const res = await api.executeExplain(activeProfile.id, activeTab.sql);
      setExplainByTab((prev) => ({ ...prev, [activeTab.id]: res }));
      setStatusMessage(`EXPLAIN 実行計画を取得しました (${res.executionTimeMs.toFixed(1)} ms)`);
    } catch (e) {
      setStatusMessage(`EXPLAIN エラー: ${String(e)}`);
    }
  };

  const handleTxCommand = async (cmd: "COMMIT;" | "ROLLBACK;") => {
    if (!activeProfile) return;
    if (executingTabsRef.current.has(activeTab.id)) {
      setStatusMessage("SQL実行中のためトランザクション操作を実行できません。完了または中断後に再度お試しください。");
      return;
    }
    if (!activeSession) {
      const sess = await handleConnectProfile(activeProfile);
      if (!sess) return;
    }
    try {
      const res = await api.executeSqlBatch({
        profileId: activeProfile.id,
        tabId: activeTab.id,
        fullText: cmd,
        selectedStart: null,
        selectedEnd: null,
        mode: "all",
        stopOnError: true,
        rollbackOnError: false,
      });
      setTxStateByTab((prev) => ({
        ...prev,
        [activeTab.id]: {
          totalStatements: res.totalStatements ?? res.items.length,
          stoppedAtIndex: null,
          inTransaction: res.inTransaction ?? false,
          transactionState: res.transactionState ?? (res.inTransaction ? "open" : "closed"),
          autoRolledBack: false,
        },
      }));
      setStatusMessage(`[${activeProfile.name}] ${cmd} を実行しました。`);
    } catch (e) {
      setStatusMessage(String(e));
    }
  };

  const handleAddTab = (
    initialSql = "",
    titleOverride?: string,
    boundId?: string | null,
    filePath?: string | null
  ) => {
    tabSeqRef.current += 1;
    const t = makeTab(tabSeqRef.current, boundId !== undefined ? boundId : activeProfile?.id ?? null);
    if (initialSql) t.sql = initialSql;
    if (titleOverride) t.title = titleOverride;
    if (filePath) t.filePath = filePath;
    setTabs((prev) => [...prev, t]);
    setActiveTabId(t.id);
  };

  const handleOpenTableEditorTab = (profileId: string, tbl: TableMeta) => {
    setRecentTables((prev) => {
      const cur = (prev[profileId] ?? []).filter((n) => n !== tbl.name);
      return { ...prev, [profileId]: [tbl.name, ...cur].slice(0, 10) };
    });
    const existing = tabs.find(
      (t) =>
        t.kind === "table" &&
        t.boundProfileId === profileId &&
        t.tableMeta?.name === tbl.name &&
        t.tableMeta?.schema === tbl.schema
    );
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const newTab: SqlTabDoc = {
      id: crypto.randomUUID(),
      kind: "table",
      title: tbl.schema && tbl.schema !== "main" ? `${tbl.schema}.${tbl.name}` : tbl.name,
      sql: "",
      tableMeta: tbl,
      boundProfileId: profileId,
      isDirty: false,
      lastBatch: [],
      lastTotalMs: 0,
      errorLocation: null,
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
  };

  const handleOpenErTab = (profileId?: string | null) => {
    const pid = profileId ?? activeProfile?.id ?? null;
    if (!pid || !sessions[pid]) {
      setStatusMessage("データベース未接続のため ER 図を開けません。");
      return;
    }
    const existing = tabs.find((t) => t.kind === "er" && t.boundProfileId === pid);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const prof = profiles.find((p) => p.id === pid);
    const newTab: SqlTabDoc = {
      id: crypto.randomUUID(),
      kind: "er",
      title: `ER図 (${prof?.name ?? "DB"})`,
      sql: "",
      tableMeta: null,
      boundProfileId: pid,
      isDirty: false,
      lastBatch: [],
      lastTotalMs: 0,
      errorLocation: null,
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
  };

  const handleExportSchemaDoc = async (fmt: "xlsx" | "md" | "html" | "er-html" | "er-xlsx") => {
    setDocMenuOpen(false);
    if (!activeProfile || !activeSession) return;
    const dbName = activeProfile.name;
    if (fmt === "er-html") {
      const path = await api.saveFileDialog(`${dbName} ER図.html`, [
        { name: "HTML", extensions: ["html"] },
      ]);
      if (!path) return;
      try {
        const html = generateInteractiveErHtml({
          dbName,
          tables: activeSession.tables,
          indexes: activeSession.indexes ?? [],
        });
        await api.writeTextFile(path, html);
        setStatusMessage(`ER図 (HTML) を出力しました: ${path.split("/").pop()}`);
      } catch (e) {
        setStatusMessage(`ER図HTML出力エラー: ${String(e)}`);
      }
      return;
    }
    if (fmt === "er-xlsx") {
      const path = await api.saveFileDialog(`${dbName} ER図.xlsx`, [
        { name: "Excel", extensions: ["xlsx"] },
      ]);
      if (!path) return;
      try {
        await api.exportErXlsx(path, dbName, activeSession.tables);
        setStatusMessage(`ER図 (Excel) を出力しました: ${path.split("/").pop()}`);
      } catch (e) {
        setStatusMessage(`ER図Excel出力エラー: ${String(e)}`);
      }
      return;
    }
    const path = await api.saveFileDialog(`${dbName}_テーブル定義書.${fmt}`, [
      { name: fmt.toUpperCase(), extensions: [fmt] },
    ]);
    if (!path) return;
    try {
      if (fmt === "xlsx") {
        await api.exportSchemaDocXlsx(path, dbName, activeSession.tables);
      } else if (fmt === "md") {
        await api.writeTextFile(path, generateSchemaMarkdown(dbName, activeSession.tables));
      } else {
        await api.writeTextFile(path, generateSchemaHtml(dbName, activeSession.tables));
      }
      setStatusMessage(`テーブル定義書 (.${fmt}) を出力しました: ${path.split("/").pop()}`);
    } catch (e) {
      setStatusMessage(`定義書出力エラー: ${String(e)}`);
    }
  };

  const handleCloseTab = (id: string) => {
    const closing = tabs.find((t) => t.id === id);
    if (closing?.kind === "sql" && closing.isDirty && closing.sql.trim().length > 0) {
      const ok = window.confirm(
        `「${closing.title}」には未保存の変更があります。保存せずに閉じてもよろしいですか？`
      );
      if (!ok) return;
    }
    if (closing?.boundProfileId) {
      api.closeTabConnection(closing.boundProfileId, closing.id).catch(() => {});
    }
    setTxStateByTab((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    if (tabs.length <= 1) {
      updateActiveTab({
        kind: "sql",
        title: "Query-1",
        sql: "",
        filePath: null,
        isDirty: false,
        tableMeta: null,
        lastBatch: [],
        lastTotalMs: 0,
        errorLocation: null,
      });
      return;
    }
    const idx = tabs.findIndex((t) => t.id === id);
    const next = tabs.filter((t) => t.id !== id);
    setTabs(next);
    if (activeTabId === id) {
      setActiveTabId(next[Math.max(0, idx - 1)].id);
    }
  };

  const handleOpenSqlFile = async () => {
    const picked = await api.openFileDialog([
      { name: "SQL", extensions: ["sql", "txt"] },
    ]);
    if (typeof picked !== "string") return;
    try {
      const sizeBytes = await api.getFileSize(picked);
      const limitBytes = 2 * 1024 * 1024;
      if (sizeBytes > limitBytes) {
        const mb = (sizeBytes / (1024 * 1024)).toFixed(2);
        const ok = window.confirm(
          `選択したファイルは約 ${mb} MB あります。\nエディタに読み込むと動作が重くなるため、上部バーの「一括実行」から直接流すことをおすすめします。\n\nこのままエディタで開きますか？`
        );
        if (!ok) {
          setStatusMessage(`大容量SQL (${mb} MB) は「一括実行」から直接実行できます。`);
          return;
        }
      }
      const content = await api.readTextFile(picked);
      handleAddTab(content, picked.split("/").pop() || "Query.sql", undefined, picked);
    } catch (e) {
      setStatusMessage(`ファイル読込エラー: ${String(e)}`);
    }
  };

  const handleSaveSqlFile = async () => {
    if (activeTab.kind !== "sql") return;
    const existingPath = activeTab.filePath;
    if (existingPath) {
      try {
        await api.writeTextFile(existingPath, activeTab.sql);
        updateActiveTab({ isDirty: false });
        setStatusMessage(`上書き保存完了: ${existingPath.split("/").pop()}`);
      } catch (e) {
        setStatusMessage(`保存エラー: ${String(e)}`);
      }
      return;
    }
    const defaultName = activeTab.title.endsWith(".sql")
      ? activeTab.title
      : `${activeTab.title}.sql`;
    const path = await api.saveFileDialog(defaultName, [
      { name: "SQL", extensions: ["sql"] },
    ]);
    if (!path) return;
    await api.writeTextFile(path, activeTab.sql);
    updateActiveTab({
      title: path.split("/").pop() || activeTab.title,
      filePath: path,
      isDirty: false,
    });
    setStatusMessage(`SQL保存完了: ${path.split("/").pop()}`);
  };

  const openTableSearchModal = useCallback(() => {
    setTableSearchIndex(0);
    setShowTableSearchModal(true);
    window.setTimeout(() => tableSearchInputRef.current?.focus(), 0);
  }, []);

  const connectedProfiles = useMemo(
    () => profiles.filter((p) => !!sessions[p.id]),
    [profiles, sessions]
  );

  const tableSearchSchemas = useMemo(() => {
    const set = new Set<string>();
    for (const prof of connectedProfiles) {
      if (tableSearchProfileId !== "__all__" && prof.id !== tableSearchProfileId) continue;
      const snap = sessions[prof.id];
      if (!snap) continue;
      for (const sc of snap.availableSchemas) set.add(sc);
      for (const t of snap.tables) {
        const sc = t.schema || snap.activeSchema;
        if (sc) set.add(sc);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [connectedProfiles, sessions, tableSearchProfileId]);

  const tableSearchResult = useMemo(() => {
    const tokens = tableSearchQuery
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    type Hit = {
      profile: ConnectionProfile;
      schema: string;
      table: TableMeta;
      score: number;
      matchedCols: string[];
    };
    const hits: Hit[] = [];
    for (const prof of connectedProfiles) {
      if (tableSearchProfileId !== "__all__" && prof.id !== tableSearchProfileId) continue;
      const snap = sessions[prof.id];
      if (!snap) continue;
      const profLow = prof.name.toLowerCase();
      const isActiveProf = prof.id === activeProfile?.id;
      for (const tbl of snap.tables) {
        const isView = tbl.tableType === "VIEW";
        if (tableSearchType === "TABLE" && isView) continue;
        if (tableSearchType === "VIEW" && !isView) continue;
        const sc = tbl.schema || snap.activeSchema || "";
        if (tableSearchSchema !== "__all__" && sc !== tableSearchSchema) continue;

        const nameLow = tbl.name.toLowerCase();
        const fullLow = sc ? `${sc.toLowerCase()}.${nameLow}` : nameLow;
        const logicLow = (tbl.logicalComment ?? "").toLowerCase();

        if (tokens.length === 0) {
          const baseScore = (isActiveProf ? 20 : 0) + (sc === snap.activeSchema ? 10 : 0);
          hits.push({ profile: prof, schema: sc, table: tbl, score: baseScore, matchedCols: [] });
          continue;
        }

        let score = 0;
        let allMatched = true;
        const colHitSet = new Set<string>();
        for (const tok of tokens) {
          if (nameLow === tok || fullLow === tok) {
            score += 100;
          } else if (nameLow.startsWith(tok)) {
            score += 80;
          } else if (nameLow.includes(tok)) {
            score += 60;
          } else if (fullLow.includes(tok)) {
            score += 50;
          } else if (logicLow.includes(tok)) {
            score += 45;
          } else if (profLow.includes(tok)) {
            score += 25;
          } else {
            let colMatched = false;
            for (const c of tbl.columns) {
              const cnLow = c.name.toLowerCase();
              const clLow = (c.logicalComment ?? "").toLowerCase();
              if (cnLow.includes(tok) || clLow.includes(tok)) {
                colMatched = true;
                if (colHitSet.size < 3) {
                  colHitSet.add(c.logicalComment ? `${c.name}(${c.logicalComment})` : c.name);
                }
              }
            }
            if (colMatched) {
              score += 20;
            } else {
              allMatched = false;
              break;
            }
          }
        }
        if (!allMatched) continue;
        if (isActiveProf) score += 5;
        if (sc === snap.activeSchema) score += 3;
        hits.push({
          profile: prof,
          schema: sc,
          table: tbl,
          score,
          matchedCols: Array.from(colHitSet),
        });
      }
    }
    hits.sort(
      (a, b) =>
        b.score - a.score ||
        a.schema.localeCompare(b.schema) ||
        a.table.name.localeCompare(b.table.name)
    );
    return { total: hits.length, items: hits.slice(0, 300) };
  }, [
    activeProfile?.id,
    connectedProfiles,
    sessions,
    tableSearchProfileId,
    tableSearchQuery,
    tableSearchSchema,
    tableSearchType,
  ]);

  useEffect(() => {
    if (tableSearchSchema !== "__all__" && !tableSearchSchemas.includes(tableSearchSchema)) {
      setTableSearchSchema("__all__");
    }
  }, [tableSearchSchema, tableSearchSchemas]);

  useEffect(() => {
    setTableSearchIndex((idx) =>
      tableSearchResult.items.length === 0
        ? 0
        : Math.min(idx, tableSearchResult.items.length - 1)
    );
  }, [tableSearchResult.items.length]);

  useEffect(() => {
    if (!showTableSearchModal) return;
    const el = tableSearchListRef.current?.querySelector(".ts-row.active");
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [showTableSearchModal, tableSearchIndex]);

  const handleCheckUpdates = useCallback(async (silent = false) => {
    if (!silent) {
      setStatusMessage("アップデートを確認中...");
    }
    try {
      const update = await check();
      if (!update?.available) {
        if (!silent) {
          setStatusMessage("KiriSQL は最新バージョンです。");
        }
        return;
      }
      const notes = update.body ? `\n\n更新内容:\n${update.body}` : "";
      const ok = window.confirm(
        `KiriSQL v${update.version} が利用可能です。今すぐダウンロードして再起動しますか？${notes}`
      );
      if (!ok) {
        setStatusMessage(`KiriSQL v${update.version} のアップデートが利用可能です。`);
        return;
      }
      let downloaded = 0;
      let total = 0;
      setStatusMessage(`KiriSQL v${update.version} をダウンロード中...`);
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          if (total > 0) {
            const pct = Math.min(100, Math.round((downloaded / total) * 100));
            setStatusMessage(`KiriSQL v${update.version} をダウンロード中... (${pct}%)`);
          }
        } else if (event.event === "Finished") {
          setStatusMessage(`KiriSQL v${update.version} の適用準備が完了しました。再起動します...`);
        }
      });
      await relaunch();
    } catch (e) {
      if (!silent) {
        setStatusMessage(`アップデート確認エラー: ${String(e)}`);
      }
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void handleCheckUpdates(true);
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [handleCheckUpdates]);

  const menuActionsRef = useRef({
    new_sql: () => handleAddTab(),
    open_sql: () => handleOpenSqlFile(),
    batch_run_files: () => {
      if (activeProfile) setShowBatchRunModal(true);
      else setStatusMessage("接続先を選択してからフォルダ/ファイル一括実行を開いてください。");
    },
    save_sql: () => handleSaveSqlFile(),
    open_conn: () => setShowConnModal(true),
    search_tables: () => openTableSearchModal(),
    toggle_tree: () => setSidebarVisible((v) => !v),
    open_er: () => handleOpenErTab(),
    theme_system: () => setThemeMode("system"),
    theme_light: () => setThemeMode("light"),
    theme_dark: () => setThemeMode("dark"),
    check_updates: () => void handleCheckUpdates(false),
  });
  menuActionsRef.current = {
    new_sql: () => handleAddTab(),
    open_sql: () => handleOpenSqlFile(),
    batch_run_files: () => {
      if (activeProfile) setShowBatchRunModal(true);
      else setStatusMessage("接続先を選択してからフォルダ/ファイル一括実行を開いてください。");
    },
    save_sql: () => handleSaveSqlFile(),
    open_conn: () => setShowConnModal(true),
    search_tables: () => openTableSearchModal(),
    toggle_tree: () => setSidebarVisible((v) => !v),
    open_er: () => handleOpenErTab(),
    theme_system: () => setThemeMode("system"),
    theme_light: () => setThemeMode("light"),
    theme_dark: () => setThemeMode("dark"),
    check_updates: () => void handleCheckUpdates(false),
  };

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    api
      .onAppMenu((actionId) => {
        const fn = menuActionsRef.current[actionId as keyof typeof menuActionsRef.current];
        fn?.();
      })
      .then((u) => {
        unlisten = u;
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, []);

  const handleSelectTableNode = async (profileId: string, tbl: TableMeta) => {
    setSelectedTable({ profileId, table: tbl });
    try {
      const ddl = await api.fetchTableDdl(profileId, tbl.schema, tbl.name);
      setSelectedDdl(ddl);
    } catch {
      setSelectedDdl("");
    }
  };

  const handleOpenSelectTab = (profileId: string, tbl: TableMeta) => {
    const sess = sessions[profileId];
    const ref =
      tbl.schema && tbl.schema !== "main" && tbl.schema !== sess?.activeSchema
        ? `${tbl.schema}.${tbl.name}`
        : tbl.name;
    handleAddTab(`SELECT\n    *\nFROM ${ref}\nLIMIT 200;`, tbl.name, profileId);
  };

  const handleOpenHistory = async () => {
    const list = await api.loadHistory().catch(() => []);
    setHistoryItems(list);
    setShowHistoryModal(true);
  };

  // Drag handlers for vertical & horizontal splitters
  const startSidebarDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      setSidebarWidth(Math.min(540, Math.max(210, startW + (ev.clientX - startX))));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const startEditorSplitDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const onMove = (ev: MouseEvent) => {
      const ratio = (ev.clientY - rect.top) / Math.max(200, rect.height);
      setEditorRatio(Math.min(0.8, Math.max(0.18, ratio)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const activeAccent = activeProfile ? resolveProfileAccent(activeProfile) : undefined;

  return (
    <div className="app-shell">
      {/* Row 1: Global A5:SQL Mk-2 Top Bar */}
      <header className="global-top-bar">
        <div className="top-bar-group">
          <button className="top-btn" onClick={() => handleAddTab()}>
            <FilePlus size={14} className="ico-amber" /> 新規SQL
          </button>
          <button className="top-btn" onClick={handleOpenSqlFile}>
            <FolderOpen size={14} className="ico-amber" /> 開く
          </button>
          <button
            className="top-btn"
            title="フォルダ内の .sql を名前順に一括実行 / 大容量SQLファイルを直接実行"
            disabled={!activeProfile}
            onClick={() => setShowBatchRunModal(true)}
          >
            <Play size={13} className="ico-green" /> 一括実行
          </button>
          <button className="top-btn" onClick={() => setShowConnModal(true)}>
            <Database size={14} className="ico-blue" /> DB接続
          </button>
          <button
            className="top-btn"
            title="全スキーマ・全接続からテーブルを検索 (⌘P)"
            disabled={connectedProfiles.length === 0}
            onClick={openTableSearchModal}
          >
            <Search size={14} className="ico-blue" /> テーブル検索
          </button>
          <button
            className="top-btn"
            disabled={!activeSession}
            onClick={() => handleRefreshSchema()}
          >
            <RefreshCw size={14} className="ico-teal" /> 再取得
          </button>
          <span className="bar-sep" />
          <button
            className={`top-btn ${(activeSession?.isReadOnly ?? activeProfile?.isReadOnly) ? "ro-active" : ""}`}
            disabled={!activeProfile}
            onClick={handleToggleReadOnly}
          >
            {(activeSession?.isReadOnly ?? activeProfile?.isReadOnly) ? <Lock size={14} /> : <LockOpen size={14} />}
            保護ロック
          </button>
          <button
            className="top-btn"
            disabled={!activeSession}
            onClick={() => {
              setDummyPreselect(null);
              setShowDummyModal(true);
            }}
          >
            <Sparkles size={14} className="ico-purple" /> ダミー投入
          </button>
          <button className="top-btn" onClick={handleOpenHistory}>
            <Clock size={14} className="ico-slate" /> SQL履歴
          </button>
        </div>

        <div className="top-bar-group">
          <button
            className="top-btn"
            disabled={!activeSession}
            onClick={() => setShowDataDiffModal(true)}
          >
            <ArrowLeftRight size={14} className="ico-blue" /> データ比較
          </button>
          <button
            className="top-btn"
            disabled={!activeSession}
            onClick={() => setShowMigrationModal(true)}
          >
            <GitBranch size={14} className="ico-purple" /> 移行DDL
          </button>
          <div className="dropdown-anchor">
            <button
              className="top-btn"
              disabled={!activeSession}
              onClick={(e) => {
                e.stopPropagation();
                setDocMenuOpen((v) => !v);
                setMoreMenuOpen(false);
              }}
            >
              <FileText size={14} className="ico-teal" /> 定義書出力
            </button>
            {docMenuOpen && (
              <div className="popup-menu right-align" onClick={(e) => e.stopPropagation()}>
                <button className="popup-item" onClick={() => handleExportSchemaDoc("xlsx")}>
                  <span>Excel (.xlsx) テーブル定義書</span>
                </button>
                <button className="popup-item" onClick={() => handleExportSchemaDoc("md")}>
                  <span>Markdown (.md) 定義書</span>
                </button>
                <button className="popup-item" onClick={() => handleExportSchemaDoc("html")}>
                  <span>HTML (.html) 定義書</span>
                </button>
                <div className="popup-sep" />
                <button className="popup-item" onClick={() => handleExportSchemaDoc("er-html")}>
                  <span>ER図 HTML (.html) — 対話型</span>
                </button>
                <button className="popup-item" onClick={() => handleExportSchemaDoc("er-xlsx")}>
                  <span>ER図 Excel (.xlsx) — マップ＋関連一覧</span>
                </button>
              </div>
            )}
          </div>
          <span className="bar-sep" />
          <div className="dropdown-anchor">
            <button
              className="top-btn"
              onClick={(e) => {
                e.stopPropagation();
                setMoreMenuOpen((v) => !v);
                setDocMenuOpen(false);
              }}
            >
              <Ellipsis size={14} className="ico-blue" /> メニュー
            </button>
            {moreMenuOpen && (
              <div className="popup-menu right-align" onClick={(e) => e.stopPropagation()}>
                <button className="popup-item" onClick={() => { setShowConnModal(true); setMoreMenuOpen(false); }}>
                  <span>データベース接続設定...</span><span className="popup-hint">⌘K</span>
                </button>
                <button className="popup-item" onClick={() => { handleAddTab(); setMoreMenuOpen(false); }}>
                  <span>新規SQLシートを作成</span><span className="popup-hint">⌘T</span>
                </button>
                <button className="popup-item" disabled={connectedProfiles.length === 0} onClick={() => { setMoreMenuOpen(false); openTableSearchModal(); }}>
                  <span>全スキーマからテーブルを検索...</span><span className="popup-hint">⌘P</span>
                </button>
                <div className="popup-sep" />
                <button className="popup-item" disabled={!activeSession} onClick={() => { handleOpenErTab(); setMoreMenuOpen(false); }}>
                  <span>ER図タブを開く</span><span className="popup-hint">⌘G</span>
                </button>
                <button className="popup-item" disabled={!activeProfile} onClick={() => { setShowBatchRunModal(true); setMoreMenuOpen(false); }}>
                  <span>フォルダ / 大容量SQLを一括実行...</span><span className="popup-hint">⇧⌘O</span>
                </button>
                <button className="popup-item" disabled={!activeSession} onClick={() => { setShowCompareModal(true); setMoreMenuOpen(false); }}>
                  <span>SQLの比較実行 (処理前/処理後)...</span><span className="popup-hint">⇧⌘D</span>
                </button>
                <button className="popup-item" disabled={!activeSession} onClick={() => { setDumpPreselect(null); setShowDumpModal(true); setMoreMenuOpen(false); }}>
                  <span>SQLダンプ出力 (mysqldump互換)...</span><span className="popup-hint">⇧⌘B</span>
                </button>
                <button className="popup-item" onClick={() => { setShowCsvModal(true); setMoreMenuOpen(false); }}>
                  <span>CSV / TSV ⇔ INSERT 文 変換...</span><span className="popup-hint">⌥⌘I</span>
                </button>
                <div className="popup-sep" />
                <button className={`popup-item ${themeMode === "system" ? "selected" : ""}`} onClick={() => { setThemeMode("system"); setMoreMenuOpen(false); }}>
                  <span className="popup-item-label"><span className="popup-check">{themeMode === "system" ? "✓" : ""}</span>外観: OS設定に合わせる</span>
                </button>
                <button className={`popup-item ${themeMode === "light" ? "selected" : ""}`} onClick={() => { setThemeMode("light"); setMoreMenuOpen(false); }}>
                  <span className="popup-item-label"><span className="popup-check">{themeMode === "light" ? "✓" : ""}</span>外観: ライトモード</span>
                </button>
                <button className={`popup-item ${themeMode === "dark" ? "selected" : ""}`} onClick={() => { setThemeMode("dark"); setMoreMenuOpen(false); }}>
                  <span className="popup-item-label"><span className="popup-check">{themeMode === "dark" ? "✓" : ""}</span>外観: ダークモード</span>
                </button>
                <button className="popup-item" onClick={() => { setSidebarVisible((v) => !v); setMoreMenuOpen(false); }}>
                  <span>データベースツリーの表示切替</span><span className="popup-hint">F12</span>
                </button>
                <button className="popup-item" onClick={() => { setInspectorVisible((v) => !v); setMoreMenuOpen(false); }}>
                  <span>左下プロパティペインの表示切替</span>
                </button>
                <div className="popup-sep" />
                <button
                  className="popup-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    void handleCheckUpdates(false);
                  }}
                >
                  <span>アップデートを確認...</span>
                </button>
                <button
                  className="popup-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    api
                      .openHelpHtml()
                      .catch((err) => setStatusMessage(`ヘルプ起動エラー: ${String(err)}`));
                  }}
                >
                  <span>KiriSQL 操作ガイド...</span><span className="popup-hint">F1</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Main 2-Column Workspace */}
      <div className="workspace-body">
        {/* Left A5M2 2-Tier Sidebar */}
        {sidebarVisible && (
          <>
            <aside className="left-sidebar" style={{ width: sidebarWidth }}>
              <div className="tree-search-bar">
                <button
                  className="icon-mini-btn"
                  title="データベースツリーを隠す (F12)"
                  onClick={() => setSidebarVisible(false)}
                >
                  <PanelLeft size={13} />
                </button>
                <div className="tree-filter-wrap">
                  <input
                    type="text"
                    value={treeFilter}
                    onChange={(e) => setTreeFilter(e.target.value)}
                    placeholder="全スキーマ絞り込み (テーブル/論理名/カラム)"
                  />
                  {treeFilter && (
                    <button
                      className="tree-filter-clear"
                      title="フィルタをクリア"
                      onClick={() => setTreeFilter("")}
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>
                <button
                  className="icon-mini-btn"
                  title="全スキーマからテーブルを検索 (⌘P)"
                  disabled={connectedProfiles.length === 0}
                  onClick={openTableSearchModal}
                >
                  <Search size={13} className="ico-blue" />
                </button>
              </div>

              <div className="db-tree-card">
              <div className="db-tree-scroll">
                {profiles.length === 0 ? (
                  <div className="tree-empty">
                    <button className="btn-primary" onClick={() => setShowConnModal(true)}>
                      データベース接続を追加...
                    </button>
                  </div>
                ) : (
                  profiles.map((prof) => {
                    const snap = sessions[prof.id];
                    const isBusy = !!connectingIds[prof.id];
                    const env = ENV_META[prof.environment];
                    const filterLow = treeFilter.trim().toLowerCase();
                    const filterTokens = filterLow ? filterLow.split(/\s+/).filter(Boolean) : [];
                    const favTables = snap
                      ? snap.tables.filter((t) => favorites.includes(t.name))
                      : [];
                    const recTables = snap
                      ? (recentTables[prof.id] ?? [])
                          .map((rn) => snap.tables.find((t) => t.name === rn))
                          .filter((t): t is TableMeta => !!t)
                      : [];

                    const renderTableRow = (tbl: TableMeta, keyPrefix: string) => {
                      const isSel =
                        selectedTable?.profileId === prof.id &&
                        selectedTable.table.name === tbl.name &&
                        selectedTable.table.schema === tbl.schema;
                      const tipText = tbl.logicalComment
                        ? `論理名: ${tbl.logicalComment} (${tbl.schema}.${tbl.name})`
                        : `${tbl.schema}.${tbl.name} (テーブル論理名なし · カラム ${tbl.columns.length}件)`;
                      return (
                        <div
                          key={`${keyPrefix}:${tbl.schema}.${tbl.name}`}
                          className={`tree-table-row ${isSel ? "selected" : ""}`}
                          onClick={() => handleSelectTableNode(prof.id, tbl)}
                          onDoubleClick={() => handleOpenTableEditorTab(prof.id, tbl)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setCtxMenu({
                              x: e.clientX,
                              y: e.clientY,
                              profileId: prof.id,
                              table: tbl,
                            });
                          }}
                          onMouseEnter={(e) => {
                            const r = e.currentTarget.getBoundingClientRect();
                            setHoverTip({ text: tipText, x: r.right + 8, y: r.top });
                          }}
                          onMouseLeave={() => setHoverTip(null)}
                        >
                          {tbl.tableType === "VIEW" ? (
                            <Eye size={12} className="ico-blue" />
                          ) : (
                            <Table2 size={12} className="tbl-ico" />
                          )}
                          <span className="tbl-phys">{tbl.name}</span>
                          {tbl.logicalComment && (
                            <span className="tbl-logic">{tbl.logicalComment}</span>
                          )}
                        </div>
                      );
                    };

                    const isConnExpanded = filterLow
                      ? true
                      : expandedNodes[`conn:${prof.id}`] ?? true;
                    const renderCaret = (expanded: boolean) => (
                      <svg
                        className={`tree-caret-svg ${expanded ? "open" : ""}`}
                        width="9"
                        height="9"
                        viewBox="0 0 10 10"
                        aria-hidden="true"
                      >
                        <polygon points="2,1 9,5 2,9" fill="currentColor" />
                      </svg>
                    );

                    return (
                      <div key={prof.id} className="tree-conn-block">
                        <div
                          className={`tree-conn-row ${snap ? "connected" : "disconnected"}`}
                          onDoubleClick={() =>
                            snap
                              ? updateActiveTab({ boundProfileId: prof.id })
                              : handleConnectProfile(prof)
                          }
                        >
                          <span
                            className="tree-caret"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (snap) {
                                setExpandedNodes((prev) => ({
                                  ...prev,
                                  [`conn:${prof.id}`]: !(prev[`conn:${prof.id}`] ?? true),
                                }));
                              }
                            }}
                          >
                            {snap ? renderCaret(isConnExpanded) : null}
                          </span>
                          <span className="db-icon-with-dot">
                            <Database
                              size={13}
                              style={{
                                color: resolveProfileAccent(prof),
                                opacity: snap ? 1 : 0.48,
                                flexShrink: 0,
                              }}
                            />
                            <span
                              className={`db-status-dot ${
                                isBusy ? "busy" : snap ? "on" : "off"
                              }`}
                            />
                          </span>
                          <span
                            className="tree-conn-title"
                            title={`${prof.name} (${env.label}) — ダブルクリックで接続`}
                          >
                            {prof.name}
                          </span>
                          <span
                            className={`tree-status-pill ${
                              isBusy ? "connecting" : snap ? "connected" : "disconnected"
                            }`}
                          >
                            {isBusy
                              ? "接続中..."
                              : snap
                              ? snap.isReadOnly
                                ? "接続中·保護"
                                : "接続中"
                              : "未接続"}
                          </span>
                          <div className="tree-conn-actions">
                            {snap ? (
                              <>
                                <button
                                  className="tree-inline-btn reconnect"
                                  title="再接続 — スキーマ再取得"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleRefreshSchema(prof.id);
                                  }}
                                >
                                  <RefreshCw size={11} />
                                </button>
                                <button
                                  className="tree-inline-btn disconnect"
                                  title="切断 — このデータベース接続を切断"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDisconnectProfile(prof.id);
                                  }}
                                >
                                  <XCircle size={11} />
                                </button>
                              </>
                            ) : (
                              <button
                                className="tree-inline-btn connect"
                                title="接続 — ワンクリックで接続"
                                disabled={isBusy}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleConnectProfile(prof);
                                }}
                              >
                                <Play size={10} fill="currentColor" />
                              </button>
                            )}
                          </div>
                        </div>

                        {snap && isConnExpanded && (
                          <div className="tree-schemas">
                            {/* Favorites */}
                            <div className="tree-schema-node">
                              <div
                                className="tree-schema-row"
                                onClick={() => toggleNode(`fav:${prof.id}`)}
                              >
                                <span className="tree-caret">
                                  {renderCaret(!!expandedNodes[`fav:${prof.id}`])}
                                </span>
                                <Star size={12} className="ico-amber" />
                                <span>お気に入り</span>
                                <span className="tree-count">({favTables.length})</span>
                              </div>
                              {expandedNodes[`fav:${prof.id}`] && (
                                <div className="tree-table-list">
                                  {favTables.map((t) => renderTableRow(t, "fav"))}
                                </div>
                              )}
                            </div>

                            {/* Recent Tables */}
                            <div className="tree-schema-node">
                              <div
                                className="tree-schema-row"
                                onClick={() => toggleNode(`rec:${prof.id}`)}
                              >
                                <span className="tree-caret">
                                  {renderCaret(!!expandedNodes[`rec:${prof.id}`])}
                                </span>
                                <Clock size={12} className="tbl-ico" />
                                <span>最近開いたテーブル</span>
                                <span className="tree-count">({recTables.length})</span>
                              </div>
                              {expandedNodes[`rec:${prof.id}`] && (
                                <div className="tree-table-list">
                                  {recTables.map((t) => renderTableRow(t, "rec"))}
                                </div>
                              )}
                            </div>

                            {/* ER Diagram Tree Node */}
                            <div className="tree-schema-node">
                              <div
                                className="tree-schema-row"
                                onClick={() => handleOpenErTab(prof.id)}
                              >
                                <span className="tree-caret" />
                                <Network size={12} className="ico-purple" />
                                <span>ER図</span>
                              </div>
                            </div>

                            {/* Management Objects: Indexes & Triggers */}
                            <div className="tree-schema-node">
                              <div
                                className="tree-schema-row"
                                onClick={() => toggleNode(`mgmt:${prof.id}`)}
                              >
                                <span className="tree-caret">
                                  {renderCaret(!!expandedNodes[`mgmt:${prof.id}`])}
                                </span>
                                <Sparkles size={12} className="ico-amber" />
                                <span>管理オブジェクト</span>
                              </div>
                              {expandedNodes[`mgmt:${prof.id}`] && (
                                <div className="tree-subfolders">
                                  <div
                                    className="tree-schema-row"
                                    onClick={() => toggleNode(`idxs:${prof.id}`)}
                                  >
                                    <span className="tree-caret">
                                      {renderCaret(!!expandedNodes[`idxs:${prof.id}`])}
                                    </span>
                                    <AlignLeft size={12} className="ico-blue" />
                                    <span>インデックス ({(snap.indexes ?? []).length})</span>
                                  </div>
                                  {expandedNodes[`idxs:${prof.id}`] && (
                                    <div className="tree-table-list">
                                      {(snap.indexes ?? []).map((ix, idxI) => (
                                        <div
                                          key={`ix:${ix.schema}.${ix.tableName}.${ix.name}:${idxI}`}
                                          className="tree-table-row"
                                          title={ix.ddl}
                                          onClick={() => {
                                            setSelectedDdl(ix.ddl);
                                            setInspectorTab("ddl");
                                            setInspectorVisible(true);
                                          }}
                                        >
                                          <span className="tbl-phys">{ix.name}</span>
                                          <span className="tbl-logic">{ix.tableName}</span>
                                        </div>
                                      ))}
                                    </div>
                                  )}

                                  <div
                                    className="tree-schema-row"
                                    onClick={() => toggleNode(`trgs:${prof.id}`)}
                                  >
                                    <span className="tree-caret">
                                      {renderCaret(!!expandedNodes[`trgs:${prof.id}`])}
                                    </span>
                                    <Sparkles size={12} className="ico-crimson" />
                                    <span>トリガー ({(snap.triggers ?? []).length})</span>
                                  </div>
                                  {expandedNodes[`trgs:${prof.id}`] && (
                                    <div className="tree-table-list">
                                      {(snap.triggers ?? []).map((tr, trI) => (
                                        <div
                                          key={`tr:${tr.schema}.${tr.tableName}.${tr.name}:${trI}`}
                                          className="tree-table-row"
                                          title={tr.ddl}
                                          onClick={() => {
                                            setSelectedDdl(tr.ddl);
                                            setInspectorTab("ddl");
                                            setInspectorVisible(true);
                                          }}
                                        >
                                          <span className="tbl-phys">{tr.name}</span>
                                          <span className="tbl-logic">{tr.tableName}</span>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>

                            {/* Schemas -> Tables (N) / Views (N) */}
                            {snap.availableSchemas.map((sc) => {
                              const scKey = `sc:${prof.id}:${sc}`;
                              const tblFolderKey = `tbls:${prof.id}:${sc}`;
                              const viewFolderKey = `views:${prof.id}:${sc}`;
                              const scAll = snap.tables.filter((t) => {
                                if ((t.schema || snap.activeSchema) !== sc) return false;
                                if (filterTokens.length === 0) return true;
                                const fullLow = `${sc}.${t.name}`.toLowerCase();
                                const logicLow = (t.logicalComment ?? "").toLowerCase();
                                return filterTokens.every(
                                  (tok) =>
                                    fullLow.includes(tok) ||
                                    logicLow.includes(tok) ||
                                    t.columns.some(
                                      (c) =>
                                        c.name.toLowerCase().includes(tok) ||
                                        (c.logicalComment ?? "").toLowerCase().includes(tok)
                                    )
                                );
                              });
                              const scTables = scAll.filter((t) => t.tableType !== "VIEW");
                              const scViews = scAll.filter((t) => t.tableType === "VIEW");
                              if (filterLow && scAll.length === 0) return null;
                              const isScExp = filterLow ? true : !!expandedNodes[scKey];
                              const isTblExp = filterLow ? true : !!expandedNodes[tblFolderKey];
                              const isViewExp = filterLow ? true : !!expandedNodes[viewFolderKey];
                              const isCurrent = sc === snap.activeSchema;

                              return (
                                <div key={scKey} className="tree-schema-node">
                                  <div
                                    className="tree-schema-row"
                                    onClick={() => toggleNode(scKey)}
                                    onDoubleClick={async () => {
                                      const nextSc = await api.switchSchema(prof.id, sc);
                                      setSessions((prev) => ({
                                        ...prev,
                                        [prof.id]: { ...prev[prof.id], activeSchema: nextSc },
                                      }));
                                      setStatusMessage(
                                        `[${prof.name}] カレントスキーマを「${nextSc}」に切り替えました。`
                                      );
                                    }}
                                  >
                                    <span className="tree-caret">{renderCaret(isScExp)}</span>
                                    <Database size={12} className="ico-amber" />
                                    <span className="tree-schema-name">{sc}</span>
                                    {isCurrent && (
                                      <span className="tree-current-tag">&lt;カレントスキーマ&gt;</span>
                                    )}
                                  </div>

                                  {isScExp && (
                                    <div className="tree-subfolders">
                                      <div
                                        className="tree-schema-row"
                                        onClick={() => toggleNode(tblFolderKey)}
                                      >
                                        <span className="tree-caret">{renderCaret(isTblExp)}</span>
                                        <Table2 size={12} className="ico-crimson" />
                                        <span>テーブル ({scTables.length})</span>
                                      </div>
                                      {isTblExp && (
                                        <div className="tree-table-list">
                                          {scTables.map((t) => renderTableRow(t, "tbl"))}
                                        </div>
                                      )}

                                      <div
                                        className="tree-schema-row"
                                        onClick={() => toggleNode(viewFolderKey)}
                                      >
                                        <span className="tree-caret">{renderCaret(isViewExp)}</span>
                                        <Eye size={12} className="ico-blue" />
                                        <span>ビュー ({scViews.length})</span>
                                      </div>
                                      {isViewExp && (
                                        <div className="tree-table-list">
                                          {scViews.map((t) => renderTableRow(t, "view"))}
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              </div>

              {/* Lower Object Inspector (`プロパティ | ソース | カラム` + `[×]`) */}
              {inspectorVisible && (
              <div className="lower-inspector">
                <div className="inspector-tabs">
                  <button
                    className={`insp-tab ${inspectorTab === "props" ? "active" : ""}`}
                    onClick={() => setInspectorTab("props")}
                  >
                    プロパティ
                  </button>
                  <button
                    className={`insp-tab ${inspectorTab === "ddl" ? "active" : ""}`}
                    onClick={() => setInspectorTab("ddl")}
                  >
                    ソース
                  </button>
                  <button
                    className={`insp-tab ${inspectorTab === "cols" ? "active" : ""}`}
                    onClick={() => setInspectorTab("cols")}
                  >
                    カラム
                  </button>
                  <button
                    className="insp-close-btn"
                    title="プロパティペインを閉じる"
                    onClick={() => setInspectorVisible(false)}
                  >
                    <X size={11} />
                  </button>
                </div>
                <div className="inspector-body">
                  {!selectedTable ? (
                    <div className="inspector-empty">テーブルを選択すると詳細を表示します</div>
                  ) : inspectorTab === "cols" ? (
                    <table className="inspector-table">
                      <thead>
                        <tr>
                          <th>カラム</th>
                          <th>論理名</th>
                          <th>型</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selectedTable.table.columns.map((c) => (
                          <tr
                            key={c.name}
                            onDoubleClick={() => editorRef.current?.insertAtCursor(c.name)}
                            title="ダブルクリックでエディタへ挿入"
                          >
                            <td className={c.isPrimaryKey ? "col-pk" : ""}>
                              {c.isPrimaryKey ? "PK " : ""}
                              {c.name}
                            </td>
                            <td className="col-logic">{c.logicalComment ?? ""}</td>
                            <td className="col-type">{c.dataType}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : inspectorTab === "ddl" ? (
                    <pre className="inspector-ddl">{selectedDdl || "-- DDLなし"}</pre>
                  ) : (
                    <div className="inspector-props">
                      <div>
                        <strong>テーブル:</strong> {selectedTable.table.schema}.
                        {selectedTable.table.name}
                      </div>
                      <div>
                        <strong>論理名:</strong>{" "}
                        {selectedTable.table.logicalComment || "(未設定)"}
                      </div>
                      <div>
                        <strong>種別:</strong> {selectedTable.table.tableType}
                      </div>
                      <div>
                        <strong>カラム数:</strong> {selectedTable.table.columns.length}
                      </div>
                    </div>
                  )}
                </div>
              </div>
              )}
            </aside>
            <div className="v-splitter" onMouseDown={startSidebarDrag} />
          </>
        )}

        {/* Right Main Worksheet */}
        <main className="right-workspace">
          {/* Document Tabs (`Query-1` / `table_name`) */}
          <div className="doc-tab-bar">
            {!sidebarVisible && (
              <button
                className="icon-mini-btn"
                title="データベースツリーを表示 (F12)"
                onClick={() => setSidebarVisible(true)}
              >
                <PanelLeft size={13} />
              </button>
            )}
            {tabs.map((t) => {
              const p = profiles.find((x) => x.id === t.boundProfileId);
              const accent = p ? resolveProfileAccent(p) : undefined;
              return (
                <div
                  key={t.id}
                  className={`doc-tab ${t.id === activeTab.id ? "active" : ""}`}
                  style={{ borderTopColor: accent || "transparent" }}
                  onClick={() => setActiveTabId(t.id)}
                >
                  {t.kind === "table" && <Table2 size={11} className="ico-crimson" />}
                  <span>
                    {t.title}
                    {t.kind === "sql" && t.isDirty ? " *" : ""}
                  </span>
                  <button
                    className="doc-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCloseTab(t.id);
                    }}
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })}
            <button className="doc-tab-plus" title="新規SQLシートを追加 (⌘T)" onClick={() => handleAddTab()}>
              <Plus size={15} strokeWidth={2.5} />
            </button>
          </div>

          {activeTab.kind === "er" && activeProfile && activeSession ? (
            <ErDiagramPane
              dbName={activeProfile.name}
              tables={activeSession.tables}
              indexes={activeSession.indexes ?? []}
              activeSchema={activeSession.activeSchema}
              onOpenTableEditor={(tbl) => handleOpenTableEditorTab(activeProfile.id, tbl)}
              onToast={(m) => setStatusMessage(m)}
            />
          ) : activeTab.kind === "table" && activeTab.tableMeta && activeProfile && activeSession ? (
            <TableEditorPane
              profileId={activeProfile.id}
              engine={activeProfile.engine}
              activeSchema={activeSession.activeSchema}
              isReadOnly={activeSession.isReadOnly}
              table={activeTab.tableMeta}
              allTables={activeSession.tables}
              indexes={(activeSession.indexes ?? []).filter(
                (ix) =>
                  ix.tableName.toLowerCase() === activeTab.tableMeta!.name.toLowerCase() &&
                  (!ix.schema || !activeTab.tableMeta!.schema || ix.schema.toLowerCase() === activeTab.tableMeta!.schema.toLowerCase())
              )}
              triggers={(activeSession.triggers ?? []).filter(
                (tr) =>
                  tr.tableName.toLowerCase() === activeTab.tableMeta!.name.toLowerCase() &&
                  (!tr.schema || !activeTab.tableMeta!.schema || tr.schema.toLowerCase() === activeTab.tableMeta!.schema.toLowerCase())
              )}
              columnLogicalMap={columnLogicalMap}
              onToast={(m) => setStatusMessage(m)}
              onOpenSqlInNewTab={(sqlStr) => handleAddTab(sqlStr, activeTab.tableMeta?.name)}
              onOpenRelatedTable={(relName) => {
                const found = activeSession.tables.find(
                  (t) =>
                    t.name.toLowerCase() === relName.toLowerCase() ||
                    `${t.schema}.${t.name}`.toLowerCase() === relName.toLowerCase()
                );
                if (found) handleOpenTableEditorTab(activeProfile.id, found);
              }}
            />
          ) : (
            <>
              {/* Row A: Custom Blue-Bordered A5M2 Connection Combo Bar (exact Swift KiriSQL look) */}
              <div className="a5-conn-bar-wrap">
                <button
                  className="a5-conn-combo-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConnDropOpen((v) => !v);
                    setRunDropOpen(false);
                  }}
                >
                  <span className="a5-conn-combo-left">
                    <span className="db-icon-with-dot">
                      <Database
                        size={14}
                        style={{
                          color: activeProfile ? resolveProfileAccent(activeProfile) : "#3b88e8",
                          opacity: activeSession ? 1 : 0.55,
                          flexShrink: 0,
                        }}
                      />
                      {activeProfile && (
                        <span
                          className={`db-status-dot ${
                            connectingIds[activeProfile.id]
                              ? "busy"
                              : activeSession
                              ? "on"
                              : "off"
                          }`}
                        />
                      )}
                    </span>
                    {activeProfile && (
                      <span className={`env-badge env-${activeProfile.environment}`}>
                        {ENV_META[activeProfile.environment].label}
                      </span>
                    )}
                    <span className="a5-conn-combo-title">
                      {activeProfile
                        ? `${activeProfile.name}${(activeSession?.isReadOnly ?? activeProfile.isReadOnly) ? " [読取専用]" : ""}`
                        : "未接続 (クリックして接続先を選択)"}
                    </span>
                    {activeProfile && (
                      <span
                        className={`tree-status-pill ${
                          connectingIds[activeProfile.id]
                            ? "connecting"
                            : activeSession
                            ? "connected"
                            : "disconnected"
                        }`}
                      >
                        {connectingIds[activeProfile.id]
                          ? "接続中..."
                          : activeSession
                          ? activeSession.isReadOnly
                            ? "接続中·保護"
                            : "接続中"
                          : "未接続"}
                      </span>
                    )}
                  </span>
                  <span className="a5-conn-combo-right">
                    {activeProfile && (
                      <span className="a5-conn-dd-hint">
                        {activeProfile.engine === "mysql"
                          ? "MySQL / MariaDB"
                          : activeProfile.engine === "postgresql"
                          ? "PostgreSQL"
                          : "SQLite"}
                      </span>
                    )}
                    <span className="a5-conn-combo-arrow">
                      <ChevronDown size={14} />
                    </span>
                  </span>
                </button>

                {connDropOpen && (
                  <div className="a5-conn-dropdown" onClick={(e) => e.stopPropagation()}>
                    {profiles.map((p) => {
                      const isConn = !!sessions[p.id];
                      const isBusy = !!connectingIds[p.id];
                      const isBound = activeProfile?.id === p.id;
                      const ro = sessions[p.id]?.isReadOnly ?? p.isReadOnly;
                      const engStr =
                        p.engine === "mysql"
                          ? "MySQL / MariaDB"
                          : p.engine === "postgresql"
                          ? "PostgreSQL"
                          : "SQLite";
                      return (
                        <button
                          key={p.id}
                          className={`a5-conn-dd-item ${isBound ? "selected" : ""}`}
                          onClick={() => {
                            setConnDropOpen(false);
                            if (isConn) updateActiveTab({ boundProfileId: p.id });
                            else handleConnectProfile(p);
                          }}
                        >
                          <span className="a5-conn-dd-left">
                            <span className="db-icon-with-dot">
                              <Database
                                size={13}
                                style={{
                                  color: resolveProfileAccent(p),
                                  opacity: isConn ? 1 : 0.55,
                                }}
                              />
                              <span
                                className={`db-status-dot ${
                                  isBusy ? "busy" : isConn ? "on" : "off"
                                }`}
                              />
                            </span>
                            <span className={`env-badge env-${p.environment}`}>
                              {ENV_META[p.environment].label}
                            </span>
                            <span>{p.name}{ro ? " [読取専用]" : ""}</span>
                          </span>
                          <span className="a5-conn-dd-right">
                            <span className="a5-conn-dd-hint">{engStr}</span>
                            <span
                              className={`tree-status-pill ${
                                isBusy ? "connecting" : isConn ? "connected" : "disconnected"
                              }`}
                            >
                              {isBusy
                                ? "接続中..."
                                : isConn
                                ? ro
                                  ? "接続中·保護"
                                  : "接続中"
                                : "未接続"}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                    <div className="popup-sep" />
                    <button
                      className="a5-conn-dd-item"
                      onClick={() => {
                        setConnDropOpen(false);
                        setShowConnModal(true);
                      }}
                    >
                      <span className="a5-conn-dd-left">
                        <Plus size={13} className="ico-blue" />
                        <span>データベース接続の追加と削除・識別カラー設定...</span>
                      </span>
                      <span className="a5-conn-dd-hint">⌘K</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Row B: A5M2 Query Icon Toolbar + Split Run Button */}
              <div className="a5-query-icon-bar">
                <button className="icon-mini-btn" title="SQLファイルを開く (⌘O)" onClick={handleOpenSqlFile}>
                  <FolderOpen size={14} className="ico-amber" />
                </button>
                <button className="icon-mini-btn" title="SQLをファイルへ保存 (⌘S)" onClick={handleSaveSqlFile}>
                  <Save size={14} className="ico-blue" />
                </button>
                <span className="bar-sep" />
                <div className="split-run-wrap">
                  <button
                    className="split-run-main"
                    disabled={!!executingTabs[activeTab.id]}
                    onClick={handleExecuteSql}
                    title="SQL実行 (⌘Return / F5)"
                  >
                    <Play size={11} className="ico-green" fill="#28b45c" />
                    <span>
                      {executingTabs[activeTab.id]
                        ? "実行中..."
                        : execMode === "caret"
                        ? "キャレット位置"
                        : execMode === "from_caret"
                        ? "キャレット以降"
                        : execMode === "all"
                        ? "先頭からすべて"
                        : "プロシージャ"}
                    </span>
                  </button>
                  <button
                    className="split-run-drop"
                    disabled={!!executingTabs[activeTab.id]}
                    title="SQL実行モードを切替"
                    onClick={(e) => {
                      e.stopPropagation();
                      setRunDropOpen((v) => !v);
                    }}
                  >
                    <ChevronDown size={11} />
                  </button>
                  {runDropOpen && (
                    <div className="popup-menu left-align" onClick={(e) => e.stopPropagation()}>
                      {([
                        ["caret", "キャレット位置 (標準)"],
                        ["from_caret", "キャレット位置以降"],
                        ["all", "先頭からすべて"],
                        ["procedure", "プロシージャ (全体)"],
                      ] as const).map(([m, lbl]) => (
                        <button
                          key={m}
                          className={`popup-item ${execMode === m ? "selected" : ""}`}
                          onClick={() => {
                            setExecMode(m);
                            setRunDropOpen(false);
                          }}
                        >
                          <span className="popup-item-label"><span className="popup-check">{execMode === m ? "✓" : ""}</span>{lbl}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {executingTabs[activeTab.id] && (
                  <button
                    className="mini-pill danger"
                    onClick={handleCancelExecution}
                    title="実行中のSQLを中断して接続をリセットします"
                  >
                    中断
                  </button>
                )}
                <span className="bar-sep" />
                <button
                  className="icon-mini-btn"
                  title="CSV / TSV ⇔ INSERT 文 変換 (⌥⌘I)"
                  onClick={() => setShowCsvModal(true)}
                >
                  <ArrowLeftRight size={14} className="ico-green" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="EXPLAIN 実行計画を取得 (⌘E)"
                  disabled={!activeProfile}
                  onClick={handleExecuteExplain}
                >
                  <HelpCircle size={14} className="ico-purple" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="SQLの比較実行 (処理前/処理後 差分ハイライト)"
                  disabled={!activeSession}
                  onClick={() => setShowCompareModal(true)}
                >
                  <GitCompare size={14} className="ico-blue" />
                </button>
                <span className="bar-sep" />
                <button
                  className="icon-mini-btn"
                  title="元に戻す (⌘Z)"
                  onClick={() => editorRef.current?.undo()}
                >
                  <Undo2 size={14} className="ico-amber" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="やり直す (⇧⌘Z)"
                  onClick={() => editorRef.current?.redo()}
                >
                  <Redo2 size={14} className="ico-green" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="切り取り (⌘X)"
                  onClick={() => {
                    editorRef.current?.focus();
                    document.execCommand("cut");
                  }}
                >
                  <Scissors size={14} className="ico-crimson" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="コピー (⌘C)"
                  onClick={() => {
                    editorRef.current?.focus();
                    document.execCommand("copy");
                  }}
                >
                  <Copy size={14} className="ico-slate" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="貼り付け (⌘V)"
                  onClick={async () => {
                    const txt = await navigator.clipboard.readText().catch(() => "");
                    if (txt) editorRef.current?.insertAtCursor(txt);
                  }}
                >
                  <ClipboardPaste size={14} className="ico-amber" />
                </button>
                <span className="bar-sep" />
                <button
                  className="icon-mini-btn"
                  title="コミット (COMMIT)"
                  disabled={!activeSession || !!executingTabs[activeTab.id]}
                  onClick={() => handleTxCommand("COMMIT;")}
                >
                  <CheckCircle2 size={14} className="ico-green" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="ロールバック (ROLLBACK)"
                  disabled={!activeSession || !!executingTabs[activeTab.id]}
                  onClick={() => handleTxCommand("ROLLBACK;")}
                >
                  <RotateCcw size={14} className="ico-crimson" />
                </button>
                <label
                  className={`tx-auto-rb-toggle ${rollbackOnError ? "active" : ""}`}
                  title="エラーで停止したとき、開いているトランザクションを自動で ROLLBACK します"
                >
                  <input
                    type="checkbox"
                    checked={rollbackOnError}
                    onChange={(e) => {
                      const v = e.target.checked;
                      setRollbackOnError(v);
                      try {
                        localStorage.setItem("kirisql.rollbackOnError", v ? "1" : "0");
                      } catch {}
                    }}
                  />
                  <span>エラー時ROLLBACK</span>
                </label>
                {txStateByTab[activeTab.id]?.inTransaction && (
                  <span
                    className="tx-active-badge"
                    title="このタブでは未コミットのトランザクションが開いています"
                  >
                    TX 進行中
                  </span>
                )}
                <span className="bar-sep" />
                <button
                  className="icon-mini-btn"
                  title="SQL自動整形 (F9)"
                  onClick={() => updateActiveTab({ sql: formatBasicSql(activeTab.sql) })}
                >
                  <AlignLeft size={14} className="ico-blue" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="選択行のコメント切替 (⌘/)"
                  onClick={() => editorRef.current?.toggleComment()}
                >
                  <Hash size={14} className="ico-green" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="インデントを増やす"
                  onClick={() => editorRef.current?.indent()}
                >
                  <IndentIncrease size={14} className="ico-slate" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="インデントを減らす"
                  onClick={() => editorRef.current?.outdent()}
                >
                  <IndentDecrease size={14} className="ico-slate" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="ER図タブを開く (⌘G)"
                  disabled={!activeSession}
                  onClick={() => handleOpenErTab()}
                >
                  <Network size={14} className="ico-purple" />
                </button>
                <button
                  className="icon-mini-btn"
                  title="SQLダンプ出力 (⇧⌘B)"
                  disabled={!activeSession}
                  onClick={() => {
                    setDumpPreselect(null);
                    setShowDumpModal(true);
                  }}
                >
                  <Download size={14} className="ico-teal" />
                </button>
              </div>

              {/* Upper SQL Editor + Draggable Horizontal Splitter + Lower Result Pane */}
              <div className="editor-result-split" ref={splitContainerRef}>
                <div
                  className="editor-pane-wrap"
                  style={{ flex: `0 0 ${Math.round(editorRatio * 100)}%` }}
                >
                  <SqlEditorPane
                    value={activeTab.sql}
                    engine={activeProfile?.engine ?? "mysql"}
                    tables={activeSession?.tables ?? EMPTY_TABLES}
                    dark={dark}
                    accentColor={activeAccent}
                    errorLocation={activeTab.errorLocation}
                    onChange={(next) =>
                      updateActiveTab({ sql: next, errorLocation: null, isDirty: true })
                    }
                    onExecute={handleExecuteSql}
                    onFormat={() => updateActiveTab({ sql: formatBasicSql(activeTab.sql) })}
                    onCursorChange={(line, col) => setCursorPos({ line, col })}
                    editorRef={editorRef}
                  />
                </div>
                <div className="h-splitter" onMouseDown={startEditorSplitDrag} />
                <div className="result-pane-wrap">
                  <ResultPane
                    batch={activeTab.lastBatch}
                    totalMs={activeTab.lastTotalMs}
                    progress={progressByTab[activeTab.id] ?? null}
                    batchMeta={txStateByTab[activeTab.id] ?? null}
                    columnLogicalMap={columnLogicalMap}
                    engine={activeProfile?.engine ?? "mysql"}
                    profileId={activeProfile?.id ?? null}
                    isReadOnly={activeSession?.isReadOnly ?? activeProfile?.isReadOnly ?? false}
                    tables={activeSession?.tables ?? []}
                    explainResult={explainByTab[activeTab.id] ?? null}
                    onRequestExplain={handleExecuteExplain}
                    onRollbackTx={() => handleTxCommand("ROLLBACK;")}
                    onCancelExecution={handleCancelExecution}
                    onToast={(m) => setStatusMessage(m)}
                    onReloadCurrentQuery={handleExecuteSql}
                  />
                </div>
              </div>
            </>
          )}
        </main>
      </div>

      {/* Bottom 3-Cell Status Bar */}
      <footer className="status-bar">
        <span className="status-msg">{statusMessage}</span>
        <span className="status-pos">
          ({cursorPos.line}, {cursorPos.col})
        </span>
        <div className="status-delim-wrap">
          <button
            className="status-delim-btn"
            title="クリックしてSQL区切り文字を切替"
            onClick={(e) => {
              e.stopPropagation();
              setDelimMenuOpen((v) => !v);
            }}
          >
            <span>SQL区切り : &quot;{sqlDelimiter}&quot;</span>
            <ChevronDown size={11} />
          </button>
          {delimMenuOpen && (
            <div className="status-delim-popup" onClick={(e) => e.stopPropagation()}>
              {([
                [";", "セミコロン (;) — 標準"],
                ["/", "スラッシュ単独行 (/) — Oracle/PLSQL"],
                ["GO", "GO 単独行 (GO) — SQL Server"],
              ] as const).map(([val, lbl]) => (
                <button
                  key={val}
                  className={`popup-item ${sqlDelimiter === val ? "selected" : ""}`}
                  onClick={() => {
                    setSqlDelimiter(val);
                    localStorage.setItem("kirisql.sqlDelimiter", val);
                    setDelimMenuOpen(false);
                    setStatusMessage(`SQL区切りを「${val}」に変更しました。`);
                  }}
                >
                  <span className="popup-item-label"><span className="popup-check">{sqlDelimiter === val ? "✓" : ""}</span>{lbl}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </footer>

      {/* Instant Hover Logical-Name Floating Badge */}
      {hoverTip && (
        <div
          className="hover-logical-badge"
          style={{ left: hoverTip.x, top: hoverTip.y }}
        >
          {hoverTip.text}
        </div>
      )}

      {/* Table Context Menu */}
      {ctxMenu && (
        <div
          className="ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => {
              handleOpenTableEditorTab(ctxMenu.profileId, ctxMenu.table);
              setCtxMenu(null);
            }}
          >
            テーブルエディタで開く (データ・カラム・DDL)
          </button>
          <button
            onClick={() => {
              handleOpenSelectTab(ctxMenu.profileId, ctxMenu.table);
              setCtxMenu(null);
            }}
          >
            新規SQLタブで SELECT を開く
          </button>
          <button
            onClick={() => {
              toggleFavorite(ctxMenu.table.name);
              setCtxMenu(null);
            }}
          >
            {favorites.includes(ctxMenu.table.name) ? "お気に入りから解除" : "お気に入りに追加"}
          </button>
          <div className="ctx-sep" />
          <button
            onClick={() => {
              setDummyPreselect(ctxMenu.table.name);
              setShowDummyModal(true);
              setCtxMenu(null);
            }}
          >
            このテーブルへダミーデータ投入...
          </button>
          <button
            onClick={() => {
              setShowDataDiffModal(true);
              setCtxMenu(null);
            }}
          >
            テーブル間データ差分比較を開く...
          </button>
          <button
            onClick={() => {
              setDumpPreselect(ctxMenu.table.name);
              setShowDumpModal(true);
              setCtxMenu(null);
            }}
          >
            このテーブルを SQLダンプ出力...
          </button>
          <button
            onClick={() => {
              setShowCsvModal(true);
              setCtxMenu(null);
            }}
          >
            CSV / TSV ⇔ INSERT 文 変換...
          </button>
        </div>
      )}

      {/* Modals */}
      {showDataDiffModal && activeProfile && activeSession && (
        <DataDiffModal
          profileId={activeProfile.id}
          engine={activeProfile.engine}
          isReadOnly={activeSession.isReadOnly}
          tables={activeSession.tables}
          onClose={() => setShowDataDiffModal(false)}
          onToast={(m) => setStatusMessage(m)}
        />
      )}

      {showMigrationModal && activeProfile && activeSession && (
        <MigrationDdlModal
          dbName={activeProfile.name}
          engine={activeProfile.engine}
          tables={activeSession.tables}
          onClose={() => setShowMigrationModal(false)}
          onOpenSqlInNewTab={(sqlStr) => handleAddTab(sqlStr, "Migration_DDL")}
          onToast={(m) => setStatusMessage(m)}
        />
      )}

      {showDummyModal && activeProfile && activeSession && (
        <DummyDataModal
          profileId={activeProfile.id}
          engine={activeProfile.engine}
          isReadOnly={activeSession.isReadOnly}
          environment={activeProfile.environment}
          tables={activeSession.tables}
          preselectTableName={dummyPreselect}
          onClose={() => setShowDummyModal(false)}
          onOpenSqlInNewTab={(sqlStr) => handleAddTab(sqlStr, "Dummy_Insert")}
          onToast={(m) => setStatusMessage(m)}
        />
      )}

      {showConnModal && (
        <ConnectionModal
          profiles={profiles}
          initialSelectedId={activeProfile?.id ?? null}
          onClose={() => setShowConnModal(false)}
          onSaveProfiles={handleSaveProfiles}
          onConnect={async (p) => {
            await handleConnectProfile(p);
          }}
        />
      )}

      {showTableSearchModal && (
        <div
          className="modal-backdrop"
          onClick={() => setShowTableSearchModal(false)}
        >
          <div
            className="modal-card table-search-modal"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setTableSearchIndex((i) =>
                  tableSearchResult.items.length === 0
                    ? 0
                    : Math.min(tableSearchResult.items.length - 1, i + 1)
                );
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setTableSearchIndex((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter") {
                const hit = tableSearchResult.items[tableSearchIndex];
                if (!hit) return;
                e.preventDefault();
                if (e.shiftKey) {
                  handleOpenSelectTab(hit.profile.id, hit.table);
                } else {
                  handleOpenTableEditorTab(hit.profile.id, hit.table);
                }
                setShowTableSearchModal(false);
              }
            }}
          >
            <div className="modal-header">
              <h3>全スキーマからテーブルを検索</h3>
              <button
                className="icon-mini-btn"
                onClick={() => setShowTableSearchModal(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="ts-input-bar">
              <Search size={15} className="ico-blue" />
              <input
                ref={tableSearchInputRef}
                type="text"
                autoFocus
                value={tableSearchQuery}
                onChange={(e) => {
                  setTableSearchQuery(e.target.value);
                  setTableSearchIndex(0);
                }}
                placeholder="テーブル名・スキーマ.テーブル・論理名・カラム名で検索 (スペース区切りAND対応)"
              />
              {tableSearchQuery && (
                <button
                  className="icon-mini-btn"
                  title="クリア"
                  onClick={() => {
                    setTableSearchQuery("");
                    setTableSearchIndex(0);
                    tableSearchInputRef.current?.focus();
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>
            <div className="ts-filter-bar">
              <select
                value={tableSearchProfileId}
                onChange={(e) => {
                  setTableSearchProfileId(e.target.value);
                  setTableSearchSchema("__all__");
                  setTableSearchIndex(0);
                }}
                title="接続DBで絞り込み"
              >
                <option value="__all__">
                  すべての接続中DB ({connectedProfiles.length})
                </option>
                {connectedProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <select
                value={tableSearchSchema}
                onChange={(e) => {
                  setTableSearchSchema(e.target.value);
                  setTableSearchIndex(0);
                }}
                title="スキーマで絞り込み"
              >
                <option value="__all__">
                  すべてのスキーマ ({tableSearchSchemas.length})
                </option>
                {tableSearchSchemas.map((sc) => (
                  <option key={sc} value={sc}>
                    {sc}
                  </option>
                ))}
              </select>
              <div className="seg-group">
                {([
                  ["all", "すべて"],
                  ["TABLE", "テーブル"],
                  ["VIEW", "ビュー"],
                ] as const).map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    className={tableSearchType === val ? "active" : ""}
                    onClick={() => {
                      setTableSearchType(val);
                      setTableSearchIndex(0);
                    }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              <span className="ts-count">
                {tableSearchResult.total > tableSearchResult.items.length
                  ? `${tableSearchResult.items.length} / ${tableSearchResult.total} 件表示`
                  : `${tableSearchResult.total} 件`}
              </span>
            </div>
            <div className="ts-list" ref={tableSearchListRef}>
              {connectedProfiles.length === 0 ? (
                <div className="inspector-empty">
                  <p>接続中のデータベースがありません。</p>
                  <button
                    className="btn-primary"
                    onClick={() => {
                      setShowTableSearchModal(false);
                      setShowConnModal(true);
                    }}
                  >
                    データベース接続設定を開く
                  </button>
                </div>
              ) : tableSearchResult.items.length === 0 ? (
                <div className="inspector-empty">
                  条件に一致するテーブルが見つかりませんでした。
                </div>
              ) : (
                tableSearchResult.items.map((hit, idx) => {
                  const isActive = idx === tableSearchIndex;
                  return (
                    <div
                      key={`${hit.profile.id}:${hit.schema}.${hit.table.name}`}
                      className={`ts-row ${isActive ? "active" : ""}`}
                      onMouseEnter={() => setTableSearchIndex(idx)}
                      onClick={() => {
                        handleOpenTableEditorTab(hit.profile.id, hit.table);
                        setShowTableSearchModal(false);
                      }}
                    >
                      <div className="ts-row-main">
                        <div className="ts-row-top">
                          {hit.table.tableType === "VIEW" ? (
                            <Eye size={13} className="ico-blue" />
                          ) : (
                            <Table2 size={13} className="ico-crimson" />
                          )}
                          {hit.schema && (
                            <span className="ts-schema-pill">{hit.schema}</span>
                          )}
                          <span className="ts-table-name">{hit.table.name}</span>
                          {hit.table.logicalComment && (
                            <span className="ts-table-logic">
                              {hit.table.logicalComment}
                            </span>
                          )}
                        </div>
                        <div className="ts-row-sub">
                          <span className="ts-conn-tag">
                            <span
                              className={`env-badge env-${hit.profile.environment}`}
                            >
                              {ENV_META[hit.profile.environment].label}
                            </span>
                            <span>{hit.profile.name}</span>
                          </span>
                          <span>カラム {hit.table.columns.length} 件</span>
                          {hit.matchedCols.length > 0 && (
                            <span className="ts-col-match">
                              カラム一致: {hit.matchedCols.join(", ")}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="ts-row-actions">
                        <button
                          type="button"
                          className="mini-pill"
                          title="テーブルエディタで開く (Enter)"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenTableEditorTab(hit.profile.id, hit.table);
                            setShowTableSearchModal(false);
                          }}
                        >
                          開く
                        </button>
                        <button
                          type="button"
                          className="mini-pill"
                          title="新規SQLタブで SELECT を開く (Shift+Enter)"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenSelectTab(hit.profile.id, hit.table);
                            setShowTableSearchModal(false);
                          }}
                        >
                          SELECT
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
            <div className="modal-footer space-between">
              <div className="ts-footer-hint">
                <span>↑↓: 移動</span>
                <span>Enter: テーブルを開く</span>
                <span>Shift+Enter: SELECTタブを開く</span>
                <span>Esc: 閉じる</span>
              </div>
              <button
                className="btn-secondary"
                onClick={() => setShowTableSearchModal(false)}
              >
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}

      {showCsvModal && (
        <CsvInsertModal
          profileId={activeProfile?.id ?? null}
          isReadOnly={activeSession?.isReadOnly ?? activeProfile?.isReadOnly ?? false}
          environment={activeProfile?.environment}
          tables={activeSession?.tables ?? []}
          engine={activeProfile?.engine ?? "mysql"}
          onClose={() => setShowCsvModal(false)}
          onOpenSqlInNewTab={(sqlStr) => handleAddTab(sqlStr, "CSV_Insert")}
          onToast={(m) => setStatusMessage(m)}
        />
      )}

      {showBatchRunModal && activeProfile && (
        <SqlBatchRunModal
          profile={activeProfile}
          session={activeSession}
          tabId={activeTab.id}
          defaultRollbackOnError={rollbackOnError}
          onEnsureConnected={() => handleConnectProfile(activeProfile)}
          onRollbackTx={() => handleTxCommand("ROLLBACK;")}
          onCommitTx={() => handleTxCommand("COMMIT;")}
          onUpdateTxMeta={(res) => {
            setTxStateByTab((prev) => ({
              ...prev,
              [activeTab.id]: {
                totalStatements: res.files.length,
                stoppedAtIndex: res.stoppedAtFileIndex,
                inTransaction: res.inTransaction,
                transactionState: res.transactionState,
                autoRolledBack: res.autoRolledBack,
              },
            }));
          }}
          onToast={(m) => setStatusMessage(m)}
          onClose={() => setShowBatchRunModal(false)}
        />
      )}

      {showDumpModal && activeProfile && activeSession && (
        <SqlDumpModal
          profile={activeProfile}
          tables={activeSession.tables}
          preselectTableName={dumpPreselect}
          onClose={() => setShowDumpModal(false)}
          onToast={(m) => setStatusMessage(m)}
        />
      )}

      {showCompareModal && activeProfile && (
        <SqlCompareModal
          profileId={activeProfile.id}
          profileName={activeProfile.name}
          sqlText={activeTab.sql}
          onClose={() => setShowCompareModal(false)}
        />
      )}

      {showHistoryModal && (
        <div className="modal-backdrop">
          <div className="modal-card history-modal">
            <div className="modal-header">
              <h3>SQL 実行履歴 ({historyItems.length} 件)</h3>
              <button
                className="icon-mini-btn"
                onClick={() => setShowHistoryModal(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="history-list">
              {historyItems.length === 0 ? (
                <div className="inspector-empty">実行履歴はまだありません。</div>
              ) : (
                historyItems.map((h) => (
                  <div
                    key={h.id}
                    className={`history-item ${h.isError ? "err" : ""}`}
                    onDoubleClick={() => {
                      handleAddTab(h.sql);
                      setShowHistoryModal(false);
                    }}
                  >
                    <div className="history-meta">
                      <span>{h.timestamp}</span>
                      <span>{h.profileName}</span>
                      <span>{h.status}</span>
                    </div>
                    <pre className="history-sql">{h.sql}</pre>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
      {/* Bind Parameter Input Modal (:param / @param) */}
      {pendingBind && (
        <div className="modal-backdrop" onClick={() => setPendingBind(null)}>
          <div className="modal-card bind-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>バインド変数の入力 ({pendingBind.params.length} 件)</h3>
              <button className="icon-mini-btn" onClick={() => setPendingBind(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="bind-list">
              {pendingBind.params.map((pName) => {
                const entry = pendingBind.values[pName] ?? {
                  value: "",
                  isNull: false,
                  isRaw: false,
                };
                return (
                  <div key={pName} className="bind-row">
                    <span className="bind-name">{pName}</span>
                    <input
                      type="text"
                      disabled={entry.isNull}
                      value={entry.value}
                      placeholder={entry.isNull ? "NULL" : "値を入力"}
                      onChange={(e) =>
                        setPendingBind((prev) =>
                          prev
                            ? {
                                ...prev,
                                values: {
                                  ...prev.values,
                                  [pName]: { ...entry, value: e.target.value },
                                },
                              }
                            : null
                        )
                      }
                    />
                    <label className="bind-flag">
                      <input
                        type="checkbox"
                        checked={entry.isRaw}
                        disabled={entry.isNull}
                        onChange={(e) =>
                          setPendingBind((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  values: {
                                    ...prev.values,
                                    [pName]: { ...entry, isRaw: e.target.checked },
                                  },
                                }
                              : null
                          )
                        }
                      />
                      数値/生SQL
                    </label>
                    <label className="bind-flag">
                      <input
                        type="checkbox"
                        checked={entry.isNull}
                        onChange={(e) =>
                          setPendingBind((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  values: {
                                    ...prev.values,
                                    [pName]: { ...entry, isNull: e.target.checked },
                                  },
                                }
                              : null
                          )
                        }
                      />
                      NULL
                    </label>
                  </div>
                );
              })}
            </div>
            <div className="modal-footer">
              <button className="btn-secondary" onClick={() => setPendingBind(null)}>
                キャンセル
              </button>
              <button
                className="btn-primary"
                onClick={() => {
                  for (const k of Object.keys(pendingBind.values)) {
                    lastBindValuesRef.current[k] = pendingBind.values[k];
                  }
                  const eng = activeProfile?.engine ?? "mysql";
                  const { rawSql, selStart, selEnd, values } = pendingBind;
                  let resolved: string;
                  let nextSelEnd: number | null = selEnd;
                  if (selEnd !== null && selEnd > selStart) {
                    const subSlice = substituteBindParameters(
                      rawSql.slice(selStart, selEnd),
                      values,
                      eng
                    );
                    resolved = rawSql.slice(0, selStart) + subSlice + rawSql.slice(selEnd);
                    nextSelEnd = selStart + subSlice.length;
                  } else {
                    resolved = substituteBindParameters(rawSql, values, eng);
                  }
                  setPendingBind(null);
                  checkSafetyThenExecute(resolved, selStart, nextSelEnd);
                }}
              >
                適用して実行
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SQL Safety Guard Confirmation Modal */}
      {pendingSafety && activeProfile && (
        <div className="modal-backdrop" onClick={() => setPendingSafety(null)}>
          <div className="modal-card safety-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>実行確認 — {activeProfile.name}</h3>
              <button className="icon-mini-btn" onClick={() => setPendingSafety(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="safety-body">
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <span className={`env-badge env-${activeProfile.environment}`}>
                  {ENV_META[activeProfile.environment].label}
                </span>
                <strong>{activeProfile.name}</strong>
              </div>
              <div className="safety-banner">
                {pendingSafety.assessment.reasons.map((r, i) => (
                  <div key={i}>・{r}</div>
                ))}
              </div>
              <pre className="safety-sql-preview">{pendingSafety.resolvedSql}</pre>
            </div>
            <div className="modal-footer">
              <button className="btn-secondary" onClick={() => setPendingSafety(null)}>
                キャンセル
              </button>
              <button
                className="btn-danger"
                onClick={() => {
                  const { resolvedSql, selStart, selEnd } = pendingSafety;
                  setPendingSafety(null);
                  executeResolvedBatch(resolvedSql, selStart, selEnd);
                }}
              >
                確認して実行する
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Password Prompt Modal (for profiles with savePassword === false) */}
      {pendingPwdPrompt && (
        <div
          className="modal-backdrop"
          onClick={() => {
            pendingPwdPrompt.resolve(null);
            setPendingPwdPrompt(null);
          }}
        >
          <div
            className="modal-card pwd-prompt-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h3>パスワード入力</h3>
              <button
                className="icon-mini-btn"
                onClick={() => {
                  pendingPwdPrompt.resolve(null);
                  setPendingPwdPrompt(null);
                }}
              >
                <X size={16} />
              </button>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const val = pendingPwdPrompt.draft;
                pendingPwdPrompt.resolve(val);
                setPendingPwdPrompt(null);
              }}
            >
              <div className="pwd-prompt-body">
                <div className="pwd-prompt-meta">
                  <span
                    className={`env-badge env-${pendingPwdPrompt.profile.environment}`}
                  >
                    {ENV_META[pendingPwdPrompt.profile.environment].label}
                  </span>
                  <strong>{pendingPwdPrompt.profile.name}</strong>
                </div>
                <div className="pwd-prompt-sub">
                  {pendingPwdPrompt.profile.username}@{pendingPwdPrompt.profile.host}:
                  {pendingPwdPrompt.profile.port}
                </div>
                <div className="form-row">
                  <label>パスワード（この接続中のみメモリに保持し、保存しません）</label>
                  <input
                    type="password"
                    autoFocus
                    value={pendingPwdPrompt.draft}
                    onChange={(e) =>
                      setPendingPwdPrompt((prev) =>
                        prev ? { ...prev, draft: e.target.value } : null
                      )
                    }
                  />
                </div>
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    pendingPwdPrompt.resolve(null);
                    setPendingPwdPrompt(null);
                  }}
                >
                  キャンセル
                </button>
                <button type="submit" className="btn-primary">
                  接続
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Window Perimeter Resize Handles (macOS WKWebView resize cursor parity) */}
      <div
        className="win-resize-edge win-resize-w"
        onMouseDown={() => getCurrentWindow().startResizeDragging("West").catch(() => {})}
      />
      <div
        className="win-resize-edge win-resize-e"
        onMouseDown={() => getCurrentWindow().startResizeDragging("East").catch(() => {})}
      />
      <div
        className="win-resize-edge win-resize-s"
        onMouseDown={() => getCurrentWindow().startResizeDragging("South").catch(() => {})}
      />
      <div
        className="win-resize-edge win-resize-sw"
        onMouseDown={() => getCurrentWindow().startResizeDragging("SouthWest").catch(() => {})}
      />
      <div
        className="win-resize-edge win-resize-se"
        onMouseDown={() => getCurrentWindow().startResizeDragging("SouthEast").catch(() => {})}
      />
    </div>
  );
};

export default App;
