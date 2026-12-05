import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  FileCode2,
  FolderOpen,
  Play,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import { api } from "../api";
import {
  ENV_META,
  type ConnectionProfile,
  type FileBatchExecutionResponse,
  type FileBatchProgressEvent,
  type SchemaSnapshot,
  type SqlFileEntry,
} from "../types";

interface SqlBatchRunModalProps {
  profile: ConnectionProfile;
  session: SchemaSnapshot | null;
  tabId: string;
  defaultRollbackOnError: boolean;
  onEnsureConnected: () => Promise<SchemaSnapshot | null>;
  onRollbackTx: () => Promise<void>;
  onCommitTx: () => Promise<void>;
  onUpdateTxMeta: (res: FileBatchExecutionResponse) => void;
  onToast: (msg: string) => void;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms.toFixed(1)} ms`;
}

export const SqlBatchRunModal: React.FC<SqlBatchRunModalProps> = ({
  profile,
  session,
  tabId,
  defaultRollbackOnError,
  onEnsureConnected,
  onRollbackTx,
  onCommitTx,
  onUpdateTxMeta,
  onToast,
  onClose,
}) => {
  const [sourceLabel, setSourceLabel] = useState<string>("");
  const [files, setFiles] = useState<SqlFileEntry[]>([]);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [stopOnError, setStopOnError] = useState<boolean>(true);
  const [rollbackOnError, setRollbackOnError] = useState<boolean>(defaultRollbackOnError);

  const [running, setRunning] = useState<boolean>(false);
  const [progress, setProgress] = useState<FileBatchProgressEvent | null>(null);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [result, setResult] = useState<FileBatchExecutionResponse | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const activeJobIdRef = useRef<string>("");

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    api
      .onFileBatchProgress((ev) => {
        if (ev.jobId !== activeJobIdRef.current) return;
        setProgress(ev.done ? null : ev);
      })
      .then((u) => {
        unlisten = u;
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!running) {
      setElapsedSec(0);
      return;
    }
    const started = performance.now();
    const timer = window.setInterval(() => {
      setElapsedSec((performance.now() - started) / 1000);
    }, 200);
    return () => window.clearInterval(timer);
  }, [running]);

  const handlePickFolder = async () => {
    const picked = await api.openDirectoryDialog();
    if (typeof picked !== "string" || !picked) return;
    setErrorBanner(null);
    try {
      const list = await api.listSqlFilesInDir(picked);
      setSourceLabel(picked);
      setFiles(list);
      setSelectedPaths(new Set(list.map((f) => f.path)));
      setResult(null);
      if (list.length === 0) {
        setErrorBanner("選択したフォルダ内に .sql ファイルが見つかりませんでした。");
      }
    } catch (e) {
      setErrorBanner(String(e));
    }
  };

  const handlePickFiles = async () => {
    const picked = await api.openMultiFilesDialog([
      { name: "SQL", extensions: ["sql"] },
    ]);
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    if (paths.length === 0) return;
    setErrorBanner(null);
    try {
      const list = await api.statSqlFiles(paths);
      setSourceLabel(
        list.length === 1 ? list[0].path : `${list.length} 個のSQLファイルを選択`
      );
      setFiles(list);
      setSelectedPaths(new Set(list.map((f) => f.path)));
      setResult(null);
    } catch (e) {
      setErrorBanner(String(e));
    }
  };

  const togglePath = (p: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  };

  const targetFiles = useMemo(
    () => files.filter((f) => selectedPaths.has(f.path)),
    [files, selectedPaths]
  );

  const totalSelectedBytes = useMemo(
    () => targetFiles.reduce((acc, f) => acc + f.sizeBytes, 0),
    [targetFiles]
  );

  const handleRun = async () => {
    if (targetFiles.length === 0 || running) return;
    setErrorBanner(null);
    setResult(null);

    let sess = session;
    if (!sess) {
      sess = await onEnsureConnected();
      if (!sess) {
        setErrorBanner("データベースへ接続できませんでした。");
        return;
      }
    }
    if (sess.isReadOnly) {
      setErrorBanner("読み取り専用保護ロックが有効なため、更新系SQLを含む一括実行はブロックされます。");
    }

    const jobId = crypto.randomUUID();
    activeJobIdRef.current = jobId;
    setRunning(true);
    try {
      const res = await api.executeSqlFilesBatch({
        profileId: profile.id,
        tabId,
        filePaths: targetFiles.map((f) => f.path),
        stopOnError,
        rollbackOnError,
        jobId,
      });
      setResult(res);
      onUpdateTxMeta(res);
      if (res.stoppedAtFileIndex != null) {
        const stoppedFile = res.files[res.stoppedAtFileIndex - 1];
        onToast(
          `[${profile.name}] ${stoppedFile?.name ?? `#${res.stoppedAtFileIndex}`} でエラー停止しました`
        );
      } else if (res.aborted) {
        onToast(`[${profile.name}] ファイル一括実行を中断しました`);
      } else {
        onToast(
          `[${profile.name}] ${res.files.length} ファイル実行完了 (合計 ${res.totalAffectedRows.toLocaleString("ja-JP")} 件反映, ${formatMs(res.totalMs)})`
        );
      }
    } catch (e) {
      setErrorBanner(String(e));
    } finally {
      setRunning(false);
      setProgress(null);
    }
  };

  const handleAbort = async () => {
    await api.cancelFileBatch().catch(() => {});
  };

  const handleCopySummaryTsv = async () => {
    if (!result) return;
    const header = ["No", "ファイル名", "サイズ", "状態", "実行文数", "反映件数", "所要時間", "エラー"];
    const lines = [
      header.join("\t"),
      ...result.files.map((f, idx) =>
        [
          idx + 1,
          f.name,
          formatBytes(f.sizeBytes),
          f.status === "ok"
            ? "完了"
            : f.status === "error"
            ? `エラー(#${f.stoppedAtStatement ?? "-"}文目)`
            : f.status === "aborted"
            ? "中断"
            : "未実行",
          `${f.statementsExecuted}/${f.statementsTotal}`,
          f.affectedRows,
          formatMs(f.elapsedMs),
          (f.errorMessage ?? "").replace(/\s+/g, " "),
        ].join("\t")
      ),
    ];
    await navigator.clipboard.writeText(lines.join("\n")).catch(() => {});
    onToast("ファイル別の実行結果サマリを TSV でコピーしました。");
  };

  const summaryByPath = useMemo(() => {
    const m = new Map<string, FileBatchExecutionResponse["files"][number]>();
    if (result) {
      for (const item of result.files) m.set(item.path, item);
    }
    return m;
  }, [result]);

  const progressPct = useMemo(() => {
    if (!progress || progress.totalFiles === 0) return 0;
    const fileFrac =
      progress.totalStmtsInFile > 0
        ? progress.currentStmtIndex / progress.totalStmtsInFile
        : 0;
    return Math.min(
      100,
      Math.round(((progress.currentFileIndex + fileFrac) / progress.totalFiles) * 100)
    );
  }, [progress]);

  return (
    <div className="modal-backdrop" onClick={() => !running && onClose()}>
      <div
        className="modal-card batch-files-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <h3>フォルダ / 大容量 SQL 一括実行</h3>
            <span className={`env-badge env-${profile.environment}`}>
              {ENV_META[profile.environment].label}
            </span>
            <span style={{ fontWeight: 600 }}>{profile.name}</span>
            {(session?.isReadOnly ?? profile.isReadOnly) && (
              <span className="tree-status-pill connected" style={{ borderColor: "var(--danger)", color: "var(--danger)", background: "rgba(226, 100, 92, 0.14)" }}>
                読取専用
              </span>
            )}
          </div>
          <button
            className="icon-mini-btn"
            disabled={running}
            onClick={onClose}
            title="閉じる"
          >
            <X size={16} />
          </button>
        </div>

        <div className="conv-toolbar">
          <button
            className="btn-secondary"
            disabled={running}
            onClick={handlePickFolder}
          >
            <FolderOpen size={14} className="ico-amber" /> フォルダを選択 (.sql 名前順)
          </button>
          <button
            className="btn-secondary"
            disabled={running}
            onClick={handlePickFiles}
          >
            <FileCode2 size={14} className="ico-blue" /> SQLファイルを選択 (大容量直実行)
          </button>
          {files.length > 0 && (
            <>
              <button
                className="mini-pill"
                disabled={running}
                onClick={() => setSelectedPaths(new Set(files.map((f) => f.path)))}
              >
                全選択
              </button>
              <button
                className="mini-pill"
                disabled={running}
                onClick={() => setSelectedPaths(new Set())}
              >
                全解除
              </button>
              <span className="dump-count" style={{ marginLeft: "auto" }}>
                選択: {targetFiles.length} / {files.length} ファイル ({formatBytes(totalSelectedBytes)})
              </span>
            </>
          )}
        </div>

        <div className="conv-options">
          <label>
            <input
              type="checkbox"
              checked={stopOnError}
              disabled={running}
              onChange={(e) => setStopOnError(e.target.checked)}
            />
            エラーで停止する
          </label>
          <label>
            <input
              type="checkbox"
              checked={rollbackOnError}
              disabled={running}
              onChange={(e) => setRollbackOnError(e.target.checked)}
            />
            止まったら ROLLBACK する
          </label>
          <span className="batch-files-note">
            エディタに読み込まずディスクから直接・同一接続で順番に流します（DELIMITER / 日本語 / 4MB超ファイル対応）
          </span>
        </div>

        {sourceLabel && (
          <div className="batch-source-bar" title={sourceLabel}>
            対象: {sourceLabel}
          </div>
        )}

        {errorBanner && <div className="safety-banner" style={{ margin: "8px 14px 0" }}>{errorBanner}</div>}

        {result && (result.stoppedAtFileIndex != null || result.inTransaction || result.transactionState === "unknown" || result.autoRolledBack) && (
          <div
            className={`error-stop-banner ${
              result.autoRolledBack
                ? "tx-rolled"
                : result.transactionState === "open" || result.inTransaction
                ? "tx-open"
                : result.transactionState === "unknown"
                ? "tx-rolled"
                : "tx-closed"
            }`}
          >
            <span className="error-stop-index">
              {result.stoppedAtFileIndex != null
                ? `#${result.stoppedAtFileIndex} / ${result.files.length} ファイル目 (${result.files[result.stoppedAtFileIndex - 1]?.name ?? ""}) の #${result.stoppedAtStatement ?? "-"} 文目でエラー停止`
                : result.aborted
                ? "ユーザー操作により中断しました"
                : "全ファイル完了"}
            </span>
            <span className="error-stop-tx">
              {result.autoRolledBack
                ? "自動 ROLLBACK 実行済み（トランザクション終了）"
                : result.transactionState === "open" || result.inTransaction
                ? "トランザクションが開いたままです（未コミット）"
                : result.transactionState === "unknown"
                ? "トランザクション状態: 不明（判定クエリ取得不可）"
                : "トランザクションは開いていません"}
            </span>
            {(result.transactionState === "open" ||
              result.transactionState === "unknown" ||
              result.inTransaction) &&
              !result.autoRolledBack && (
                <div style={{ display: "flex", gap: "6px" }}>
                  <button
                    className="error-stop-rb-btn"
                    onClick={async () => {
                      await onRollbackTx();
                      setResult((prev) =>
                        prev
                          ? { ...prev, inTransaction: false, transactionState: "closed" }
                          : null
                      );
                    }}
                  >
                    <RotateCcw size={11} style={{ marginRight: 4, verticalAlign: "-1px" }} />
                    ROLLBACK
                  </button>
                  <button
                    className="mini-pill commit-btn"
                    onClick={async () => {
                      await onCommitTx();
                      setResult((prev) =>
                        prev
                          ? { ...prev, inTransaction: false, transactionState: "closed" }
                          : null
                      );
                    }}
                  >
                    COMMIT
                  </button>
                </div>
              )}
          </div>
        )}

        <div className="batch-files-table-wrap">
          {files.length === 0 ? (
            <div className="inspector-empty" style={{ padding: "48px 20px" }}>
              上の「フォルダを選択」または「SQLファイルを選択」から対象の SQL を選んでください。
              <br />
              フォルダ内の .sql ファイルは名前順に自動で並びます。
            </div>
          ) : (
            <table className="kiri-grid batch-files-table">
              <thead>
                <tr>
                  <th style={{ width: 32, textAlign: "center" }}>選択</th>
                  <th style={{ width: 42, textAlign: "right" }}>No</th>
                  <th>ファイル名</th>
                  <th style={{ width: 82, textAlign: "right" }}>サイズ</th>
                  <th style={{ width: 130 }}>状態</th>
                  <th style={{ width: 86, textAlign: "right" }}>実行文数</th>
                  <th style={{ width: 92, textAlign: "right" }}>反映件数</th>
                  <th style={{ width: 88, textAlign: "right" }}>所要時間</th>
                </tr>
              </thead>
              <tbody>
                {files.map((f, idx) => {
                  const checked = selectedPaths.has(f.path);
                  const sum = summaryByPath.get(f.path);
                  const isCurrent =
                    running && progress?.currentFileName === f.name;
                  return (
                    <React.Fragment key={f.path}>
                      <tr
                        className={
                          sum?.status === "error"
                            ? "batch-row-err"
                            : sum?.status === "ok"
                            ? "batch-row-ok"
                            : isCurrent
                            ? "batch-row-running"
                            : ""
                        }
                      >
                        <td style={{ textAlign: "center" }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={running}
                            onChange={() => togglePath(f.path)}
                          />
                        </td>
                        <td className="cell-num">{idx + 1}</td>
                        <td className="batch-file-name" title={f.path}>
                          {f.name}
                        </td>
                        <td className="cell-num">{formatBytes(f.sizeBytes)}</td>
                        <td>
                          {isCurrent ? (
                            <span className="batch-status running">実行中...</span>
                          ) : !sum ? (
                            <span className="batch-status pending">
                              {checked ? "待機中" : "対象外"}
                            </span>
                          ) : sum.status === "ok" ? (
                            <span className="batch-status ok">完了</span>
                          ) : sum.status === "error" ? (
                            <span className="batch-status err">
                              エラー (#{sum.stoppedAtStatement ?? "-"}文目)
                            </span>
                          ) : sum.status === "aborted" ? (
                            <span className="batch-status pending">中断</span>
                          ) : (
                            <span className="batch-status pending">未実行</span>
                          )}
                        </td>
                        <td className="cell-num">
                          {sum ? `${sum.statementsExecuted} / ${sum.statementsTotal}` : "-"}
                        </td>
                        <td className="cell-num">
                          {sum ? `${sum.affectedRows.toLocaleString("ja-JP")} 件` : "-"}
                        </td>
                        <td className="cell-num">
                          {sum && sum.status !== "pending" ? formatMs(sum.elapsedMs) : "-"}
                        </td>
                      </tr>
                      {sum?.errorMessage && (
                        <tr className="batch-row-err-detail">
                          <td colSpan={8}>{sum.errorMessage}</td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {running && (
          <div className="modal-progress-box">
            <div className="modal-progress-head">
              <span className="modal-progress-title">
                {progress
                  ? `[${progress.currentFileIndex + 1}/${progress.totalFiles}] ${progress.currentFileName} (文 ${progress.currentStmtIndex + 1}/${progress.totalStmtsInFile})`
                  : "実行準備中..."}
              </span>
              <span className="modal-progress-pct">{progressPct}%</span>
            </div>
            <div className="modal-progress-track">
              <div
                className="modal-progress-fill"
                style={{ width: `${Math.max(4, progressPct)}%` }}
              />
            </div>
            <div className="modal-progress-meta">
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {progress?.preview || "SQL解析中..."}
              </span>
              <span>経過 {elapsedSec.toFixed(1)} 秒</span>
            </div>
          </div>
        )}

        <div className="modal-footer space-between">
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            {result && (
              <>
                <span className="conv-status">
                  完了: {result.files.filter((f) => f.status === "ok").length} / {result.files.length} ファイル · 合計反映: {result.totalAffectedRows.toLocaleString("ja-JP")} 件 · 合計時間: {formatMs(result.totalMs)}
                </span>
                <button className="mini-pill" onClick={handleCopySummaryTsv}>
                  <Copy size={12} /> サマリをコピー (TSV)
                </button>
              </>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {running ? (
              <button className="btn-danger" onClick={handleAbort}>
                <Square size={12} fill="currentColor" /> 中断
              </button>
            ) : (
              <>
                <button className="btn-secondary" onClick={onClose}>
                  閉じる
                </button>
                <button
                  className="run-btn"
                  disabled={targetFiles.length === 0}
                  onClick={handleRun}
                >
                  <Play size={12} fill="currentColor" /> {targetFiles.length} ファイルを順番に実行
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
