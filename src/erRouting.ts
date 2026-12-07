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
const MAX_LANE_SPACING = 10;
/** 線の色の種類数（CSS の --er-w0 〜 --er-w6 / HTML 出力の --w0 〜 --w6） */
export const WIRE_COLOR_COUNT = 7;
export const WIRE_COLORS_LIGHT = ["#3b75c4", "#e07b20", "#8a5cc2", "#1f9e9a", "#9a6b3f", "#c49a00", "#5d6b7a"];
export const WIRE_COLORS_DARK = ["#7aa7e8", "#f0a35c", "#b394e6", "#4fd1c5", "#c99a6e", "#e3c04a", "#9aa8b8"];

/**
 * 列のすき間に並ぶレーンの最大数から、列の間隔（px）を決める。
 * 縦線が密集しないよう、レーンが多いほど列の間を広げる（上限あり）。
 */
export function orthoColumnGap(maxLanes: number): number {
  const need = ORTHO_EDGE_MARGIN * 2 + Math.max(0, maxLanes - 1) * MAX_LANE_SPACING;
  return Math.max(OUTER_GAP, Math.min(260, Math.ceil(need)));
}

/**
 * レイアウト前（カードの位置が分かる前）に、各すき間に並ぶレーン数の最大値を見積もる。
 * レーンは「親テーブル・参照先の列・向き」ごとに 1 本。
 */
export function estimateMaxLanes(
  rels: { childCol: number; parentCol: number; parentId: string; parentColumn: string }[],
  hub: number
): number {
  const lanes = new Map<number, Set<string>>();
  for (const r of rels) {
    const side =
      r.childCol === r.parentCol ? (r.parentCol <= hub ? -1 : 1) : r.childCol > r.parentCol ? 1 : -1;
    const g = side > 0 ? r.parentCol : r.parentCol - 1;
    let set = lanes.get(g);
    if (!set) {
      set = new Set();
      lanes.set(g, set);
    }
    set.add(`${r.parentId}|${r.parentColumn}|${side}`);
  }
  let max = 0;
  for (const set of lanes.values()) max = Math.max(max, set.size);
  return max;
}

/**
 * 各線の縦線を置く x 座標と、色の番号（同じすき間で隣り合うレーンが違う色になる）を返す。
 * @param wires 線ごとの入力
 * @param colL 列ごとのカードの左端（列番号 → x）
 * @param colR 列ごとのカードの右端（列番号 → x）
 */
export function orthoLanes(
  wires: OrthoWireInput[],
  colL: number[],
  colR: number[]
): { x: number; color: number }[] {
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

  const laneX = new Map<string, { x: number; color: number }>();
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
      laneX.set(`${g}#${k}`, {
        x: Math.round((mid + (i - (cnt - 1) / 2) * sp) * 2) / 2,
        color: i % WIRE_COLOR_COUNT,
      });
    });
  }

  return wires.map((w) => laneX.get(`${gapOf(w)}#${keyOf(w)}`) ?? { x: 0, color: 0 });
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
