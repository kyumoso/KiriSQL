import React, { useEffect, useMemo, useRef, useState } from "react";
import { Download, X } from "lucide-react";
import { api } from "../api";
import type { ConnectionProfile, DumpProgressEvent, TableMeta } from "../types";

interface SqlDumpModalProps {
  profile: ConnectionProfile;
  tables: TableMeta[];
  preselectTableName?: string | null;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export const SqlDumpModal: React.FC<SqlDumpModalProps> = ({
  profile,
  tables,
  preselectTableName,
  onClose,
  onToast,
}) => {
  const realTables = useMemo(
    () => tables.filter((t) => t.tableType !== "VIEW"),
    [tables]
  );
  const [filter, setFilter] = useState("");
  const [checked, setChecked] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const t of realTables) {
      const key = `${t.schema}.${t.name}`;
      init[key] = preselectTableName ? t.name === preselectTableName : true;
    }
    return init;
  });
  const [mode, setMode] = useState<"both" | "ddl" | "data">("both");
  const [includeDrop, setIncludeDrop] = useState(true);
  const [disableFk, setDisableFk] = useState(true);
  const [wrapTx, setWrapTx] = useState(true);
  const [bulkInsert, setBulkInsert] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("準備完了");
  const [dumpProg, setDumpProg] = useState<DumpProgressEvent | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const startTimeRef = useRef(0);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    api
      .onDumpProgress((ev) => {
        setDumpProg(ev);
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
    if (!busy) return;
    const timer = window.setInterval(() => {
      setElapsedSec((Date.now() - startTimeRef.current) / 1000);
    }, 200);
    return () => window.clearInterval(timer);
  }, [busy]);

  const visibleTables = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return realTables;
    return realTables.filter(
      (t) =>
        `${t.schema}.${t.name}`.toLowerCase().includes(q) ||
        (t.logicalComment ?? "").toLowerCase().includes(q)
    );
  }, [realTables, filter]);

  const selectedCount = useMemo(
    () => realTables.filter((t) => checked[`${t.schema}.${t.name}`]).length,
    [realTables, checked]
  );

  const handleExport = async () => {
    const targets: [string, string][] = realTables
      .filter((t) => checked[`${t.schema}.${t.name}`])
      .map((t) => [t.schema, t.name]);
    if (targets.length === 0) {
      setStatus("出力対象のテーブルを1件以上選択してください。");
      return;
    }
    const path = await api.saveFileDialog(`${profile.name}_dump.sql`, [
      { name: "SQL", extensions: ["sql"] },
    ]);
    if (!path) return;
    setBusy(true);
    startTimeRef.current = Date.now();
    setElapsedSec(0);
    setDumpProg({
      currentIndex: 0,
      totalTables: targets.length,
      currentTable: targets[0] ? targets[0][1] : "",
      exportedRows: 0,
      done: false,
    });
    setStatus("SQLダンプを書き出し中...");
    try {
      const msg = await api.generateSqlDump({
        profileId: profile.id,
        tables: targets,
        includeStructure: mode !== "data",
        includeData: mode !== "ddl",
        includeDrop,
        disableFk,
        wrapTransaction: wrapTx,
        bulkInsert,
        outputPath: path,
      });
      setStatus(msg);
      onToast(`SQLダンプ完了: ${msg}`);
    } catch (e) {
      setStatus(`エラー: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const pct =
    dumpProg && dumpProg.totalTables > 0
      ? Math.min(100, Math.round((dumpProg.currentIndex / dumpProg.totalTables) * 100))
      : 0;

  return (
    <div className="modal-backdrop">
      <div className="modal-card converter-modal">
        <div className="modal-header">
          <h3>SQL ダンプ出力 (mysqldump 互換) — {profile.name}</h3>
          <button className="icon-mini-btn" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="dump-body">
          <div className="dump-left">
            <div className="dump-filter-row">
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="テーブル名・論理名で絞り込み"
              />
              <button
                className="mini-pill"
                onClick={() => {
                  const next = { ...checked };
                  visibleTables.forEach((t) => (next[`${t.schema}.${t.name}`] = true));
                  setChecked(next);
                }}
              >
                全選択
              </button>
              <button
                className="mini-pill"
                onClick={() => {
                  const next = { ...checked };
                  visibleTables.forEach((t) => (next[`${t.schema}.${t.name}`] = false));
                  setChecked(next);
                }}
              >
                全解除
              </button>
              <span className="dump-count">
                選択: {selectedCount} / {realTables.length}
              </span>
            </div>

            <div className="grid-scroll">
              <table className="kiri-grid">
                <thead>
                  <tr>
                    <th style={{ width: 30 }}></th>
                    <th>テーブル名</th>
                    <th>論理名</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleTables.map((t) => {
                    const key = `${t.schema}.${t.name}`;
                    return (
                      <tr key={key} title={`${key}${t.logicalComment ? ` — ${t.logicalComment}` : ""}`}>
                        <td>
                          <input
                            type="checkbox"
                            checked={!!checked[key]}
                            onChange={(e) =>
                              setChecked((prev) => ({ ...prev, [key]: e.target.checked }))
                            }
                          />
                        </td>
                        <td className="tbl-phys">{key}</td>
                        <td className="col-logic">{t.logicalComment ?? ""}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <div className="dump-right">
            <div className="form-row">
              <label>出力内容</label>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value as "both" | "ddl" | "data")}
              >
                <option value="both">構造 + データ (標準)</option>
                <option value="ddl">構造 (DDL) のみ</option>
                <option value="data">データ (INSERT) のみ</option>
              </select>
            </div>
            <label className="dump-check">
              <input
                type="checkbox"
                checked={includeDrop}
                onChange={(e) => setIncludeDrop(e.target.checked)}
              />
              DROP TABLE IF EXISTS を含める
            </label>
            <label className="dump-check">
              <input
                type="checkbox"
                checked={disableFk}
                onChange={(e) => setDisableFk(e.target.checked)}
              />
              外部キー制約を一時無効化 (FK無効)
            </label>
            <label className="dump-check">
              <input
                type="checkbox"
                checked={wrapTx}
                onChange={(e) => setWrapTx(e.target.checked)}
              />
              トランザクションで囲む (BEGIN / COMMIT)
            </label>
            <label className="dump-check">
              <input
                type="checkbox"
                checked={bulkInsert}
                onChange={(e) => setBulkInsert(e.target.checked)}
              />
              バルク INSERT で高速出力 (200行単位)
            </label>
            <p className="dump-note">
              mysqldump コマンド不要・SSH トンネル経由の接続でもそのまま .sql ファイルへ書き出せます。
            </p>
          </div>
        </div>

        {dumpProg && (
          <div className="modal-progress-box">
            <div className="modal-progress-head">
              <span className="modal-progress-title">
                {dumpProg.done
                  ? "SQLダンプ書き出し完了"
                  : `出力中: ${dumpProg.currentTable}`}
              </span>
              <span className="modal-progress-pct">{pct}%</span>
            </div>
            <div className="modal-progress-track">
              <div className="modal-progress-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="modal-progress-meta">
              <span>
                テーブル: {dumpProg.currentIndex} / {dumpProg.totalTables} · 累計{" "}
                {dumpProg.exportedRows.toLocaleString()} 行
              </span>
              <span>経過 {elapsedSec.toFixed(1)} 秒</span>
            </div>
          </div>
        )}

        <div className="modal-footer space-between">
          <span className="conv-status">{status}</span>
          <div style={{ display: "flex", gap: "8px" }}>
            <button className="btn-secondary" disabled={busy} onClick={onClose}>
              閉じる
            </button>
            <button className="btn-primary" disabled={busy} onClick={handleExport}>
              <Download size={13} /> {busy ? "出力中..." : "SQLダンプを書き出す..."}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
