import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ChevronDown, ChevronRight, Copy } from "lucide-react";
import type { ExplainResult } from "../types";
import { formatPlanNumber, parseExplain, type PlanNode } from "../explainPlan";

const VIEW_KEY = "kirisql.explainView";
const DETAIL_WIDTH_KEY = "kirisql.explainDetailWidth";
const DETAIL_DEFAULT_W = 320;
const DETAIL_MIN_W = 200;
/** ツリー側に最低限残す幅（styles.css の .explain-detail max-width と合わせる） */
const TREE_MIN_W = 160;

function loadDetailWidth(): number {
  const n = Number(localStorage.getItem(DETAIL_WIDTH_KEY));
  return Number.isFinite(n) && n >= DETAIL_MIN_W ? n : DETAIL_DEFAULT_W;
}
type ViewMode = "tree" | "table";

/** 重さ 0..1 をバーの色に（緑 → 黄 → 赤） */
function heatColor(h: number): string {
  const hue = Math.round(120 - 120 * Math.min(1, Math.max(0, h)));
  return `hsl(${hue} 70% 48%)`;
}

const HOT_THRESHOLD = 0.5;

interface Props {
  result: ExplainResult;
}

export default function ExplainPlanView({ result }: Props) {
  const plan = useMemo(
    () =>
      parseExplain({
        columns: result.columns,
        rows: result.rows,
        planFormat: result.planFormat,
        planJson: result.planJson,
      }),
    [result]
  );
  const [mode, setMode] = useState<ViewMode>(() =>
    localStorage.getItem(VIEW_KEY) === "table" ? "table" : "tree"
  );
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [detailW, setDetailW] = useState<number>(loadDetailWidth);
  const bodyRef = useRef<HTMLDivElement>(null);

  /** 詳細パネル左端のつまみをドラッグして幅を変える（HTML5 DnD は実アプリで効かないため pointer events） */
  const startDetailResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = handle.parentElement?.offsetWidth ?? detailW;
    const bodyW = bodyRef.current?.clientWidth ?? 0;
    const maxW = Math.max(DETAIL_MIN_W, bodyW - TREE_MIN_W);
    let latest = startW;
    const onMove = (ev: PointerEvent) => {
      latest = Math.round(Math.min(maxW, Math.max(DETAIL_MIN_W, startW + (startX - ev.clientX))));
      setDetailW(latest);
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      localStorage.setItem(DETAIL_WIDTH_KEY, String(latest));
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  };

  useEffect(() => {
    setCollapsed(new Set());
    setSelectedId(plan?.hottest?.id ?? plan?.root.id ?? null);
  }, [plan]);

  const changeMode = (m: ViewMode) => {
    setMode(m);
    localStorage.setItem(VIEW_KEY, m);
  };

  // 表示する行（折りたたみを反映した深さ優先順）
  const visible = useMemo(() => {
    const out: { node: PlanNode; depth: number; isLast: boolean[] }[] = [];
    if (!plan) return out;
    const visit = (n: PlanNode, depth: number, isLast: boolean[]) => {
      out.push({ node: n, depth, isLast });
      if (collapsed.has(n.id)) return;
      n.children.forEach((c, i) => visit(c, depth + 1, [...isLast, i === n.children.length - 1]));
    };
    visit(plan.root, 0, []);
    return out;
  }, [plan, collapsed]);

  const nodeById = useMemo(() => {
    const m = new Map<string, PlanNode>();
    const walk = (n: PlanNode) => {
      m.set(n.id, n);
      n.children.forEach(walk);
    };
    if (plan) walk(plan.root);
    return m;
  }, [plan]);
  const selected = selectedId ? nodeById.get(selectedId) ?? null : null;

  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const collapseAll = () => {
    const s = new Set<string>();
    nodeById.forEach((n) => {
      if (n.children.length > 0 && plan && n.id !== plan.root.id) s.add(n.id);
    });
    setCollapsed(s);
  };

  const copyJson = async () => {
    if (!result.planJson) return;
    let text = result.planJson;
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* そのまま */
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      /* クリップボード不可 */
    }
  };

  const effectiveMode: ViewMode = plan ? mode : "table";
  const gridCols = [
    "minmax(320px, 1fr)",
    "76px",
    ...(plan?.heatMetric === "cost" ? ["88px", "88px"] : []),
    ...(plan?.heatMetric ? ["110px"] : []),
  ].join(" ");
  const metricLabel = plan?.heatMetric === "cost" ? "コスト(自身)" : "推定行数";

  return (
    <div className="explain-view">
      <div className="explain-head">
        {plan && (
          <div className="explain-seg" role="tablist" aria-label="表示形式">
            <button
              className={effectiveMode === "tree" ? "active" : ""}
              onClick={() => changeMode("tree")}
              role="tab"
              aria-selected={effectiveMode === "tree"}
            >
              ツリー
            </button>
            <button
              className={effectiveMode === "table" ? "active" : ""}
              onClick={() => changeMode("table")}
              role="tab"
              aria-selected={effectiveMode === "table"}
            >
              表
            </button>
          </div>
        )}
        {plan && effectiveMode === "tree" && (
          <>
            <span className="explain-sum">
              {plan.totalCost !== undefined && (
                <span>
                  推定総コスト <b>{formatPlanNumber(plan.totalCost)}</b>
                </span>
              )}
              <span>
                ノード <b>{plan.nodeCount}</b>
              </span>
              <span className={plan.warningCount > 0 ? "explain-sum-warn" : ""}>
                注意 <b>{plan.warningCount}</b>
              </span>
              {plan.hottest && (
                <button
                  className="explain-hot-link"
                  title={`最も重いノード（${metricLabel}が最大）を選択`}
                  onClick={() => {
                    const id = plan.hottest!.id;
                    // 折りたたまれた祖先は開いてから、その行までスクロールする
                    setCollapsed(new Set());
                    setSelectedId(id);
                    window.setTimeout(() => {
                      document
                        .querySelector(`.explain-node[data-node-id="${id}"]`)
                        ?.scrollIntoView({ block: "nearest" });
                    }, 0);
                  }}
                >
                  最も重い: {plan.hottest.label === "テーブル" ? "" : `${plan.hottest.label} `}
                  {plan.hottest.relation ?? ""}
                </button>
              )}
            </span>
            <span className="explain-head-spacer" />
            <button className="explain-mini" onClick={() => setCollapsed(new Set())}>
              すべて展開
            </button>
            <button className="explain-mini" onClick={collapseAll}>
              すべて折りたたむ
            </button>
            {result.planJson && (
              <button className="explain-mini" onClick={copyJson} title="JSON 形式の実行計画をコピー">
                <Copy size={11} /> {copied ? "コピーしました" : "JSON"}
              </button>
            )}
          </>
        )}
      </div>

      {effectiveMode === "tree" && plan ? (
        <div className="explain-body" ref={bodyRef}>
          <div className="explain-tree" role="tree">
            <div className="explain-tree-hdr" style={{ gridTemplateColumns: gridCols }}>
              <span className="et-op">操作</span>
              <span className="et-num">推定行数</span>
              {plan.heatMetric === "cost" && <span className="et-num">コスト(自身)</span>}
              {plan.heatMetric === "cost" && <span className="et-num">累積コスト</span>}
              {plan.heatMetric && <span className="et-heat">重さ</span>}
            </div>
            {visible.map(({ node, depth, isLast }) => {
              const h = plan.heat.get(node.id);
              const hot = h !== undefined && h >= HOT_THRESHOLD;
              const isHottest = plan.hottest?.id === node.id;
              return (
                <div
                  key={node.id}
                  role="treeitem"
                  data-node-id={node.id}
                  aria-expanded={node.children.length > 0 ? !collapsed.has(node.id) : undefined}
                  aria-selected={selectedId === node.id}
                  className={`explain-node${selectedId === node.id ? " selected" : ""}${
                    hot ? " hot" : ""
                  }${node.severity ? ` sev-${node.severity}` : ""}`}
                  style={{ gridTemplateColumns: gridCols }}
                  onClick={() => setSelectedId(node.id)}
                  onDoubleClick={() => node.children.length > 0 && toggle(node.id)}
                >
                  <span className="et-op">
                    {isLast.map((last, i) => (
                      <span
                        key={i}
                        className={`et-guide${i === isLast.length - 1 ? (last ? " elbow-last" : " elbow") : last ? "" : " pipe"}`}
                      />
                    ))}
                    {node.children.length > 0 ? (
                      <button
                        className="et-caret"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggle(node.id);
                        }}
                        aria-label={collapsed.has(node.id) ? "展開" : "折りたたむ"}
                      >
                        {collapsed.has(node.id) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                      </button>
                    ) : (
                      <span className="et-caret-pad" />
                    )}
                    <span className={`et-dot${node.severity ? ` ${node.severity}` : ""}`} />
                    <span className="et-main">
                      <span className="et-line">
                        <span className="et-label">{node.label}</span>
                        {node.relation && <span className="et-rel">{node.relation}</span>}
                        {node.access && (
                          <span className={`explain-badge ${node.severity ?? ""}`}>{node.access}</span>
                        )}
                        {node.index && <span className="et-idx">idx: {node.index}</span>}
                        {node.warnings
                          .filter((w) => !(node.access ?? "").includes(w) && !node.label.includes(w))
                          .map((w) => (
                            <span
                              key={w}
                              className={`explain-badge ${node.severity === "bad" ? "bad" : "warn"}`}
                            >
                              {w}
                            </span>
                          ))}
                        {isHottest && <span className="et-hot-tag">最も重い</span>}
                      </span>
                      {node.detail && (
                        <span className="et-detail" title={node.detail}>
                          {node.detail}
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="et-num">{formatPlanNumber(node.rows)}</span>
                  {plan.heatMetric === "cost" && (
                    <span className="et-num">{formatPlanNumber(node.selfCost)}</span>
                  )}
                  {plan.heatMetric === "cost" && (
                    <span className="et-num et-dim">{formatPlanNumber(node.totalCost)}</span>
                  )}
                  {plan.heatMetric && (
                    <span className="et-heat">
                      {h !== undefined && (
                        <span className="et-heat-track" title={`${Math.round(h * 100)}%`}>
                          <span
                            className="et-heat-bar"
                            style={{ width: `${Math.max(2, h * 100)}%`, background: heatColor(h) }}
                          />
                        </span>
                      )}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          <div className="explain-detail" style={{ width: detailW }}>
            <div
              className="explain-detail-resizer"
              onPointerDown={startDetailResize}
              onDoubleClick={() => {
                setDetailW(DETAIL_DEFAULT_W);
                localStorage.removeItem(DETAIL_WIDTH_KEY);
              }}
              title="ドラッグで幅を変更（ダブルクリックで元に戻す）"
              role="separator"
              aria-orientation="vertical"
            />
            <div className="explain-detail-scroll">
              {selected ? (
                <>
                  <div className="explain-detail-title">
                    {selected.label}
                    {selected.relation && <span className="et-rel">{selected.relation}</span>}
                  </div>
                  {selected.warnings.length > 0 && (
                    <div className="explain-detail-warn">{selected.warnings.join(" / ")}</div>
                  )}
                  {selected.props.length === 0 ? (
                    <div className="explain-detail-empty">属性はありません</div>
                  ) : (
                    <dl className="explain-props">
                      {selected.props.map(([k, v], i) => (
                        <div className="explain-prop" key={`${k}-${i}`}>
                          <dt title={k}>{k}</dt>
                          <dd>{v}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </>
              ) : (
                <div className="explain-detail-empty">ノードを選択すると詳細を表示します</div>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="grid-scroll">
          <ExplainTable result={result} />
        </div>
      )}
    </div>
  );
}

/** 従来の表形式（EXPLAIN の生の結果） */
function ExplainTable({ result }: { result: ExplainResult }) {
  return (
    <table className="kiri-grid">
      <thead>
        <tr>
          <th className="row-num-th">No</th>
          {result.columns.map((c, idx) => (
            <th key={idx}>
              <div className="th-phys">{c}</div>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {result.rows.map((row, rIdx) => {
          const rowText = row.map((v) => v ?? "").join(" ");
          const isFullScan = /\bALL\b|Seq Scan|SCAN TABLE/i.test(rowText);
          const isSortOrTemp = /Using filesort|Using temporary/i.test(rowText);
          return (
            <tr
              key={rIdx}
              className={isFullScan ? "explain-row-warn" : isSortOrTemp ? "explain-row-note" : ""}
            >
              <td className="row-num-td">{rIdx + 1}</td>
              {row.map((val, cIdx) => {
                const colLow = (result.columns[cIdx] ?? "").toLowerCase();
                const vStr = val ?? "(NULL)";
                const isBadCell =
                  (colLow === "type" && /^ALL$/i.test(vStr)) || /Seq Scan|SCAN TABLE/i.test(vStr);
                const isWarnCell = /Using filesort|Using temporary/i.test(vStr);
                const isGoodCell =
                  colLow === "type" && /^(const|eq_ref|ref|range|index)$/i.test(vStr);
                return (
                  <td key={cIdx} className={val === null ? "cell-null" : ""}>
                    {isBadCell ? (
                      <span className="explain-badge bad">{vStr}</span>
                    ) : isWarnCell ? (
                      <span className="explain-badge warn">{vStr}</span>
                    ) : isGoodCell ? (
                      <span className="explain-badge good">{vStr}</span>
                    ) : (
                      vStr
                    )}
                  </td>
                );
              })}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
