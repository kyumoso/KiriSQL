import React, { useEffect, useMemo, useRef, useState } from "react";
import { Play, X } from "lucide-react";
import { api } from "../api";
import { quoteIdent, quoteQualifiedTable } from "../excelClipboard";
import type { DbEngine, DmlProgressEvent, EnvTag, TableMeta } from "../types";

interface DummyDataModalProps {
  profileId: string;
  engine: DbEngine;
  isReadOnly: boolean;
  environment?: EnvTag;
  tables: TableMeta[];
  preselectTableName?: string | null;
  onClose: () => void;
  onOpenSqlInNewTab: (sql: string) => void;
  onToast: (msg: string) => void;
}

const FAMILIES = ["佐藤", "鈴木", "高橋", "田中", "渡辺", "山本", "中村", "小林"];
const GIVENS = ["健太", "美咲", "翔太", "彩乃", "大輔", "結衣", "直樹", "遥"];

export const DummyDataModal: React.FC<DummyDataModalProps> = ({
  profileId,
  engine,
  isReadOnly,
  environment,
  tables,
  preselectTableName,
  onClose,
  onOpenSqlInNewTab,
  onToast,
}) => {
  const realTables = useMemo(() => tables.filter((t) => t.tableType !== "VIEW"), [tables]);
  const initial = useMemo(() => {
    const found = preselectTableName
      ? realTables.find((t) => t.name === preselectTableName)
      : realTables[0];
    return found ? `${found.schema}.${found.name}` : "";
  }, [realTables, preselectTableName]);

  const [selectedKey, setSelectedKey] = useState<string>(initial);
  const [rowCount, setRowCount] = useState<number>(20);
  const [busy, setBusy] = useState<boolean>(false);
  const [status, setStatus] = useState<string>("対象テーブルと件数を選んで投入してください。");
  const [dmlProg, setDmlProg] = useState<DmlProgressEvent | null>(null);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const jobIdRef = useRef<string>("");
  const startTimeRef = useRef<number>(0);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    api
      .onDmlProgress((ev) => {
        if (ev.jobId && ev.jobId === jobIdRef.current) {
          setDmlProg(ev);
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

  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => {
      setElapsedSec((Date.now() - startTimeRef.current) / 1000);
    }, 200);
    return () => window.clearInterval(timer);
  }, [busy]);

  const table = realTables.find((t) => `${t.schema}.${t.name}` === selectedKey) ?? null;

  const batchStatements = useMemo(() => {
    if (!table || rowCount <= 0) return [];
    const count = Math.min(10000, Math.max(1, rowCount));
    const baseSeq = (Math.floor(Date.now() / 1000) % 10000) + 1000;
    const fq =
      table.schema && table.schema !== "main" ? `${table.schema}.${table.name}` : table.name;
    const qTbl = quoteQualifiedTable(fq, engine);
    const qCols = table.columns.map((c) => quoteIdent(c.name, engine)).join(", ");

    const chunkSize = 100;
    const stmts: string[] = [];
    for (let start = 0; start < count; start += chunkSize) {
      const end = Math.min(count, start + chunkSize);
      const tuples: string[] = [];
      for (let i = start; i < end; i++) {
        const seq = baseSeq + i;
        const vals = table.columns.map((c) => {
          const n = c.name.toLowerCase();
          const dt = c.dataType.toUpperCase();
          if (c.isPrimaryKey && dt.includes("INT")) return String(seq);
          if (dt.includes("BOOL") || dt === "TINYINT(1)") return engine === "postgresql" ? "FALSE" : "0";
          if (dt.includes("INT") || dt.includes("DECIMAL") || dt.includes("FLOAT") || dt.includes("DOUBLE") || dt.includes("NUMERIC")) {
            if (n.includes("flg") || n.includes("flag")) return "0";
            if (n.includes("amount") || n.includes("price") || n.includes("salary")) return String((i + 1) * 1000);
            return String((i + 1) * 10);
          }
          if (dt.includes("DATETIME") || dt.includes("TIMESTAMP")) {
            const day = String((i % 28) + 1).padStart(2, "0");
            return `'2026-12-${day} 10:00:00'`;
          }
          if (dt.includes("DATE")) {
            const day = String((i % 28) + 1).padStart(2, "0");
            return `'2026-12-${day}'`;
          }
          if (n.includes("email") || n.includes("mail")) return `'dummy_${seq}@example.jp'`;
          if (n.includes("code")) return `'${String(seq).padStart(4, "0")}'`;
          if (n.includes("name")) return `'${FAMILIES[i % FAMILIES.length]} ${GIVENS[(i * 3) % GIVENS.length]}'`;
          return `'サンプル_${seq}'`;
        });
        tuples.push(`    (${vals.join(", ")})`);
      }
      stmts.push(`INSERT INTO ${qTbl} (${qCols}) VALUES\n${tuples.join(",\n")};`);
    }
    return stmts;
  }, [table, rowCount, engine]);

  const previewSql = useMemo(() => batchStatements.join("\n\n"), [batchStatements]);

  const handleInsertNow = async () => {
    if (batchStatements.length === 0 || isReadOnly) return;
    if (environment === "prod") {
      const ok = window.confirm(
        `本番環境 (prod) のテーブル「${table?.name ?? ""}」へダミーデータ ${rowCount} 件を直接投入します。\n本当に実行してもよろしいですか？`
      );
      if (!ok) return;
    }
    const jid = `dummy-${Date.now()}`;
    jobIdRef.current = jid;
    startTimeRef.current = Date.now();
    setElapsedSec(0);
    setDmlProg({
      jobId: jid,
      currentIndex: 0,
      totalCount: batchStatements.length,
      preview: `${table?.name ?? ""} へ投入開始...`,
      done: false,
    });
    setBusy(true);
    try {
      await api.executeDmlBatch(profileId, batchStatements, jid);
      onToast(`${table?.name} へダミーデータ ${rowCount} 件を投入しました。`);
      onClose();
    } catch (e) {
      setStatus(`投入エラー: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const pct =
    dmlProg && dmlProg.totalCount > 0
      ? Math.min(100, Math.round((dmlProg.currentIndex / dmlProg.totalCount) * 100))
      : 0;

  return (
    <div className="modal-backdrop">
      <div className="modal-card history-modal">
        <div className="modal-header">
          <h3>ダミーデータ一括投入</h3>
          <button className="icon-mini-btn" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="conv-toolbar">
          <span>テーブル:</span>
          <select value={selectedKey} disabled={busy} onChange={(e) => setSelectedKey(e.target.value)}>
            {realTables.map((t) => (
              <option key={`${t.schema}.${t.name}`} value={`${t.schema}.${t.name}`}>
                {t.schema}.{t.name}
                {t.logicalComment ? ` — ${t.logicalComment}` : ""}
              </option>
            ))}
          </select>
          <span>件数:</span>
          <input
            type="number"
            style={{ width: 84 }}
            min={1}
            max={10000}
            disabled={busy}
            value={rowCount}
            onChange={(e) => setRowCount(Number(e.target.value) || 20)}
          />
        </div>

        <div className="conv-pane" style={{ flex: 1, padding: "10px 14px" }}>
          <div className="conv-pane-hdr">
            <span>生成プレビュー SQL ({batchStatements.length} バッチ)</span>
          </div>
          <textarea value={previewSql} readOnly />
        </div>

        {dmlProg && (
          <div className="modal-progress-box">
            <div className="modal-progress-head">
              <span className="modal-progress-title">
                {dmlProg.done ? "ダミーデータ投入完了" : `投入中: バッチ ${dmlProg.currentIndex + 1} / ${dmlProg.totalCount}`}
              </span>
              <span className="modal-progress-pct">{pct}%</span>
            </div>
            <div className="modal-progress-track">
              <div className="modal-progress-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="modal-progress-meta">
              <span>進捗: {dmlProg.currentIndex} / {dmlProg.totalCount} バッチ</span>
              <span>経過 {elapsedSec.toFixed(1)} 秒</span>
            </div>
          </div>
        )}

        <div className="modal-footer space-between">
          <span className="conv-status">
            {isReadOnly ? "保護ロック有効中のため直接投入不可（SQLタブ出力のみ可能）" : status}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="btn-secondary"
              disabled={busy || !previewSql}
              onClick={() => {
                onOpenSqlInNewTab(previewSql);
                onClose();
              }}
            >
              新規SQLタブで開く
            </button>
            <button
              className="btn-primary"
              disabled={busy || isReadOnly || !previewSql}
              onClick={handleInsertNow}
            >
              <Play size={12} /> {busy ? "投入中..." : `${rowCount}件を直接投入`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
