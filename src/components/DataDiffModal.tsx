import React, { useEffect, useMemo, useRef, useState } from "react";
import { Copy, Play, Square, X } from "lucide-react";
import { api } from "../api";
import { quoteIdent, quoteQualifiedTable } from "../excelClipboard";
import { DIFF_DISPLAY_LIMIT, type DataDiffProgress, type DiffEntry } from "../dataDiff";
import type { DbEngine, DmlProgressEvent, TableMeta } from "../types";

interface DataDiffModalProps {
  profileId: string;
  engine: DbEngine;
  isReadOnly: boolean;
  tables: TableMeta[];
  onClose: () => void;
  onToast: (msg: string) => void;
}

export const DataDiffModal: React.FC<DataDiffModalProps> = ({
  profileId,
  engine,
  isReadOnly,
  tables,
  onClose,
  onToast,
}) => {
  const realTables = useMemo(() => tables.filter((t) => t.tableType !== "VIEW"), [tables]);
  const [srcKey, setSrcKey] = useState<string>(
    realTables[0] ? `${realTables[0].schema}.${realTables[0].name}` : ""
  );
  const [tgtKey, setTgtKey] = useState<string>(
    realTables[1]
      ? `${realTables[1].schema}.${realTables[1].name}`
      : realTables[0]
      ? `${realTables[0].schema}.${realTables[0].name}`
      : ""
  );
  const [columns, setColumns] = useState<string[]>([]);
  const [diffs, setDiffs] = useState<DiffEntry[]>([]);
  const [syncSql, setSyncSql] = useState<string>("");
  // 同期SQLの全文は Rust 側に残っている。コピー・反映はこの ID で取り出す
  const [diffId, setDiffId] = useState<string | null>(null);
  const [stmtCount, setStmtCount] = useState<number>(0);
  const [busy, setBusy] = useState<boolean>(false);
  const [status, setStatus] = useState<string>("比較元テーブルと比較先テーブルを選んで実行してください。");
  const [syncProg, setSyncProg] = useState<DmlProgressEvent | null>(null);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const syncJobIdRef = useRef<string>("");
  // 比較（分割取得）中かどうかと、中止の指示
  const [diffing, setDiffing] = useState<boolean>(false);
  const cancelRef = useRef<boolean>(false);
  const diffJobIdRef = useRef<string>("");
  const startTimeRef = useRef<number>(0);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    api
      .onDmlProgress((ev) => {
        if (ev.jobId && ev.jobId === syncJobIdRef.current) {
          setSyncProg(ev);
        }
      })
      .then((u) => {
        unlisten = u;
      })
      .catch(() => {});
    let unlistenDiff: (() => void) | undefined;
    api
      .onDataDiffProgress((ev: DataDiffProgress) => {
        if (ev.jobId !== diffJobIdRef.current) return;
        const fmt = (n: number | null) => (n === null ? "?" : n.toLocaleString("ja-JP"));
        setStatus(
          ev.phase === "compare"
            ? `比較中... (比較元 ${fmt(ev.srcDone)} 行・比較先 ${fmt(ev.tgtDone)} 行)`
            : `取得中... 比較元 ${fmt(ev.srcDone)} / ${fmt(ev.srcTotal)} 行・比較先 ${fmt(ev.tgtDone)} / ${fmt(ev.tgtTotal)} 行`
        );
      })
      .then((u) => {
        unlistenDiff = u;
      })
      .catch(() => {});
    return () => {
      cancelRef.current = true;
      if (diffJobIdRef.current) api.cancelDataDiff(diffJobIdRef.current).catch(() => {});
      api.releaseDataDiff().catch(() => {});
      unlisten?.();
      unlistenDiff?.();
      api.closeTabConnection(profileId, "diff-src").catch(() => {});
      api.closeTabConnection(profileId, "diff-tgt").catch(() => {});
    };
  }, [profileId]);

  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => {
      setElapsedSec((Date.now() - startTimeRef.current) / 1000);
    }, 200);
    return () => window.clearInterval(timer);
  }, [busy]);

  const runDiff = async () => {
    const srcTbl = realTables.find((t) => `${t.schema}.${t.name}` === srcKey);
    const tgtTbl = realTables.find((t) => `${t.schema}.${t.name}` === tgtKey);
    if (!srcTbl || !tgtTbl) return;
    setBusy(true);
    setDiffing(true);
    cancelRef.current = false;
    startTimeRef.current = Date.now();
    setElapsedSec(0);
    setStatus("データ差分を比較中...");
    // 前回の結果が残ったまま「比較先へ反映」されないよう、先に消しておく
    setDiffs([]);
    setColumns([]);
    setSyncSql("");
    setDiffId(null);
    setStmtCount(0);
    const jobId = `diff-${Date.now()}`;
    diffJobIdRef.current = jobId;
    try {
      const qSrc = quoteQualifiedTable(
        srcTbl.schema && srcTbl.schema !== "main" ? `${srcTbl.schema}.${srcTbl.name}` : srcTbl.name,
        engine
      );
      const qTgt = quoteQualifiedTable(
        tgtTbl.schema && tgtTbl.schema !== "main" ? `${tgtTbl.schema}.${tgtTbl.name}` : tgtTbl.name,
        engine
      );
      const pkCols = srcTbl.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
      if (pkCols.length === 0) {
        setStatus(
          `比較元 ${srcTbl.name} に主キーがないため比較できません（行の対応が取れず、誤った同期SQLになるため）。`
        );
        return;
      }
      // 取得・比較・同期SQLの生成は Rust 側で行う（全行を画面側へ送らない）
      const r = await api.runDataDiff({
        profileId,
        jobId,
        qSrc,
        qTgt,
        pkCols,
        srcColumns: srcTbl.columns.map((c) => c.name),
        tgtColumns: tgtTbl.columns.map((c) => c.name),
        displayLimit: DIFF_DISPLAY_LIMIT,
      });
      if (cancelRef.current) throw new Error("中止しました");
      const fmt = (n: number) => n.toLocaleString("ja-JP");
      setColumns(r.columns);
      // 一覧・SQL欄は先頭だけ表示する（数十万件を描画すると画面が固まるため）。コピー・反映は全件
      setDiffs(r.diffs);
      setSyncSql(
        r.stmtsPreview.join("\n") +
          (r.totalDiffs > DIFF_DISPLAY_LIMIT
            ? `\n-- ……ほか ${fmt(r.totalDiffs - DIFF_DISPLAY_LIMIT)} 文（表示は先頭 ${fmt(DIFF_DISPLAY_LIMIT)} 文のみ。コピー・反映は全 ${fmt(r.totalDiffs)} 文）`
            : "")
      );
      setDiffId(r.totalDiffs > 0 ? r.diffId : null);
      setStmtCount(r.totalDiffs);
      setStatus(
        `比較完了 (${fmt(r.srcRows)} 行 / ${fmt(r.tgtRows)} 行): 差分 ${fmt(r.totalDiffs)} 件${
          r.totalDiffs > DIFF_DISPLAY_LIMIT ? `（一覧は先頭 ${fmt(DIFF_DISPLAY_LIMIT)} 件のみ表示）` : ""
        } (追加 ${r.added} / 変更 ${r.changed} / 削除 ${r.deleted})`
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === "中止しました") setStatus("比較を中止しました。");
      else setStatus(`比較エラー: ${msg}`);
    } finally {
      diffJobIdRef.current = "";
      setBusy(false);
      setDiffing(false);
    }
  };

  const handleApplySync = async () => {
    if (isReadOnly) return;
    if (!diffId || stmtCount === 0) return;
    const jid = `diff-sync-${Date.now()}`;
    syncJobIdRef.current = jid;
    startTimeRef.current = Date.now();
    setElapsedSec(0);
    setSyncProg({
      jobId: jid,
      currentIndex: 0,
      totalCount: stmtCount,
      preview: "同期SQLを反映開始...",
      done: false,
    });
    setBusy(true);
    try {
      const n = await api.applyDataDiff(profileId, diffId, jid);
      onToast(`同期SQL (${n} 文) を反映しました。`);
      await runDiff();
    } catch (e) {
      setStatus(`同期エラー: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card converter-modal">
        <div className="modal-header">
          <h3>テーブル間データ差分比較・同期SQL生成</h3>
          <button className="icon-mini-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="conv-toolbar">
          <span>比較元 (正):</span>
          <select value={srcKey} onChange={(e) => setSrcKey(e.target.value)}>
            {realTables.map((t) => (
              <option key={`s-${t.schema}.${t.name}`} value={`${t.schema}.${t.name}`}>
                {t.schema}.{t.name}
              </option>
            ))}
          </select>
          <span>比較先 (反映側):</span>
          <select value={tgtKey} onChange={(e) => setTgtKey(e.target.value)}>
            {realTables.map((t) => (
              <option key={`t-${t.schema}.${t.name}`} value={`${t.schema}.${t.name}`}>
                {t.schema}.{t.name}
              </option>
            ))}
          </select>
          {diffing ? (
            <button
              className="btn-secondary"
              onClick={() => {
                cancelRef.current = true;
                if (diffJobIdRef.current) api.cancelDataDiff(diffJobIdRef.current).catch(() => {});
              }}
            >
              <Square size={12} /> 中止 ({elapsedSec.toFixed(0)} 秒)
            </button>
          ) : (
            <button className="run-btn" disabled={busy} onClick={runDiff}>
              <Play size={12} /> 差分比較を実行
            </button>
          )}
        </div>

        <div className="diff-split-body">
          <div className="grid-scroll" style={{ flex: 1 }}>
            <table className="kiri-grid">
              <thead>
                <tr>
                  <th>差分</th>
                  {columns.map((c, ci) => (
                    <th key={ci}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {diffs.map((d, idx) => (
                  <tr key={idx} className={`diff-row-${d.kind}`}>
                    <td>
                      <strong>
                        {d.kind === "added" ? "追加" : d.kind === "deleted" ? "削除" : "変更"}
                      </strong>
                    </td>
                    {columns.map((_, ci) => {
                      const isChg = d.changedCols.includes(ci);
                      return (
                        <td key={ci} className={isChg ? "diff-cell-changed" : ""}>
                          {d.kind === "changed" && isChg
                            ? `${d.tgtRow?.[ci] ?? "NULL"} → ${d.srcRow?.[ci] ?? "NULL"}`
                            : d.kind === "deleted"
                            ? d.tgtRow?.[ci] ?? "NULL"
                            : d.srcRow?.[ci] ?? "NULL"}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="diff-sql-pane">
            <div className="conv-pane-hdr">
              <span>自動生成された同期 SQL</span>
              <div className="conv-pane-btns">
                <button
                  className="mini-pill"
                  onClick={async () => {
                    if (!diffId) return;
                    try {
                      const text = await api.dataDiffSqlText(diffId);
                      await navigator.clipboard.writeText(text);
                      onToast("同期SQLをコピーしました。");
                    } catch (e) {
                      onToast(`コピーに失敗しました: ${String(e)}`);
                    }
                  }}
                >
                  <Copy size={12} /> コピー
                </button>
                <button
                  className="mini-pill commit-btn"
                  disabled={!syncSql || isReadOnly}
                  onClick={handleApplySync}
                >
                  比較先へ反映
                </button>
              </div>
            </div>
            <textarea value={syncSql} readOnly />
          </div>
        </div>

        {syncProg && (
          <div className="modal-progress-box">
            <div className="modal-progress-head">
              <span className="modal-progress-title">
                {syncProg.done ? "同期SQLの反映完了" : `反映中: ${syncProg.preview}`}
              </span>
              <span className="modal-progress-pct">
                {syncProg.totalCount > 0
                  ? Math.min(100, Math.round((syncProg.currentIndex / syncProg.totalCount) * 100))
                  : 0}%
              </span>
            </div>
            <div className="modal-progress-track">
              <div
                className="modal-progress-fill"
                style={{
                  width: `${
                    syncProg.totalCount > 0
                      ? Math.min(100, Math.round((syncProg.currentIndex / syncProg.totalCount) * 100))
                      : 0
                  }%`,
                }}
              />
            </div>
            <div className="modal-progress-meta">
              <span>進捗: {syncProg.currentIndex} / {syncProg.totalCount} 文</span>
              <span>経過 {elapsedSec.toFixed(1)} 秒</span>
            </div>
          </div>
        )}

        <div className="modal-footer space-between">
          <span className="conv-status">{status}</span>
          <button className="btn-secondary" disabled={busy} onClick={onClose}>
            閉じる
          </button>
        </div>
      </div>
    </div>
  );
};
