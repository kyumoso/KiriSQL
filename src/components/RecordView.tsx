import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Copy, Search, X } from "lucide-react";

/** 縦に並べて見せる行の上限（複数行を選んだとき） */
export const RECORD_VIEW_MAX_ROWS = 20;

interface RecordViewProps {
  columns: string[];
  columnTypes?: string[];
  /** 列名（小文字）→ 論理名 */
  columnLogicalMap: Record<string, string>;
  showLogical: boolean;
  /** 表示中（絞り込み・並べ替え後）の行数 */
  totalRows: number;
  /** 表示中の行の何番目から何番目を縦に並べるか（0 始まり、両端を含む） */
  rowFrom: number;
  rowTo: number;
  /** 表示中の行番号 → 値 */
  getRowValues: (visRow: number) => (string | null)[];
  /** 編集済みのセルか（色を変える） */
  isEdited?: (visRow: number, col: number) => boolean;
  /** 1 行だけ表示するときの前後移動 */
  onMove: (visRow: number) => void;
  onCopy: (text: string, label: string) => void;
  /** 表（グリッド）表示に戻す */
  onClose: () => void;
}

/**
 * 結果の行を「列名 ― 値」の縦並びで見せる（レコードビュー）。
 * 列の多いテーブルで 1 行を読むとき用。複数行を選んでいるときは、行を横に並べて比べられる。
 */
const RecordView: React.FC<RecordViewProps> = ({
  columns,
  columnTypes,
  columnLogicalMap,
  showLogical,
  totalRows,
  rowFrom,
  rowTo,
  getRowValues,
  isEdited,
  onMove,
  onCopy,
  onClose,
}) => {
  const [filter, setFilter] = useState("");
  const [hideNull, setHideNull] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // 開いたらすぐ ↑↓ で行を移動できるようにフォーカスする
  useEffect(() => {
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  const rowIdx = useMemo(() => {
    const out: number[] = [];
    if (totalRows === 0) return out;
    const from = Math.max(0, Math.min(rowFrom, totalRows - 1));
    const to = Math.max(from, Math.min(rowTo, totalRows - 1, from + RECORD_VIEW_MAX_ROWS - 1));
    for (let r = from; r <= to; r++) out.push(r);
    return out;
  }, [rowFrom, rowTo, totalRows]);

  const values = useMemo(() => rowIdx.map((r) => getRowValues(r)), [rowIdx, getRowValues]);
  const single = rowIdx.length === 1;
  const cur = rowIdx[0] ?? 0;
  const clippedRows = rowTo - rowFrom + 1 > rowIdx.length;

  const q = filter.trim().toLowerCase();
  const visibleCols = useMemo(() => {
    const out: number[] = [];
    columns.forEach((c, ci) => {
      if (q) {
        const lg = columnLogicalMap[c.toLowerCase()] ?? "";
        const hit =
          c.toLowerCase().includes(q) ||
          lg.toLowerCase().includes(q) ||
          values.some((row) => (row[ci] ?? "").toLowerCase().includes(q));
        if (!hit) return;
      }
      if (hideNull && values.every((row) => row[ci] === null || row[ci] === undefined)) return;
      out.push(ci);
    });
    return out;
  }, [columns, columnLogicalMap, q, hideNull, values]);

  // 行ごとに変化がある列（複数行の比較で目立たせる）
  const differs = (ci: number) => {
    if (single) return false;
    const first = values[0]?.[ci] ?? null;
    return values.some((row) => (row[ci] ?? null) !== first);
  };

  const copyAll = () => {
    const header = ["列名", ...(showLogical ? ["論理名"] : []), ...rowIdx.map((r) => `${r + 1}行目`)];
    const lines = [header.join("\t")];
    visibleCols.forEach((ci) => {
      const col = columns[ci];
      const lg = columnLogicalMap[col.toLowerCase()] ?? "";
      const vals = values.map((row) => (row[ci] === null || row[ci] === undefined ? "NULL" : row[ci]!));
      lines.push([col, ...(showLogical ? [lg] : []), ...vals].join("\t"));
    });
    onCopy(lines.join("\n"), `${visibleCols.length}列`);
  };

  if (totalRows === 0) {
    return <div className="record-view-empty">表示する行がありません</div>;
  }

  return (
    <div className="record-view">
      <div className="record-view-bar">
        {single ? (
          <div className="record-nav">
            <button className="icon-mini-btn" title="最初の行" disabled={cur <= 0} onClick={() => onMove(0)}>
              <ChevronsLeft size={14} />
            </button>
            <button className="icon-mini-btn" title="前の行 (↑)" disabled={cur <= 0} onClick={() => onMove(cur - 1)}>
              <ChevronLeft size={14} />
            </button>
            <span className="record-nav-pos">
              {(cur + 1).toLocaleString("ja-JP")} / {totalRows.toLocaleString("ja-JP")} 行
            </span>
            <button
              className="icon-mini-btn"
              title="次の行 (↓)"
              disabled={cur >= totalRows - 1}
              onClick={() => onMove(cur + 1)}
            >
              <ChevronRight size={14} />
            </button>
            <button
              className="icon-mini-btn"
              title="最後の行"
              disabled={cur >= totalRows - 1}
              onClick={() => onMove(totalRows - 1)}
            >
              <ChevronsRight size={14} />
            </button>
          </div>
        ) : (
          <span className="record-nav-pos">
            {(rowIdx[0] + 1).toLocaleString("ja-JP")}〜{(rowIdx[rowIdx.length - 1] + 1).toLocaleString("ja-JP")} 行目を比較
            {clippedRows && <span className="record-nav-note">（最大 {RECORD_VIEW_MAX_ROWS} 行まで）</span>}
          </span>
        )}
        <div className="record-filter">
          <Search size={12} />
          <input
            value={filter}
            placeholder="列名・論理名・値で絞り込み"
            onChange={(e) => setFilter(e.target.value)}
            spellCheck={false}
          />
          {filter && (
            <button className="icon-mini-btn" title="クリア" onClick={() => setFilter("")}>
              <X size={12} />
            </button>
          )}
        </div>
        <label className="record-check">
          <input type="checkbox" checked={hideNull} onChange={(e) => setHideNull(e.target.checked)} />
          NULLの列を隠す
        </label>
        <span className="record-col-count">
          {visibleCols.length} / {columns.length} 列
        </span>
        <button className="mini-pill" title="表示中の列名と値をタブ区切りでコピー" onClick={copyAll}>
          <Copy size={12} /> コピー
        </button>
        <button className="mini-pill" title="表の表示に戻す (⇧⌘R)" onClick={onClose}>
          表に戻す
        </button>
      </div>
      <div
        className="record-view-scroll"
        ref={scrollRef}
        tabIndex={0}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "r") {
            e.preventDefault();
            onClose();
            return;
          }
          if (!single) return;
          if (e.key === "ArrowDown" || e.key === "j") {
            e.preventDefault();
            if (cur < totalRows - 1) onMove(cur + 1);
          } else if (e.key === "ArrowUp" || e.key === "k") {
            e.preventDefault();
            if (cur > 0) onMove(cur - 1);
          }
        }}
      >
        <table className="kiri-grid record-grid">
          <thead>
            <tr>
              <th className="record-th-col">列名</th>
              {showLogical && <th className="record-th-col">論理名</th>}
              <th className="record-th-type">型</th>
              {rowIdx.map((r) => (
                <th key={r} className="record-th-val">
                  {single ? "値" : `${r + 1}行目`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleCols.map((ci) => {
              const col = columns[ci];
              const lg = columnLogicalMap[col.toLowerCase()] ?? "";
              const diff = differs(ci);
              return (
                <tr key={ci} className={diff ? "record-row-diff" : undefined}>
                  <td className="record-col-name" title={col}>
                    {col}
                  </td>
                  {showLogical && (
                    <td className="record-col-logical" title={lg}>
                      {lg}
                    </td>
                  )}
                  <td className="record-col-type">{(columnTypes?.[ci] ?? "").toLowerCase()}</td>
                  {values.map((row, i) => {
                    const v = row[ci];
                    const edited = isEdited?.(rowIdx[i], ci);
                    return (
                      <td
                        key={i}
                        className={`record-val ${v === null || v === undefined ? "cell-null" : ""} ${
                          edited ? "cell-edited" : ""
                        }`}
                        title="ダブルクリックで値をコピー"
                        onDoubleClick={() => onCopy(v ?? "", col)}
                      >
                        {v === null || v === undefined ? "NULL" : v}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export default RecordView;
