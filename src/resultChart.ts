import { columnKind } from "./columnTypes";
import type { QueryResult } from "./types";

/** 1 つのグラフに出す系列（数値列）の上限。これを超える列は選べない */
export const MAX_CHART_SERIES = 8;
/** X 軸の項目数の上限（多すぎると読めないので、超えた分は描かずに注記する） */
export const MAX_CHART_POINTS = 2_000;

export type ChartKind = "bar" | "line";

export interface ChartSeries {
  column: string;
  values: (number | null)[];
}

export interface ChartData {
  categories: string[];
  series: ChartSeries[];
  /** 同じ X の行をまとめた（合計した）か */
  aggregated: boolean;
  /** 上限で切った X 項目の数 */
  clipped: number;
  /** 数値にならず無視した値の数 */
  skipped: number;
}

export function parseNumber(v: string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const t = v.trim().replace(/,/g, "");
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** グラフの値に使える列（数値型、または型不明で値がすべて数値） */
export function numericColumns(result: QueryResult): number[] {
  const out: number[] = [];
  result.columns.forEach((_, ci) => {
    const kind = columnKind(result.columnTypes?.[ci]);
    if (kind === "numeric") {
      out.push(ci);
      return;
    }
    if (kind === "other") return;
    let saw = false;
    for (const r of result.rows) {
      const v = r[ci];
      if (v === null || v === undefined || v.trim() === "") continue;
      if (parseNumber(v) === null) return;
      saw = true;
    }
    if (saw) out.push(ci);
  });
  return out;
}

/**
 * 初期設定を推測する: X は最初の数値でない列（無ければ先頭列）、
 * Y は X 以外の数値列のうち、ID らしい列を除いた先頭の 1 列（桁の違う列を同じ軸に並べないよう、2 列目以降は自分で足す）。
 * X が日付・時刻らしければ折れ線、それ以外は棒。
 */
export function guessChart(result: QueryResult): { x: number; ys: number[]; kind: ChartKind } {
  const nums = numericColumns(result);
  const numSet = new Set(nums);
  let x = result.columns.findIndex((_, ci) => !numSet.has(ci));
  if (x < 0) x = 0;
  const isIdLike = (c: string) => /^id$|_id$|^no$|_no$|_cd$|^code$/i.test(c);
  let ys = nums.filter((ci) => ci !== x && !isIdLike(result.columns[ci]));
  if (ys.length === 0) ys = nums.filter((ci) => ci !== x);
  ys = ys.slice(0, 1);
  const xType = (result.columnTypes?.[x] ?? "").toUpperCase();
  const sample = result.rows.find((r) => r[x] != null)?.[x] ?? "";
  const timeLike = /DATE|TIME|YEAR/.test(xType) || /^\d{4}[-/]\d{1,2}([-/]\d{1,2})?/.test(sample);
  return { x, ys, kind: timeLike ? "line" : "bar" };
}

/** 結果をグラフ用にまとめる。同じ X の行は合計する（SQL で集計していない結果でも見られるように） */
export function buildChartData(result: QueryResult, x: number, ys: number[]): ChartData {
  const index = new Map<string, number>();
  const categories: string[] = [];
  const sums: (number | null)[][] = ys.map(() => []);
  let aggregated = false;
  let clipped = 0;
  let skipped = 0;
  for (const row of result.rows) {
    const key = row[x] ?? "NULL";
    let i = index.get(key);
    if (i === undefined) {
      if (categories.length >= MAX_CHART_POINTS) {
        clipped++;
        continue;
      }
      i = categories.length;
      index.set(key, i);
      categories.push(key);
      sums.forEach((s) => s.push(null));
    } else {
      aggregated = true;
    }
    ys.forEach((ci, si) => {
      const raw = row[ci];
      const n = parseNumber(raw);
      if (n === null) {
        if (raw !== null && raw !== undefined && raw.trim() !== "") skipped++;
        return;
      }
      sums[si][i!] = (sums[si][i!] ?? 0) + n;
    });
  }
  return {
    categories,
    series: ys.map((ci, si) => ({ column: result.columns[ci], values: sums[si] })),
    aggregated,
    clipped,
    skipped,
  };
}

/** 軸の目盛り（0 を含む、きりのいい間隔） */
export function niceTicks(min: number, max: number, count = 5): number[] {
  let lo = Math.min(0, min);
  let hi = Math.max(0, max);
  if (lo === hi) hi = lo + 1;
  const raw = (hi - lo) / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const out: number[] = [];
  for (let v = lo; v <= hi + step / 2; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

export function formatNumber(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e12) return `${+(n / 1e12).toFixed(1)}兆`;
  if (abs >= 1e8) return `${+(n / 1e8).toFixed(1)}億`;
  if (abs >= 1e4) return `${+(n / 1e4).toFixed(1)}万`;
  return Number.isInteger(n) ? n.toLocaleString("ja-JP") : n.toLocaleString("ja-JP", { maximumFractionDigits: 3 });
}

/** 系列どうしの大きさが極端に違う（同じ軸だと小さい方が潰れる）か */
export function scalesDiffer(series: ChartSeries[]): boolean {
  const peaks = series
    .map((s) => s.values.reduce<number>((m, v) => (v === null ? m : Math.max(m, Math.abs(v))), 0))
    .filter((v) => v > 0);
  if (peaks.length < 2) return false;
  return Math.max(...peaks) / Math.min(...peaks) >= 20;
}
