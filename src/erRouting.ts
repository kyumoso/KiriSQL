/**
 * ER図の関係線を「直角（角張った）線」で引くためのレーン計算。
 *
 * 線は「子カードの FK 行 → 横 → 縦（列のすき間のレーン） → 横 → 親カードの参照先行」の
 * 3 本の直線でつなぐ。縦の部分は親カードのすぐ横の列のすき間に置き、
 * 同じ親の同じ行に向かう線は同じレーンにまとめる（束になって「どこにつながるか」が一目で分かる）。
 * 親の行が違う線は少しずつずらしたレーンに置いて、縦線どうしが重ならないようにする。
 *
 * アプリ内の ER 図（ErDiagramPane）と HTML 出力（schemaDocExport）の両方で同じ考え方を使う。
 * HTML 出力側は文字列の JS なので、変更するときは両方そろえること。
 */

export interface OrthoWireInput {
  /** 親カードの列番号 */
  parentCol: number;
  /** 親カード側の線の出る向き（+1 = 右側, -1 = 左側） */
  parentSide: number;
  /** 親カード側の行の y 座標 */
  parentY: number;
  /** 親カードの ID（同じ親・同じ行の線をまとめるのに使う） */
  parentId: string;
}

/** カードの辺からレーン領域までの最小の距離（端の記号が描けるだけ空ける） */
export const ORTHO_EDGE_MARGIN = 22;
/** 一番外側の列の外にレーンを置くときの仮の列すき間 */
const OUTER_GAP = 76;
/** レーンどうしの最大間隔 */
const MAX_LANE_SPACING = 8;

/**
 * 各線の縦線を置く x 座標を返す。
 * @param wires 線ごとの入力
 * @param colL 列ごとのカードの左端（列番号 → x）
 * @param colR 列ごとのカードの右端（列番号 → x）
 */
export function orthoLaneXs(wires: OrthoWireInput[], colL: number[], colR: number[]): number[] {
  const n = colL.length;
  // すき間 g は列 g と列 g+1 の間（-1 は左端の外、n-1 は右端の外）
  const gapOf = (w: OrthoWireInput) => (w.parentSide > 0 ? w.parentCol : w.parentCol - 1);
  const lanesByGap = new Map<number, Map<string, { y: number; side: number }>>();
  const keyOf = (w: OrthoWireInput) => `${w.parentId}|${w.parentSide}|${w.parentY}`;
  for (const w of wires) {
    const g = gapOf(w);
    let lanes = lanesByGap.get(g);
    if (!lanes) {
      lanes = new Map();
      lanesByGap.set(g, lanes);
    }
    lanes.set(keyOf(w), { y: w.parentY, side: w.parentSide });
  }

  const laneX = new Map<string, number>();
  for (const [g, lanes] of lanesByGap) {
    const left = g >= 0 ? colR[g] : colL[0] - OUTER_GAP;
    const right = g + 1 < n ? colL[g + 1] : colR[n - 1] + OUTER_GAP;
    let a = left + ORTHO_EDGE_MARGIN;
    let b = right - ORTHO_EDGE_MARGIN;
    if (b < a) a = b = (left + right) / 2;
    // 左の列の親に向かう線を左寄り、右の列の親に向かう線を右寄りにし、それぞれ上から順に並べる
    const keys = [...lanes.entries()]
      .sort(([, p], [, q]) => q.side - p.side || p.y - q.y)
      .map(([k]) => k);
    const cnt = keys.length;
    const sp = cnt > 1 ? Math.min(MAX_LANE_SPACING, (b - a) / (cnt - 1)) : 0;
    const mid = (a + b) / 2;
    keys.forEach((k, i) => {
      laneX.set(`${g}#${k}`, Math.round((mid + (i - (cnt - 1) / 2) * sp) * 2) / 2);
    });
  }

  return wires.map((w) => laneX.get(`${gapOf(w)}#${keyOf(w)}`) ?? 0);
}

/** 列ごとのカードの左端・右端を求める */
export function columnEdges(
  boxes: Iterable<{ l: number; r: number; c: number }>
): { colL: number[]; colR: number[] } {
  const colL: number[] = [];
  const colR: number[] = [];
  for (const b of boxes) {
    colL[b.c] = colL[b.c] === undefined ? b.l : Math.min(colL[b.c], b.l);
    colR[b.c] = colR[b.c] === undefined ? b.r : Math.max(colR[b.c], b.r);
  }
  // 空の列があっても計算できるように前後から埋める
  for (let i = 0; i < colL.length; i++) {
    if (colL[i] === undefined) {
      const prev = i > 0 ? colR[i - 1] : 0;
      colL[i] = prev;
      colR[i] = prev;
    }
  }
  return { colL, colR };
}
