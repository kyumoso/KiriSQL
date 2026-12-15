import React, { useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, Download, LineChart, X } from "lucide-react";
import type { QueryResult } from "../types";
import {
  buildChartData,
  formatNumber,
  guessChart,
  MAX_CHART_POINTS,
  MAX_CHART_SERIES,
  niceTicks,
  numericColumns,
  scalesDiffer,
  type ChartKind,
} from "../resultChart";

interface Props {
  result: QueryResult;
  columnLogicalMap: Record<string, string>;
  /** SVG 保存（保存先の選択と書き込みは呼び出し側で） */
  onSaveSvg: (svg: string) => void;
  onClose: () => void;
}

const PAD = { top: 16, right: 20, bottom: 44, left: 64 };
const SERIES_VARS = Array.from({ length: MAX_CHART_SERIES }, (_, i) => `var(--viz-${i + 1})`);

/** 結果を棒グラフ・折れ線で見る（集計結果をざっと確認する用） */
const ResultChartView: React.FC<Props> = ({ result, columnLogicalMap, onSaveSvg, onClose }) => {
  const guess = useMemo(() => guessChart(result), [result]);
  const nums = useMemo(() => numericColumns(result), [result]);
  const [kind, setKind] = useState<ChartKind>(guess.kind);
  const [x, setX] = useState<number>(guess.x);
  const [ys, setYs] = useState<number[]>(guess.ys);
  // 結果が変わったら推測し直す（列が同じなら選択を残す）
  const sig = result.columns.join("\u0000");
  const lastSig = useRef(sig);
  useEffect(() => {
    if (lastSig.current === sig) return;
    lastSig.current = sig;
    setKind(guess.kind);
    setX(guess.x);
    setYs(guess.ys);
  }, [sig, guess]);

  const data = useMemo(() => buildChartData(result, x, ys), [result, x, ys]);

  // 描画領域の大きさに合わせる
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 800, h: 320 });
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ w: Math.max(320, el.clientWidth), h: Math.max(180, el.clientHeight) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const [hover, setHover] = useState<{ i: number; px: number; py: number } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const label = (ci: number) => {
    const c = result.columns[ci];
    const lg = columnLogicalMap[c.toLowerCase()];
    return lg ? `${lg} (${c})` : c;
  };

  const toggleY = (ci: number) =>
    setYs((prev) =>
      prev.includes(ci)
        ? prev.filter((v) => v !== ci)
        : prev.length >= MAX_CHART_SERIES
        ? prev
        : // 列の並び順を保つ（色は列の並びで決まり、選び直しても変わらない）
          [...prev, ci].sort((a, b) => nums.indexOf(a) - nums.indexOf(b))
    );
  // 色は「数値列の中で何番目か」で固定する（他の列を外しても色が変わらない）
  const colorOf = (ci: number) => SERIES_VARS[nums.indexOf(ci) % MAX_CHART_SERIES];

  const W = size.w;
  const H = size.h;
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const n = data.categories.length;

  let lo = Infinity;
  let hi = -Infinity;
  for (const s of data.series)
    for (const v of s.values)
      if (v !== null) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
  const hasData = n > 0 && data.series.length > 0 && lo !== Infinity;
  const ticks = hasData ? niceTicks(lo, hi) : [0, 1];
  const yMin = ticks[0];
  const yMax = ticks[ticks.length - 1];
  const yOf = (v: number) => PAD.top + plotH - ((v - yMin) / (yMax - yMin || 1)) * plotH;
  const band = n > 0 ? plotW / n : plotW;
  const xCenter = (i: number) => PAD.left + band * i + band / 2;

  // X 軸のラベルは重ならないよう間引く
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 72))));
  const short = (s: string) => (s.length > 12 ? s.slice(0, 11) + "…" : s);

  const sCount = data.series.length;
  const groupW = Math.min(band * 0.78, 24 * sCount + 2 * (sCount - 1));
  const barW = sCount > 0 ? Math.max(1, (groupW - 2 * (sCount - 1)) / sCount) : 0;
  const r = Math.min(4, barW / 2);
  const y0 = yOf(Math.max(yMin, Math.min(0, yMax)));

  const barPath = (bx: number, top: number, w: number) => {
    // 値の端（0 から遠い側）だけ角を丸める
    const up = top <= y0;
    const yEnd = top;
    const h = Math.abs(y0 - yEnd);
    const rr = Math.min(r, h);
    if (up) {
      return `M${bx},${y0} V${yEnd + rr} Q${bx},${yEnd} ${bx + rr},${yEnd} H${bx + w - rr} Q${bx + w},${yEnd} ${bx + w},${
        yEnd + rr
      } V${y0} Z`;
    }
    return `M${bx},${y0} V${yEnd - rr} Q${bx},${yEnd} ${bx + rr},${yEnd} H${bx + w - rr} Q${bx + w},${yEnd} ${bx + w},${
      yEnd - rr
    } V${y0} Z`;
  };

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!hasData) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const i = Math.floor((px - PAD.left) / band);
    if (i < 0 || i >= n || py < PAD.top || py > PAD.top + plotH) {
      setHover(null);
      return;
    }
    setHover({ i, px, py });
  };

  const saveSvg = () => {
    const el = svgRef.current;
    if (!el) return;
    // CSS 変数を実際の色に置き換えて、単体で開ける SVG にする
    const cs = getComputedStyle(el);
    let src = new XMLSerializer().serializeToString(el);
    src = src.replace(/var\((--[a-z0-9-]+)\)/g, (_, v) => cs.getPropertyValue(v).trim() || "#888");
    if (!src.includes("xmlns=")) src = src.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
    onSaveSvg(`<?xml version="1.0" encoding="UTF-8"?>\n${src}`);
  };

  const notes: string[] = [];
  if (data.aggregated) notes.push(`同じ「${result.columns[x]}」の行は合計しています`);
  if (data.clipped > 0) notes.push(`項目が多いため先頭 ${MAX_CHART_POINTS.toLocaleString("ja-JP")} 件だけ表示しています`);
  if (scalesDiffer(data.series)) notes.push("値の大きさが大きく違う列があります。小さい方が潰れて見えるので、列を分けて見るのがおすすめです");
  if (data.skipped > 0) notes.push(`数値でない値 ${data.skipped} 件は除いています`);

  return (
    <div className="record-view chart-view">
      <div className="record-view-bar">
        <div className="chart-kind">
          <button className={`mini-pill ${kind === "bar" ? "active" : ""}`} onClick={() => setKind("bar")} title="棒グラフ">
            <BarChart3 size={12} /> 棒
          </button>
          <button className={`mini-pill ${kind === "line" ? "active" : ""}`} onClick={() => setKind("line")} title="折れ線">
            <LineChart size={12} /> 折れ線
          </button>
        </div>
        <label className="compare-pick">
          X軸
          <select value={x} onChange={(e) => setX(Number(e.target.value))}>
            {result.columns.map((c, ci) => (
              <option key={ci} value={ci}>
                {label(ci)}
              </option>
            ))}
          </select>
        </label>
        <div className="chart-series-pick" role="group" aria-label="値（Y軸）にする列">
          <span>値</span>
          {nums.length === 0 && <span className="chart-none">数値の列がありません</span>}
          {nums
            .filter((ci) => ci !== x)
            .map((ci) => {
              const on = ys.includes(ci);
              return (
                <button
                  key={ci}
                  className={`chart-series-chip ${on ? "on" : ""}`}
                  onClick={() => toggleY(ci)}
                  disabled={!on && ys.length >= MAX_CHART_SERIES}
                  title={on ? "クリックで外す" : "クリックでグラフに加える"}
                >
                  <span className="chart-swatch" style={{ background: on ? colorOf(ci) : "transparent", borderColor: colorOf(ci) }} />
                  {label(ci)}
                </button>
              );
            })}
        </div>
        <button className="mini-pill" title="グラフを SVG ファイルに保存" onClick={saveSvg} disabled={!hasData}>
          <Download size={12} /> SVG保存
        </button>
        <button className="mini-pill" title="表の表示に戻す" onClick={onClose}>
          <X size={12} /> 表に戻す
        </button>
      </div>
      {notes.length > 0 && <div className="compare-notes">{notes.map((t) => <span key={t}>{t}</span>)}</div>}
      <div className="chart-host" ref={hostRef}>
        {!hasData ? (
          <div className="record-view-empty">
            {ys.length === 0 ? "値（Y軸）にする数値の列を選んでください。" : "グラフにできる値がありません。"}
          </div>
        ) : (
          <svg
            ref={svgRef}
            className="chart-svg"
            fontFamily='-apple-system, "Hiragino Sans", "Yu Gothic UI", "Segoe UI", sans-serif'
            width={W}
            height={H}
            viewBox={`0 0 ${W} ${H}`}
            onMouseMove={onMove}
            onMouseLeave={() => setHover(null)}
            role="img"
            aria-label={`${data.series.map((s) => s.column).join("・")} の${kind === "bar" ? "棒グラフ" : "折れ線グラフ"}`}
          >
            <rect x={0} y={0} width={W} height={H} fill="var(--viz-surface)" />
            {/* 目盛り線と Y 軸の数値 */}
            {ticks.map((t) => (
              <g key={t}>
                <line x1={PAD.left} x2={W - PAD.right} y1={yOf(t)} y2={yOf(t)} stroke={t === 0 ? "var(--viz-axis)" : "var(--viz-grid)"} strokeWidth={1} />
                <text x={PAD.left - 8} y={yOf(t)} dy="0.32em" textAnchor="end" className="chart-tick" fill="var(--text-secondary)" fontSize={11}>
                  {formatNumber(t)}
                </text>
              </g>
            ))}
            {/* X 軸のラベル */}
            {data.categories.map((c, i) =>
              i % labelEvery === 0 ? (
                <text key={i} x={xCenter(i)} y={PAD.top + plotH + 16} textAnchor="middle" className="chart-tick" fill="var(--text-secondary)" fontSize={11}>
                  {short(c)}
                </text>
              ) : null
            )}
            <text x={PAD.left + plotW / 2} y={H - 6} textAnchor="middle" className="chart-axis-title" fill="var(--text-secondary)" fontSize={11}>
              {label(x)}
            </text>
            {/* ホバー中の項目の帯 */}
            {hover && (
              <rect x={PAD.left + band * hover.i} y={PAD.top} width={band} height={plotH} fill="var(--viz-hover)" />
            )}
            {kind === "bar"
              ? data.series.map((s, si) => (
                  <g key={s.column} fill={colorOf(ys[si])}>
                    {s.values.map((v, i) => {
                      if (v === null) return null;
                      const bx = xCenter(i) - groupW / 2 + si * (barW + 2);
                      return <path key={i} d={barPath(bx, yOf(v), barW)} />;
                    })}
                  </g>
                ))
              : data.series.map((s, si) => {
                  let d = "";
                  let pen = false;
                  s.values.forEach((v, i) => {
                    if (v === null) {
                      pen = false;
                      return;
                    }
                    d += `${pen ? "L" : "M"}${xCenter(i)},${yOf(v)} `;
                    pen = true;
                  });
                  const color = colorOf(ys[si]);
                  return (
                    <g key={s.column}>
                      <path d={d} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                      {n <= 60 &&
                        s.values.map((v, i) =>
                          v === null ? null : (
                            <circle key={i} cx={xCenter(i)} cy={yOf(v)} r={4} fill={color} stroke="var(--viz-surface)" strokeWidth={2} />
                          )
                        )}
                    </g>
                  );
                })}
            {hover && kind === "line" && (
              <line
                x1={xCenter(hover.i)}
                x2={xCenter(hover.i)}
                y1={PAD.top}
                y2={PAD.top + plotH}
                stroke="var(--viz-axis)"
                strokeDasharray="3 3"
              />
            )}
          </svg>
        )}
        {hover && hasData && (
          <div
            className="chart-tooltip"
            style={{
              left: Math.min(hover.px + 14, W - 220),
              top: Math.max(4, hover.py - 10),
            }}
          >
            <div className="chart-tooltip-title">{data.categories[hover.i]}</div>
            {data.series.map((s, si) => (
              <div key={s.column} className="chart-tooltip-row">
                <span className="chart-swatch" style={{ background: colorOf(ys[si]), borderColor: colorOf(ys[si]) }} />
                <span className="chart-tooltip-name">{label(ys[si])}</span>
                <span className="chart-tooltip-val">
                  {s.values[hover.i] === null ? "—" : s.values[hover.i]!.toLocaleString("ja-JP", { maximumFractionDigits: 6 })}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default ResultChartView;
