import React, { useEffect, useMemo, useState } from "react";
import { Play, X } from "lucide-react";
import { api } from "../api";
import type { QueryResult } from "../types";

/** 比較で取得する行数の上限。超えたら打ち切られたことを表示する */
const COMPARE_MAX_ROWS = 50_000;

interface SqlCompareModalProps {
  profileId: string;
  profileName: string;
  sqlText: string;
  onClose: () => void;
}

interface DiffRow {
  kind: "same" | "added" | "deleted" | "changed";
  before: (string | null)[] | null;
  after: (string | null)[] | null;
  changedCols: Set<number>;
}

export const SqlCompareModal: React.FC<SqlCompareModalProps> = ({
  profileId,
  profileName,
  sqlText,
  onClose,
}) => {
  const [beforeRes, setBeforeRes] = useState<QueryResult | null>(null);
  const [afterRes, setAfterRes] = useState<QueryResult | null>(null);
  const [onlyDiff, setOnlyDiff] = useState<boolean>(true);
  const [busy, setBusy] = useState<boolean>(false);
  const [status, setStatus] = useState<string>(
    "手順: 1) 「処理前を実行」→ 2) 更新処理を実施 → 3) 「処理後を実行」で差分をハイライト表示します。"
  );

  useEffect(() => {
    return () => {
      api.closeTabConnection(profileId, "compare-before").catch(() => {});
      api.closeTabConnection(profileId, "compare-after").catch(() => {});
    };
  }, [profileId]);

  const runSnapshot = async (which: "before" | "after") => {
    if (!sqlText.trim()) {
      setStatus("比較対象のSQLが空です。");
      return;
    }
    setBusy(true);
    try {
      const res = await api.executeSqlBatch({
        profileId,
        tabId: `compare-${which}`,
        fullText: sqlText,
        selectedStart: null,
        selectedEnd: null,
        mode: "all",
        stopOnError: true,
        // ツールバーの取得上限（既定 10,000 件）に左右されないよう、比較用の上限を個別に渡す
        maxRows: COMPARE_MAX_ROWS,
      });
      const firstSelect = res.items.find((i) => !i.result.isError && i.result.columns.length > 0);
      if (!firstSelect) {
        setStatus("SELECT 結果セットが見つかりませんでした。");
        return;
      }
      const cut = firstSelect.result.truncated || (which === "after" && beforeRes?.truncated)
        ? ` ※ ${COMPARE_MAX_ROWS.toLocaleString("ja-JP")} 行で打ち切ったため、それ以降の行は比較していません。`
        : "";
      if (which === "before") {
        setBeforeRes(firstSelect.result);
        setAfterRes(null);
        setStatus(`処理前スナップショット取得完了 (${firstSelect.result.rows.length} 行)。更新後に「処理後を実行」を押してください。${cut}`);
      } else {
        setAfterRes(firstSelect.result);
        setStatus(`処理後スナップショット取得完了 (${firstSelect.result.rows.length} 行)。差分をハイライト表示しています。${cut}`);
      }
    } catch (e) {
      setStatus(`実行エラー: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const diffRows = useMemo<DiffRow[]>(() => {
    if (!beforeRes || !afterRes) return [];
    const maxLen = Math.max(beforeRes.rows.length, afterRes.rows.length);
    const out: DiffRow[] = [];
    for (let i = 0; i < maxLen; i++) {
      const b = beforeRes.rows[i] ?? null;
      const a = afterRes.rows[i] ?? null;
      if (b && !a) {
        out.push({ kind: "deleted", before: b, after: null, changedCols: new Set() });
      } else if (!b && a) {
        out.push({ kind: "added", before: null, after: a, changedCols: new Set() });
      } else if (b && a) {
        const changedCols = new Set<number>();
        const cols = Math.max(b.length, a.length);
        for (let c = 0; c < cols; c++) {
          if ((b[c] ?? null) !== (a[c] ?? null)) changedCols.add(c);
        }
        out.push({
          kind: changedCols.size > 0 ? "changed" : "same",
          before: b,
          after: a,
          changedCols,
        });
      }
    }
    return onlyDiff ? out.filter((r) => r.kind !== "same") : out;
  }, [beforeRes, afterRes, onlyDiff]);

  const columns = afterRes?.columns ?? beforeRes?.columns ?? [];

  return (
    <div className="modal-backdrop">
      <div className="modal-card converter-modal">
        <div className="modal-header">
          <h3>SQL の比較実行 (処理前 / 処理後 差分ハイライト) — {profileName}</h3>
          <button className="icon-mini-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="conv-toolbar">
          <button
            className="run-btn"
            disabled={busy}
            onClick={() => runSnapshot("before")}
          >
            <Play size={12} /> 1. 処理前を実行
          </button>
          <button
            className="btn-primary"
            disabled={busy || !beforeRes}
            onClick={() => runSnapshot("after")}
          >
            <Play size={12} /> 2. 処理後を実行して比較
          </button>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <input
              type="checkbox"
              checked={onlyDiff}
              onChange={(e) => setOnlyDiff(e.target.checked)}
            />
            差分のある行のみ表示
          </label>
        </div>

        <div className="grid-scroll" style={{ flex: 1 }}>
          {beforeRes && afterRes ? (
            <table className="kiri-grid">
              <thead>
                <tr>
                  <th>状態</th>
                  {columns.map((c, ci) => (
                    <th key={ci}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {diffRows.length === 0 ? (
                  <tr>
                    <td colSpan={columns.length + 1} style={{ textAlign: "center", padding: 20 }}>
                      差分はありませんでした。
                    </td>
                  </tr>
                ) : (
                  diffRows.map((dr, idx) => (
                    <tr key={idx} className={`diff-row-${dr.kind}`}>
                      <td>
                        <strong>
                          {dr.kind === "added"
                            ? "追加"
                            : dr.kind === "deleted"
                            ? "削除"
                            : dr.kind === "changed"
                            ? "変更"
                            : "一致"}
                        </strong>
                      </td>
                      {columns.map((_, ci) => {
                        const isChg = dr.changedCols.has(ci);
                        const bVal = dr.before?.[ci] ?? "NULL";
                        const aVal = dr.after?.[ci] ?? "NULL";
                        return (
                          <td key={ci} className={isChg ? "diff-cell-changed" : ""}>
                            {dr.kind === "changed" && isChg
                              ? `${bVal} → ${aVal}`
                              : dr.kind === "deleted"
                              ? bVal
                              : aVal}
                          </td>
                        );
                      })}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          ) : (
            <div className="inspector-empty" style={{ paddingTop: 60 }}>
              {status}
            </div>
          )}
        </div>

        <div className="modal-footer space-between">
          <span className="conv-status">{status}</span>
          <button className="btn-secondary" onClick={onClose}>
            閉じる
          </button>
        </div>
      </div>
    </div>
  );
};
