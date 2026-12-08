import React, { useEffect, useMemo, useRef, useState } from "react";
import { Copy, Play, Square, X } from "lucide-react";
import { api } from "../api";
import { quoteIdent, quoteQualifiedTable } from "../excelClipboard";
import {
  buildPagedSelect,
  computeDataDiff,
  DIFF_DISPLAY_LIMIT,
  DiffCancelled,
  fetchAllInChunks,
  type DiffEntry,
} from "../dataDiff";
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
  // 反映には生成した文の配列をそのまま使う（値に改行を含むと表示用テキストの行分割では文が壊れるため）
  const [syncStmts, setSyncStmts] = useState<string[]>([]);
  const [busy, setBusy] = useState<boolean>(false);
  const [status, setStatus] = useState<string>("比較元テーブルと比較先テーブルを選んで実行してください。");
  const [syncProg, setSyncProg] = useState<DmlProgressEvent | null>(null);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const syncJobIdRef = useRef<string>("");
  // 比較（分割取得）中かどうかと、中止の指示
  const [diffing, setDiffing] = useState<boolean>(false);
  const cancelRef = useRef<boolean>(false);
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
    return () => {
      cancelRef.current = true;
      unlisten?.();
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
    setSyncStmts([]);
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
      // 大きいテーブルも全件を比べられるよう、主キー順に DIFF_CHUNK_ROWS 件ずつ分割して取得する。
      // 取得上限はアプリ共通の設定を使わず、1 ページ分 + 1 件を個別に渡す（打ち切りを検知するため）。
      const qPk = pkCols.map((c) => quoteIdent(c, engine));
      const runOne = async (tabId: string, sql: string, maxRows: number) => {
        const res = await api.executeSqlBatch({
          profileId,
          tabId,
          fullText: sql,
          selectedStart: null,
          selectedEnd: null,
          mode: "all",
          stopOnError: true,
          maxRows,
        });
        const r0 = res.items[0]?.result;
        if (!r0 || r0.isError) throw new Error(r0?.statusMessage || "取得エラー");
        return r0;
      };
      const countOf = async (tabId: string, qTbl: string) => {
        const r0 = await runOne(tabId, `SELECT COUNT(*) FROM ${qTbl};`, 1);
        return Number(r0.rows[0]?.[0] ?? 0);
      };
      const [srcTotal, tgtTotal] = await Promise.all([countOf("diff-src", qSrc), countOf("diff-tgt", qTgt)]);
      let srcDone = 0;
      let tgtDone = 0;
      const fmt = (n: number) => n.toLocaleString("ja-JP");
      const showProgress = () =>
        setStatus(
          `取得中... 比較元 ${fmt(srcDone)} / ${fmt(srcTotal)} 行・比較先 ${fmt(tgtDone)} / ${fmt(tgtTotal)} 行`
        );
      showProgress();
      const fetchSide = (tabId: string, qTbl: string, onProgress: (n: number) => void) =>
        fetchAllInChunks({
          fetchPage: (offset, limit) => runOne(tabId, buildPagedSelect(qTbl, qPk, limit, offset), limit + 1),
          onProgress: (n) => {
            onProgress(n);
            showProgress();
          },
          isCancelled: () => cancelRef.current,
        });
      const [resSrc, resTgt] = await Promise.all([
        fetchSide("diff-src", qSrc, (n) => (srcDone = n)),
        fetchSide("diff-tgt", qTgt, (n) => (tgtDone = n)),
      ]);
      // 0 行の結果には列名が付かないことがあるので、テーブル定義の列名で補う
      if (resSrc.columns.length === 0) resSrc.columns = srcTbl.columns.map((c) => c.name);
      if (resTgt.columns.length === 0) resTgt.columns = tgtTbl.columns.map((c) => c.name);
      setStatus(`比較中... (比較元 ${fmt(resSrc.rows.length)} 行・比較先 ${fmt(resTgt.rows.length)} 行)`);
      await new Promise((r) => setTimeout(r, 0));
      const r = computeDataDiff({
        src: resSrc,
        tgt: resTgt,
        pkCols,
        engine,
        qTgt,
      });
      if (!r.ok) {
        setStatus(r.error);
        return;
      }
      const outDiffs = r.diffs;
      const stmts = r.stmts;
      setColumns(r.columns);
      // 一覧・SQL欄は先頭だけ表示する（数十万件を描画すると画面が固まるため）。コピー・反映は全件
      setDiffs(outDiffs.slice(0, DIFF_DISPLAY_LIMIT));
      setSyncSql(
        stmts.slice(0, DIFF_DISPLAY_LIMIT).join("\n") +
          (stmts.length > DIFF_DISPLAY_LIMIT
            ? `\n-- ……ほか ${fmt(stmts.length - DIFF_DISPLAY_LIMIT)} 文（表示は先頭 ${fmt(DIFF_DISPLAY_LIMIT)} 文のみ。コピー・反映は全 ${fmt(stmts.length)} 文）`
            : "")
      );
      setSyncStmts(stmts);
      setStatus(
        `比較完了 (${fmt(resSrc.rows.length)} 行 / ${fmt(resTgt.rows.length)} 行): 差分 ${fmt(outDiffs.length)} 件${
          outDiffs.length > DIFF_DISPLAY_LIMIT ? `（一覧は先頭 ${fmt(DIFF_DISPLAY_LIMIT)} 件のみ表示）` : ""
        } (追加 ${
          outDiffs.filter((d) => d.kind === "added").length
        } / 変更 ${outDiffs.filter((d) => d.kind === "changed").length} / 削除 ${
          outDiffs.filter((d) => d.kind === "deleted").length
        })`
      );
    } catch (e) {
      if (e instanceof DiffCancelled) setStatus("比較を中止しました。");
      else setStatus(`比較エラー: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
      setDiffing(false);
    }
  };

  const handleApplySync = async () => {
    if (isReadOnly) return;
    const stmts = syncStmts;
    if (stmts.length === 0) return;
    const jid = `diff-sync-${Date.now()}`;
    syncJobIdRef.current = jid;
    startTimeRef.current = Date.now();
    setElapsedSec(0);
    setSyncProg({
      jobId: jid,
      currentIndex: 0,
      totalCount: stmts.length,
      preview: "同期SQLを反映開始...",
      done: false,
    });
    setBusy(true);
    try {
      const n = await api.executeDmlBatch(profileId, stmts, jid);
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
            <button className="btn-secondary" onClick={() => (cancelRef.current = true)}>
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
                      const isChg = d.changedCols.has(ci);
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
                    if (syncStmts.length === 0) return;
                    await navigator.clipboard.writeText(syncStmts.join("\n"));
                    onToast("同期SQLをコピーしました。");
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
