/**
 * 結果グリッドの列並べ替え。
 *
 * 比較のたびに localeCompare(…, "ja") を呼ぶと、そのつど照合器が作られて
 * 1 万行で 0.5 秒、10 万行で 6 秒ほど固まっていた。
 * 照合器を 1 つだけ作って使い回し、各セルの「数値として比べるか」は前もって 1 回だけ判定する。
 * 並び順は従来の比較関数とまったく同じ。
 */

const collator = new Intl.Collator("ja", { numeric: true });

/** 先頭が 0 の "007" などはコードとみなし、数値ではなく文字列として比べる */
function numericValue(v: string): number | null {
  if (v.trim() === "") return null;
  if (v.length > 1 && v.startsWith("0") && !v.startsWith("0.")) return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

/**
 * indices を valueOf(index) の値で並べ替えた新しい配列を返す。
 * NULL は昇順で末尾・降順で先頭、同じ値はもとの順を保つ。
 * 2 つの値がどちらも数値なら数値で、そうでなければ日本語の自然順（数字は数として）で比べる。
 */
export function sortRowIndices(
  indices: readonly number[],
  valueOf: (index: number) => string | null,
  asc: boolean
): number[] {
  const n = indices.length;
  const vals: (string | null)[] = new Array(n);
  const nums = new Float64Array(n);
  const isNum = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = valueOf(indices[i]);
    vals[i] = v;
    if (v !== null) {
      const x = numericValue(v);
      if (x !== null) {
        nums[i] = x;
        isNum[i] = 1;
      }
    }
  }
  const dir = asc ? 1 : -1;
  const order = Array.from({ length: n }, (_, i) => i);
  order.sort((a, b) => {
    const va = vals[a];
    const vb = vals[b];
    if (va === vb) return indices[a] - indices[b];
    if (va === null) return dir;
    if (vb === null) return -dir;
    if (isNum[a] && isNum[b]) return (nums[a] - nums[b]) * dir || indices[a] - indices[b];
    return collator.compare(va, vb) * dir || indices[a] - indices[b];
  });
  return order.map((i) => indices[i]);
}
