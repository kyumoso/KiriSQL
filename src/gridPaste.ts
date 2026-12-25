/** Excel などでコピーしたセルを、結果の表へ貼り付けるための計算 */

/** 1 回に貼り付けられるセル数。これより多いときは取り込み機能を案内する */
export const MAX_PASTE_CELLS = 100_000;

/**
 * クリップボードの文字（タブ区切り）をセルに分ける。
 * Excel は、改行やタブを含むセルだけを "..." で囲む。それ以外の " は値の一部なのでそのまま残す。
 */
export function parseClipboardCells(text: string): string[][] {
  const src = text.replace(/\r\n?/g, "\n");
  if (src === "") return [];
  const rows: string[][] = [[]];
  let i = 0;
  for (;;) {
    let value: string | null = null;
    if (src[i] === '"') {
      // 閉じる " のすぐ後ろが区切りで、中に改行かタブがあるときだけ、囲みの " とみなす
      let j = i + 1;
      while (j < src.length && !(src[j] === '"' && src[j + 1] !== '"')) j += src[j] === '"' ? 2 : 1;
      const after = src[j + 1];
      const inner = src.slice(i + 1, j);
      if (j < src.length && (after === undefined || after === "\t" || after === "\n") && /[\n\t]/.test(inner)) {
        value = inner.replace(/""/g, '"');
        i = j + 1;
      }
    }
    if (value === null) {
      let j = i;
      while (j < src.length && src[j] !== "\t" && src[j] !== "\n") j++;
      value = src.slice(i, j);
      i = j;
    }
    rows[rows.length - 1].push(value);
    if (i >= src.length) break;
    if (src[i] === "\n") {
      // 末尾の改行は行の終わりで、空の行ではない
      if (i === src.length - 1) break;
      rows.push([]);
    }
    i++;
  }
  return rows;
}

export interface PasteTarget {
  /** 選択範囲（表示順の行番号・列番号） */
  rMin: number;
  rMax: number;
  cMin: number;
  cMax: number;
  rowCount: number;
  columns: string[];
  logicalNames: string[];
  /** 数値の列か（桁区切りのカンマを外す） */
  numeric: boolean[];
}

export interface PastePlan {
  /** 既存の行への書き込み。row は表示順の行番号 */
  cells: { row: number; col: number; value: string | null }[];
  /** 表の下に足す行（全列分。貼り付けの範囲外の列は null） */
  newRows: (string | null)[][];
  /** 見出しとみなして読み飛ばした行数 */
  skippedHeaders: number;
  /** 右端からはみ出して入らなかった列数 */
  droppedCols: number;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** 貼り付ける場所を決める。1 セルだけなら選択範囲すべてに同じ値を入れる */
export function planPaste(source: string[][], t: PasteTarget): PastePlan {
  const colCount = t.columns.length;
  let rows = source;
  // KiriSQL や他のツールから見出し付きでコピーした場合、列名・論理名の行は値として入れない
  let skippedHeaders = 0;
  const matches = (row: string[], names: string[]) =>
    row.length > 0 &&
    row.some((v) => v.trim() !== "") &&
    row.every((v, i) => t.cMin + i < colCount && same(v, names[t.cMin + i] ?? ""));
  if (rows.length > 1 && matches(rows[0], t.columns)) {
    rows = rows.slice(1);
    skippedHeaders = 1;
    if (rows.length > 1 && matches(rows[0], t.logicalNames)) {
      rows = rows.slice(1);
      skippedHeaders = 2;
    }
  }

  const toValue = (v: string, col: number): string | null => {
    // 空のセルは、セル編集で空にしたときと同じく NULL にする
    if (v === "" || v === "(NULL)") return null;
    if (t.numeric[col] && /^\s*[-+]?\d{1,3}(,\d{3})+(\.\d+)?\s*$/.test(v)) return v.replace(/[,\s]/g, "");
    return v;
  };

  const plan: PastePlan = { cells: [], newRows: [], skippedHeaders, droppedCols: 0 };
  if (rows.length === 1 && rows[0].length === 1 && t.rowCount > 0) {
    for (let r = t.rMin; r <= Math.min(t.rMax, t.rowCount - 1); r++) {
      for (let c = t.cMin; c <= t.cMax; c++) plan.cells.push({ row: r, col: c, value: toValue(rows[0][0], c) });
    }
    return plan;
  }
  rows.forEach((row, i) => {
    plan.droppedCols = Math.max(plan.droppedCols, t.cMin + row.length - colCount);
    const values = row.slice(0, colCount - t.cMin).map((v, j) => toValue(v, t.cMin + j));
    const r = t.rMin + i;
    if (r < t.rowCount) {
      values.forEach((value, j) => plan.cells.push({ row: r, col: t.cMin + j, value }));
    } else {
      const full: (string | null)[] = t.columns.map(() => null);
      values.forEach((value, j) => (full[t.cMin + j] = value));
      plan.newRows.push(full);
    }
  });
  return plan;
}
