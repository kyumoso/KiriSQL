import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { api } from "../api";
import type { BatchStatusMeta } from "../components/ResultPane";
import type { SqlEditorHandle } from "../components/SqlEditorPane";
import { useSetStatus } from "../context/StatusContext";
import {
  assessSqlSafety,
  extractBindParameters,
  normalizeSqlDelimiter,
  substituteBindParameters,
  type BindInputValue,
  type SqlSafetyAssessment,
} from "../sqlSafetyAndBind";
import type {
  BatchStatementItem,
  ConnectionProfile,
  DmlPreviewResponse,
  ExplainResult,
  FileBatchExecutionResponse,
  QueryResult,
  SchemaSnapshot,
  SqlDelimiter,
  SqlProgressEvent,
  SqlTabDoc,
} from "../types";

/**
 * SQL 実行まわりの状態と処理をまとめたフック。
 *
 * 実行の流れ:
 *   execute() → (バインド変数があれば入力ダイアログ: pendingBind → applyBindValues)
 *            → checkSafetyThenExecute() → (危険なSQLなら確認ダイアログ: pendingSafety → confirmSafety)
 *            → executeResolvedBatch() で実際に実行
 *
 * 実行状態・トランザクション状態・EXPLAIN 結果・進捗はタブごとに保持する。
 */

export type ExecMode = "caret" | "from_caret" | "all" | "procedure";

interface UseSqlExecutionArgs {
  activeTab: SqlTabDoc;
  activeProfile: ConnectionProfile | null;
  activeSession: SchemaSnapshot | null;
  /** 未接続なら接続する。成功時はスキーマ、失敗・キャンセル時は null */
  ensureConnected: (profile: ConnectionProfile) => Promise<SchemaSnapshot | null>;
  patchTab: (tabId: string, patch: Partial<SqlTabDoc>) => void;
  updateActiveTab: (patch: Partial<SqlTabDoc>) => void;
  editorRef: RefObject<SqlEditorHandle | null>;
  /** 本番以外の接続でも UPDATE / DELETE の前に確認する（設定画面） */
  confirmDmlEverywhere: boolean;
}

interface PendingBind {
  params: string[];
  values: Record<string, BindInputValue>;
  rawSql: string;
  selStart: number;
  selEnd: number | null;
}

/** 確認ダイアログに出す「対象になる行」の状態。UPDATE / DELETE が無いときは null */
export type DmlPreviewState =
  | { status: "loading" }
  | { status: "done"; result: DmlPreviewResponse }
  | { status: "error"; message: string };

interface PendingSafety {
  assessment: SqlSafetyAssessment;
  /** 確認ダイアログに出す、実際に実行される文 */
  targets: string[];
  preview: DmlPreviewState | null;
  resolvedSql: string;
  selStart: number;
  selEnd: number | null;
}

/** 対象の行を調べる価値のある文が含まれていそうか（正確な判定は Rust 側） */
const hasUpdateOrDelete = (targets: string[]) => targets.some((t) => /\b(?:UPDATE|DELETE)\b/i.test(t));

const DELIMITER_KEY = "kirisql.sqlDelimiter";
const ROLLBACK_ON_ERROR_KEY = "kirisql.rollbackOnError";

export function useSqlExecution({
  activeTab,
  activeProfile,
  activeSession,
  ensureConnected,
  patchTab,
  updateActiveTab,
  editorRef,
  confirmDmlEverywhere,
}: UseSqlExecutionArgs) {
  const setStatus = useSetStatus();
  const [execMode, setExecMode] = useState<ExecMode>("caret");
  const [sqlDelimiter, setSqlDelimiter] = useState<SqlDelimiter>(
    () => (localStorage.getItem(DELIMITER_KEY) as SqlDelimiter) || ";"
  );
  const [rollbackOnError, setRollbackOnError] = useState<boolean>(
    () => localStorage.getItem(ROLLBACK_ON_ERROR_KEY) === "1"
  );
  const [progressByTab, setProgressByTab] = useState<Record<string, SqlProgressEvent | null>>({});
  const [txStateByTab, setTxStateByTab] = useState<Record<string, BatchStatusMeta>>({});
  const [explainByTab, setExplainByTab] = useState<Record<string, ExplainResult | null>>({});
  // 二重実行防止用。state は描画用、ref は非同期処理の中で最新値を即座に見るため
  const executingTabsRef = useRef<Set<string>>(new Set());
  const [executingTabs, setExecutingTabs] = useState<Record<string, boolean>>({});
  const lastBindValuesRef = useRef<Record<string, BindInputValue>>({});
  const [pendingBind, setPendingBind] = useState<PendingBind | null>(null);
  const [pendingSafety, setPendingSafety] = useState<PendingSafety | null>(null);

  // バックエンドからの実行進捗イベントを購読
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    api
      .onSqlProgress((ev) => {
        setProgressByTab((prev) => ({
          ...prev,
          [ev.tabId]: ev.done ? null : ev,
        }));
        if (!ev.done) {
          setStatus(`実行中 (${ev.currentIndex + 1}/${ev.totalCount}) — ${ev.preview}`);
        }
      })
      .then((u) => {
        unlisten = u;
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, [setStatus]);

  const changeDelimiter = (val: SqlDelimiter) => {
    setSqlDelimiter(val);
    localStorage.setItem(DELIMITER_KEY, val);
    setStatus(`SQL区切りを「${val}」に変更しました。`);
  };

  const changeRollbackOnError = (v: boolean) => {
    setRollbackOnError(v);
    try {
      localStorage.setItem(ROLLBACK_ON_ERROR_KEY, v ? "1" : "0");
    } catch {}
  };

  const cancelExecution = useCallback(() => {
    api.cancelSqlBatch(activeTab.id).catch(() => {});
    setStatus("SQL実行の中断を要求しました...");
  }, [activeTab.id, setStatus]);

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
        setStatus("このタブではすでにSQLを実行中です。完了を待つか「中断」を押してください。");
        return;
      }
      executingTabsRef.current.add(tabId);
      setExecutingTabs((prev) => ({ ...prev, [tabId]: true }));
      try {
        let sess = sessionOverride ?? activeSession;
        if (!sess) {
          sess = await ensureConnected(activeProfile);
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
            setStatus(`[${activeProfile.name}] 接続が切れていたため自動再接続中...`);
            const reconnected = await ensureConnected(activeProfile);
            if (!reconnected) return;
            res = await runOnce();
          } else {
            throw err1;
          }
        }
        patchTab(tabId, {
          lastBatch: res.items,
          lastTotalMs: res.totalMs,
          errorLocation: res.firstError,
        });
        const txState = res.transactionState ?? (res.inTransaction ? "open" : "closed");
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
          setStatus(`[${activeProfile.name}] SQL実行を中断しました（タブ接続をリセット済み）`);
        } else if (res.stoppedAtIndex != null) {
          const txHint = res.autoRolledBack
            ? "自動ROLLBACK済"
            : txState === "open"
            ? "トランザクション継続中（未コミット）"
            : txState === "unknown"
            ? "トランザクション状態: 不明"
            : "トランザクション未開始";
          const lineHint = res.firstError ? `${res.firstError.lineNumber}行目 · ` : "";
          setStatus(
            `[${activeProfile.name}] #${res.stoppedAtIndex}/${res.totalStatements} 文目でエラー停止 (${lineHint}${txHint})`
          );
        } else if (res.firstError) {
          setStatus(
            `[${activeProfile.name}] エラー発生 (${res.firstError.lineNumber}行目) — ${res.firstError.message}`
          );
        } else {
          setStatus(
            `[${activeProfile.name}] SQL実行完了 (${res.items.length} 文, ${res.totalMs.toFixed(1)} ms)${res.inTransaction ? " [TX進行中]" : ""}`
          );
        }
      } catch (e) {
        setStatus(`実行エラー: ${String(e)}`);
      } finally {
        executingTabsRef.current.delete(tabId);
        setExecutingTabs((prev) => ({ ...prev, [tabId]: false }));
      }
    },
    [
      activeProfile,
      activeSession,
      activeTab.id,
      ensureConnected,
      execMode,
      patchTab,
      rollbackOnError,
      setStatus,
      sqlDelimiter,
      updateActiveTab,
    ]
  );

  /** 本番接続などで危険なSQLなら確認ダイアログを出し、問題なければそのまま実行する */
  const checkSafetyThenExecute = useCallback(
    async (resolvedSql: string, selStart: number, selEnd: number | null, sessionOverride?: SchemaSnapshot) => {
      if (!activeProfile) return;
      const sess = sessionOverride ?? activeSession;
      if (!sess) return;
      if (!sess.isReadOnly) {
        let targets: string[];
        try {
          // 実行時と同じ引数で、実際に流れる文だけを取り出す
          targets = await api.resolveSqlTargets({
            engine: activeProfile.engine,
            fullText: normalizeSqlDelimiter(resolvedSql, sqlDelimiter),
            selectedStart: selStart,
            selectedEnd: selEnd,
            mode: execMode,
          });
        } catch (e) {
          setStatus(`実行対象のSQLを確認できなかったため、実行を中止しました: ${String(e)}`);
          return;
        }
        const assessment = assessSqlSafety(
          targets,
          activeProfile.environment,
          activeProfile.engine,
          execMode === "procedure",
          confirmDmlEverywhere
        );
        if (assessment.requiresConfirm) {
          const pending: PendingSafety = {
            assessment,
            targets,
            preview: hasUpdateOrDelete(targets) ? { status: "loading" } : null,
            resolvedSql,
            selStart,
            selEnd,
          };
          setPendingSafety(pending);
          if (pending.preview) {
            const show = (preview: DmlPreviewState) =>
              // 待っている間に閉じた・別の SQL の確認に変わったときは捨てる
              setPendingSafety((cur) => (cur?.targets === targets ? { ...cur, preview } : cur));
            api
              .previewDml({ profileId: activeProfile.id, tabId: activeTab.id, statements: targets })
              .then((result) => show({ status: "done", result }))
              .catch((e) => show({ status: "error", message: String(e) }));
          }
          return;
        }
      }
      executeResolvedBatch(resolvedSql, selStart, selEnd, sess);
    },
    [
      activeProfile,
      activeSession,
      activeTab.id,
      confirmDmlEverywhere,
      execMode,
      sqlDelimiter,
      executeResolvedBatch,
      setStatus,
    ]
  );

  /** 実行ボタン / ⌘Return / F5 */
  const execute = useCallback(async () => {
    if (!activeProfile) {
      setStatus("接続先が未選択です。上部のDBプルダウンから接続先を選んでください。");
      return;
    }
    if (activeTab.kind !== "sql") return;
    if (executingTabsRef.current.has(activeTab.id)) {
      setStatus("このタブではすでにSQLを実行中です。完了を待つか「中断」を押してください。");
      return;
    }
    let sess = activeSession;
    if (!sess) {
      sess = await ensureConnected(activeProfile);
      if (!sess) return;
    }
    const sel = editorRef.current?.getSelection() ?? { start: 0, end: 0 };
    const selEnd = sel.end > sel.start ? sel.end : null;
    // 選択位置はエディタ内の文書が基準。CRLF のファイルを開いた直後の activeTab.sql は改行が 2 文字で位置がずれる
    const fullText = editorRef.current?.getText() ?? activeTab.sql;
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
  }, [activeProfile, activeSession, activeTab, checkSafetyThenExecute, editorRef, ensureConnected, setStatus]);

  /** バインド変数ダイアログで「実行」が押されたとき */
  const applyBindValues = (values: Record<string, BindInputValue>) => {
    if (!pendingBind) return;
    for (const k of Object.keys(values)) {
      lastBindValuesRef.current[k] = values[k];
    }
    const eng = activeProfile?.engine ?? "mysql";
    const { rawSql, selStart, selEnd } = pendingBind;
    let resolved: string;
    let nextSelStart = selStart;
    let nextSelEnd: number | null = selEnd;
    if (selEnd !== null && selEnd > selStart) {
      const subSlice = substituteBindParameters(rawSql.slice(selStart, selEnd), values, eng).sql;
      resolved = rawSql.slice(0, selStart) + subSlice + rawSql.slice(selEnd);
      nextSelEnd = selStart + subSlice.length;
    } else {
      const sub = substituteBindParameters(rawSql, values, eng);
      resolved = sub.sql;
      // 値の長さの分だけキャレット位置も動かさないと、別の文が実行対象になる
      nextSelStart = sub.mapOffset(selStart);
    }
    setPendingBind(null);
    checkSafetyThenExecute(resolved, nextSelStart, nextSelEnd);
  };

  /** 危険SQLの確認ダイアログで「確認して実行」が押されたとき */
  const confirmSafety = () => {
    if (!pendingSafety) return;
    const { resolvedSql, selStart, selEnd } = pendingSafety;
    setPendingSafety(null);
    executeResolvedBatch(resolvedSql, selStart, selEnd);
  };

  const explain = async () => {
    if (!activeProfile || activeTab.kind !== "sql") return;
    if (!activeTab.sql.trim()) {
      setStatus("EXPLAIN 対象のSQL文がありません。");
      return;
    }
    if (!activeSession) {
      const sess = await ensureConnected(activeProfile);
      if (!sess) return;
    }
    try {
      const res = await api.executeExplain(activeProfile.id, activeTab.sql);
      setExplainByTab((prev) => ({ ...prev, [activeTab.id]: res }));
      setStatus(`EXPLAIN 実行計画を取得しました (${res.executionTimeMs.toFixed(1)} ms)`);
    } catch (e) {
      setStatus(`EXPLAIN エラー: ${String(e)}`);
    }
  };

  const runTxCommand = async (cmd: "COMMIT;" | "ROLLBACK;") => {
    if (!activeProfile) return;
    if (executingTabsRef.current.has(activeTab.id)) {
      setStatus("SQL実行中のためトランザクション操作を実行できません。完了または中断後に再度お試しください。");
      return;
    }
    if (!activeSession) {
      const sess = await ensureConnected(activeProfile);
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
      setStatus(`[${activeProfile.name}] ${cmd} を実行しました。`);
    } catch (e) {
      setStatus(String(e));
    }
  };

  /**
   * 結果グリッドの編集を反映したあと、その結果の SELECT だけを流し直して差し替える。
   * エディタの内容は実行しない（続けて書いてある UPDATE などをもう一度流さないため）。
   */
  const refetchResult = async (item: BatchStatementItem): Promise<void> => {
    if (!activeProfile) throw new Error("接続先が選ばれていません");
    const tabId = activeTab.id;
    if (executingTabsRef.current.has(tabId)) throw new Error("このタブで別のSQLを実行中です");
    executingTabsRef.current.add(tabId);
    setExecutingTabs((prev) => ({ ...prev, [tabId]: true }));
    try {
      const res = await api.executeSqlBatch({
        profileId: activeProfile.id,
        tabId,
        fullText: item.sql,
        selectedStart: null,
        selectedEnd: null,
        mode: "all",
        stopOnError: true,
        rollbackOnError: false,
      });
      const next = res.items[0];
      if (!next || next.result.isError) {
        throw new Error(next?.result.statusMessage ?? "結果がありません");
      }
      patchTab(tabId, {
        lastBatch: activeTab.lastBatch.map((b) => (b === item ? next : b)),
        lastTotalMs: res.totalMs,
      });
      const txState = res.transactionState ?? (res.inTransaction ? "open" : "closed");
      setTxStateByTab((prev) => ({
        ...prev,
        [tabId]: {
          ...(prev[tabId] ?? { totalStatements: 1, stoppedAtIndex: null, autoRolledBack: false }),
          inTransaction: res.inTransaction ?? false,
          transactionState: txState,
        },
      }));
    } finally {
      executingTabsRef.current.delete(tabId);
      setExecutingTabs((prev) => ({ ...prev, [tabId]: false }));
    }
  };

  /** フォルダ一括実行の結果をアクティブタブのトランザクション状態へ反映 */
  const applyFileBatchTxMeta = (res: FileBatchExecutionResponse) => {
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
  };

  /** タブを閉じたときにそのタブのトランザクション状態を捨てる */
  const forgetTab = (tabId: string) => {
    setTxStateByTab((prev) => {
      if (!(tabId in prev)) return prev;
      const next = { ...prev };
      delete next[tabId];
      return next;
    });
  };

  return {
    execMode,
    setExecMode,
    sqlDelimiter,
    changeDelimiter,
    rollbackOnError,
    changeRollbackOnError,
    isExecuting: !!executingTabs[activeTab.id],
    progress: progressByTab[activeTab.id] ?? null,
    txState: txStateByTab[activeTab.id] ?? null,
    explainResult: explainByTab[activeTab.id] ?? null,
    pendingBind,
    cancelBind: () => setPendingBind(null),
    applyBindValues,
    pendingSafety,
    cancelSafety: () => setPendingSafety(null),
    confirmSafety,
    execute,
    cancelExecution,
    explain,
    runTxCommand,
    refetchResult,
    applyFileBatchTxMeta,
    forgetTab,
  };
}
