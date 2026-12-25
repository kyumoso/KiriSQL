/** 結果の表を矢印キーなどで移動するときの、選択範囲の計算 */

export interface GridSel {
  /** 選択を始めたセル */
  r1: number;
  c1: number;
  /** いまのセル（枠が付くセル） */
  r2: number;
  c2: number;
}

export interface GridKey {
  key: string;
  shift: boolean;
  /** ⌘ / Ctrl */
  mod: boolean;
  alt: boolean;
}

/**
 * 押されたキーに応じた次の選択範囲を返す。移動のキーでなければ null。
 * Shift を押している間は始点を残して範囲を広げ、⌘ / Ctrl では端まで飛ぶ。
 */
export function moveGridSelection(
  sel: GridSel | null,
  k: GridKey,
  rowCount: number,
  colCount: number,
  pageRows: number
): GridSel | null {
  if (k.alt || rowCount === 0 || colCount === 0) return null;
  const lastR = rowCount - 1;
  const lastC = colCount - 1;
  let r = sel?.r2 ?? 0;
  let c = sel?.c2 ?? 0;
  switch (k.key) {
    case "ArrowUp":
      r = k.mod ? 0 : r - 1;
      break;
    case "ArrowDown":
      r = k.mod ? lastR : r + 1;
      break;
    case "ArrowLeft":
      c = k.mod ? 0 : c - 1;
      break;
    case "ArrowRight":
      c = k.mod ? lastC : c + 1;
      break;
    case "PageUp":
      r -= Math.max(1, pageRows);
      break;
    case "PageDown":
      r += Math.max(1, pageRows);
      break;
    case "Home":
      c = 0;
      if (k.mod) r = 0;
      break;
    case "End":
      c = lastC;
      if (k.mod) r = lastR;
      break;
    default:
      return null;
  }
  // まだ何も選んでいないときは、先頭のセルを選ぶだけにする
  if (!sel) return { r1: 0, c1: 0, r2: 0, c2: 0 };
  r = Math.min(lastR, Math.max(0, r));
  c = Math.min(lastC, Math.max(0, c));
  return k.shift ? { ...sel, r2: r, c2: c } : { r1: r, c1: c, r2: r, c2: c };
}

/** [start, end) が見えるようになるスクロール位置。すでに見えていれば今のまま */
export function scrollToShow(scroll: number, viewSize: number, start: number, end: number): number {
  if (start < scroll) return start;
  if (end > scroll + viewSize) return Math.min(start, end - viewSize);
  return scroll;
}
