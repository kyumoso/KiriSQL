import React, { useEffect, useMemo, useState } from "react";
import { ArrowRight, X } from "lucide-react";
import type { QueryResult } from "../types";
import { compareResults, guessKeyColumns, type DiffKind } from "../resultCompare";

/** 一度に描画する差分行の上限（それ以上は件数だけ出す） */
const COMPARE_RENDER_LIMIT = 5_000;

export interface CompareSource {
  id: string;
  label: string;
  result: QueryResult;
}

interface Props {
  /** 比較相手にできる結果（いまの実行結果＋ピン） */
  sources: CompareSource[];
  /** 最初に「前」に選ぶピン / 「後」に選ぶ結果 */
  initialBeforeId: string;
  initialAfterId: string;
  columnLogicalMap: Record<string, string>;
  showLogical: boolean;
  primaryKeyColumns: string[];
  onClose: () => void;
}

const KIND_LABEL: Record<DiffKind, string> = { same: "一致", added: "追加", deleted: "削除", changed: "変更" };

/** ピン留めした結果と、いまの結果（または別のピン）を行単位で比較する */
const ResultCompareView: React.FC<Props> = ({
  sources,
  initialBeforeId,
  initialAfterId,
  columnLogicalMap,
  showLogical,
  primaryKeyColumns,
  onClose,
}) => {
  const [beforeId, setBeforeId] = useState(initialBeforeId);
  const [afterId, setAfterId] = useState(initialAfterId);
  useEffect(() => setBeforeId(initialBeforeId), [initialBeforeId]);
  useEffect(() => setAfterId(initialAfterId), [initialAfterId]);

  const before = sources.find((s) => s.id === beforeId) ?? sources[0];
  const after = sources.find((s) => s.id === afterId) ?? sources[sources.length - 1];

  const keyChoices = useMemo(() => {
    if (!before || !after) return [] as string[];
    const bl = new Set(before.result.columns.map((c) => c.toLowerCase()));
    return after.result.columns.filter((c) => bl.has(c.toLowerCase()));
  }, [before, after]);

  const [keyCols, setKeyCols] = useState<string[]>([]);
  useEffect(() => {
    if (after) setKeyCols(guessKeyColumns(keyChoices, primaryKeyColumns));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyChoices.join("\u0000")]);

  const [shown, setShown] = useState<Record<DiffKind, boolean>>({
    same: false,
    added: true,
    deleted: true,
    changed: true,
  });

  const cmp = useMemo(
    () => (before && after ? compareResults(before.result, after.result, keyCols) : null),
    [before, after, keyCols]
  );

  if (!before || !after || !cmp) {
    return <div className="record-view-empty">比較する結果がありません</div>;
  }

  const visible = cmp.rows.filter((r) => shown[r.kind]);
  const drawn = visible.slice(0, COMPARE_RENDER_LIMIT);
  const keyLow = new Set(keyCols.map((k) => k.toLowerCase()));

  return (
    <div className="record-view compare-view">
      <div className="record-view-bar">
        <label className="compare-pick">
          前
          <select value={before.id} onChange={(e) => setBeforeId(e.target.value)}>
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <ArrowRight size={13} />
        <label className="compare-pick">
          後
          <select value={after.id} onChange={(e) => setAfterId(e.target.value)}>
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label className="compare-pick" title="この列の値が同じ行どうしを比べます。「行の順番」は 1 行目どうし、2 行目どうしで比べます">
          照合キー
          <select
            value={keyCols.length > 1 ? "__multi" : keyCols[0] ?? ""}
            onChange={(e) => setKeyCols(e.target.value === "" ? [] : e.target.value === "__multi" ? keyCols : [e.target.value])}
          >
            <option value="">行の順番</option>
            {keyCols.length > 1 && <option value="__multi">{keyCols.join(" + ")}</option>}
            {keyChoices.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <div className="compare-chips">
          {(["changed", "added", "deleted", "same"] as DiffKind[]).map((k) => (
            <button
              key={k}
              className={`compare-chip chip-${k} ${shown[k] ? "on" : ""}`}
              onClick={() => setShown((p) => ({ ...p, [k]: !p[k] }))}
              title={shown[k] ? "クリックで隠す" : "クリックで表示"}
            >
              {KIND_LABEL[k]} {cmp.counts[k].toLocaleString("ja-JP")}
            </button>
          ))}
        </div>
        <button className="mini-pill compare-close" onClick={onClose} title="比較を閉じる">
          <X size={12} /> 閉じる
        </button>
      </div>
      {(cmp.onlyBefore.length > 0 || cmp.onlyAfter.length > 0 || cmp.duplicateKeys > 0 || visible.length > drawn.length) && (
        <div className="compare-notes">
          {cmp.onlyAfter.length > 0 && <span>後にだけある列: {cmp.onlyAfter.join(", ")}</span>}
          {cmp.onlyBefore.length > 0 && <span>前にだけある列: {cmp.onlyBefore.join(", ")}</span>}
          {cmp.duplicateKeys > 0 && (
            <span>照合キーが重複している行が {cmp.duplicateKeys} 件あります（出てきた順に対応付けています）</span>
          )}
          {visible.length > drawn.length && (
            <span>
              先頭 {COMPARE_RENDER_LIMIT.toLocaleString("ja-JP")} 行だけ表示しています（全 {visible.length.toLocaleString("ja-JP")} 行）
            </span>
          )}
        </div>
      )}
      <div className="record-view-scroll">
        <table className="kiri-grid record-grid compare-grid">
          <thead>
            <tr>
              <th>状態</th>
              {cmp.columns.map((c) => {
                const lg = columnLogicalMap[c.toLowerCase()];
                return (
                  <th key={c} className={keyLow.has(c.toLowerCase()) ? "compare-key-col" : undefined}>
                    {showLogical && lg && <div className="th-logic">{lg}</div>}
                    <div className="th-phys">{c}</div>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {drawn.length === 0 ? (
              <tr>
                <td colSpan={cmp.columns.length + 1} className="compare-empty">
                  {cmp.rows.length === cmp.counts.same ? "違いはありません。" : "表示する行がありません（上のボタンで種類を選べます）。"}
                </td>
              </tr>
            ) : (
              drawn.map((r, i) => {
                const changed = new Set(r.changedCols);
                return (
                  <tr key={i} className={`diff-row-${r.kind}`}>
                    <td className="compare-kind">{KIND_LABEL[r.kind]}</td>
                    {cmp.columns.map((_, ci) => {
                      const src = r.after ?? r.before!;
                      const v = src[ci];
                      if (r.kind === "changed" && changed.has(ci)) {
                        const b = r.before![ci];
                        return (
                          <td key={ci} className="diff-cell-changed">
                            <span className="compare-old">{b ?? "NULL"}</span>
                            <span className="compare-arrow">→</span>
                            {v ?? "NULL"}
                          </td>
                        );
                      }
                      return (
                        <td key={ci} className={v === null || v === undefined ? "cell-null" : undefined}>
                          {v ?? "NULL"}
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export default ResultCompareView;
