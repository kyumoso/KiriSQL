import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Download, ExternalLink, FileSpreadsheet, Globe, Search, X } from "lucide-react";
import { api } from "../api";
import {
  buildErColumnGroups,
  generateInteractiveErHtml,
  inferErRelations,
} from "../schemaDocExport";
import {
  WIRE_COLORS_LIGHT,
  WIRE_COLOR_COUNT,
  columnEdges,
  estimateMaxLanes,
  orthoColumnGap,
  orthoLanes,
} from "../erRouting";
import type { IndexMeta, TableMeta } from "../types";

interface ErDiagramPaneProps {
  dbName: string;
  tables: TableMeta[];
  indexes?: IndexMeta[];
  activeSchema: string;
  onOpenTableEditor: (tbl: TableMeta) => void;
  onToast: (msg: string) => void;
}

type DisplayMode = "name" | "key" | "all";

interface ErRel {
  idx: number;
  k: "fk" | "inf";
  ch: string;
  col: string;
  pa: string;
  rc: string;
  nn: boolean;
  why: string;
}

interface CardBox {
  l: number;
  r: number;
  t: number;
  b: number;
  c: number;
}

interface WireGeom {
  idx: number;
  k: "fk" | "inf";
  d: string;
  mkPath: string;
  circle: { cx: number; cy: number } | null;
  tip: string;
  /** 線の色の番号（--er-w0 〜） */
  color: number;
  /** 線の外接矩形（図の座標）。画面外の線を描かないために使う */
  bx: [number, number, number, number];
}

const MIN_Z = 0.14;
const MAX_Z = 2.4;

function cssEsc(s: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(s);
  }
  return s.replace(/["\\]/g, "\\$&");
}

/** 座標を 0.5px 単位に丸める（ズーム中の測定誤差で線が毎回変わらないように） */
function snap(v: number): number {
  return Math.round(v * 2) / 2;
}

function escXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export const ErDiagramPane: React.FC<ErDiagramPaneProps> = ({
  dbName,
  tables,
  indexes = [],
  activeSchema,
  onOpenTableEditor,
  onToast,
}) => {
  const schemas = useMemo(() => {
    const set = new Set<string>();
    for (const t of tables) set.add(t.schema || activeSchema || "main");
    return Array.from(set);
  }, [tables, activeSchema]);

  const [schemaFilter, setSchemaFilter] = useState<string>(activeSchema || "ALL");
  const [mode, setMode] = useState<DisplayMode>("key");
  const [showInferred, setShowInferred] = useState<boolean>(true);
  const [showViews, setShowViews] = useState<boolean>(false);
  const [searchText, setSearchText] = useState<string>("");
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [hoverFocus, setHoverFocus] = useState<{ t?: string; r?: number } | null>(null);

  const [layoutGeom, setLayoutGeom] = useState<{
    wires: WireGeom[];
    boxes: Record<string, CardBox>;
    dgW: number;
    dgH: number;
  }>({ wires: [], boxes: {}, dgW: 1200, dgH: 800 });

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dgRef = useRef<HTMLDivElement | null>(null);
  const zoomLabelRef = useRef<HTMLSpanElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const mmSvgRef = useRef<SVGSVGElement | null>(null);
  const mmVpRef = useRef<SVGRectElement | null>(null);
  const cardElsRef = useRef<Record<string, HTMLDivElement | null>>({});

  const viewRef = useRef<{ x: number; y: number; zoom: number }>({ x: 0, y: 0, zoom: 1 });
  const didInitialFitRef = useRef<boolean>(false);
  const boxesRef = useRef<Record<string, CardBox>>({});
  const dgSizeRef = useRef<{ w: number; h: number }>({ w: 1200, h: 800 });
  const geomSigRef = useRef<string>("");
  const wireCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wireFgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scheduleWireDrawRef = useRef<() => void>(() => {});
  const panRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const movedRef = useRef<boolean>(false);
  const mmDragRef = useRef<boolean>(false);

  const visibleTables = useMemo(() => {
    if (schemaFilter === "ALL") return tables;
    return tables.filter((t) => (t.schema || "main") === schemaFilter);
  }, [tables, schemaFilter]);

  const multiSchema = useMemo(
    () => new Set(visibleTables.map((t) => t.schema || "main")).size > 1,
    [visibleTables]
  );

  const tableIdOf = useCallback(
    (t: TableMeta) =>
      multiSchema && t.schema && t.schema !== "main" ? `${t.schema}.${t.name}` : t.name,
    [multiSchema]
  );

  const { tableById, allRelations, fkOf, realTableCount, inferredCount, groups } = useMemo(() => {
    const byId = new Map<string, TableMeta>();
    const idLookup = new Map<string, string>();
    for (const t of visibleTables) {
      const id = tableIdOf(t);
      byId.set(id, t);
      idLookup.set(t.name.toLowerCase(), id);
      if (t.schema) idLookup.set(`${t.schema}.${t.name}`.toLowerCase(), id);
    }

    const colNN = (tid: string, colName: string) => {
      const tbl = byId.get(tid);
      const col = tbl?.columns.find((c) => c.name === colName);
      return col ? !col.isNullable : true;
    };

    const rels: ErRel[] = [];
    for (const t of visibleTables) {
      const srcId = tableIdOf(t);
      for (const fk of t.foreignKeys) {
        const refId = idLookup.get(fk.targetTable.toLowerCase()) ?? fk.targetTable;
        rels.push({
          idx: rels.length,
          k: "fk",
          ch: srcId,
          col: fk.sourceColumn,
          pa: refId,
          rc: fk.targetColumn,
          nn: colNN(srcId, fk.sourceColumn),
          why: "",
        });
      }
    }

    const inferred = inferErRelations(visibleTables, tableIdOf);
    for (const [ch, col, pa, rc, why] of inferred) {
      rels.push({
        idx: rels.length,
        k: "inf",
        ch,
        col,
        pa,
        rc,
        nn: col ? colNN(ch, col) : true,
        why,
      });
    }

    const fkMap = new Map<string, ErRel>();
    for (const r of rels) {
      if (r.col) {
        const key = `${r.ch}.${r.col}`;
        if (!fkMap.has(key)) fkMap.set(key, r);
      }
    }

    const realCount = visibleTables.filter((t) => t.tableType !== "VIEW").length;
    const infCount = rels.filter((r) => r.k === "inf").length;
    const grp = buildErColumnGroups(visibleTables, tableIdOf);

    return {
      tableById: byId,
      allRelations: rels,
      fkOf: fkMap,
      realTableCount: realCount,
      inferredCount: infCount,
      groups: grp,
    };
  }, [visibleTables, tableIdOf]);

  const displayCols = useMemo(() => {
    if (showViews && groups.vcol) return [...groups.cols, groups.vcol];
    return groups.cols;
  }, [groups, showViews]);

  const colIndexById = useMemo(() => {
    const map = new Map<string, number>();
    displayCols.forEach(([, ids], colIdx) => {
      ids.forEach((id) => map.set(id, colIdx));
    });
    return map;
  }, [displayCols]);

  // 縦線が密集しないよう、列のすき間に並ぶレーン数に合わせて列の間隔を広げる
  const columnGap = useMemo(() => {
    const rels: Parameters<typeof estimateMaxLanes>[0] = [];
    for (const r of allRelations) {
      if (r.k === "inf" && !showInferred) continue;
      const childCol = colIndexById.get(r.ch);
      const parentCol = colIndexById.get(r.pa);
      if (childCol === undefined || parentCol === undefined) continue;
      rels.push({ childCol, parentCol, parentId: r.pa, parentColumn: r.rc });
    }
    return orthoColumnGap(estimateMaxLanes(rels, groups.hub));
  }, [allRelations, colIndexById, groups.hub, showInferred]);

  const nameOf = useCallback(
    (id: string) => {
      const t = tableById.get(id);
      return t?.logicalComment?.trim() || id;
    },
    [tableById]
  );

  // Reset initial fit & selection when schema changes
  useEffect(() => {
    didInitialFitRef.current = false;
    setPinnedId(null);
    setHoverFocus(null);
  }, [schemaFilter, dbName]);

  const updateMinimapVp = useCallback(() => {
    const wrap = viewportRef.current;
    const vp = mmVpRef.current;
    if (!wrap || !vp) return;
    const W = wrap.clientWidth || 1;
    const H = wrap.clientHeight || 1;
    const { x, y, zoom } = viewRef.current;
    const z = zoom || 1;
    vp.setAttribute("x", (-x / z).toFixed(1));
    vp.setAttribute("y", (-y / z).toFixed(1));
    vp.setAttribute("width", (W / z).toFixed(1));
    vp.setAttribute("height", (H / z).toFixed(1));
  }, []);

  const applyView = useCallback(() => {
    const { x, y, zoom } = viewRef.current;
    if (stageRef.current) {
      stageRef.current.style.transform = `translate(${x}px,${y}px) scale(${zoom})`;
    }
    if (zoomLabelRef.current) {
      zoomLabelRef.current.textContent = `${Math.round(zoom * 100)}%`;
    }
    if (viewportRef.current) {
      const g = Math.max(10, 24 * zoom);
      viewportRef.current.style.backgroundSize = `${g}px ${g}px`;
      viewportRef.current.style.backgroundPosition = `${x}px ${y}px`;
    }
    updateMinimapVp();
    scheduleWireDrawRef.current();
  }, [updateMinimapVp]);

  const zoomAt = useCallback(
    (factor: number, px?: number, py?: number) => {
      const wrap = viewportRef.current;
      const W = wrap?.clientWidth || 1;
      const H = wrap?.clientHeight || 1;
      const cx = px ?? W / 2;
      const cy = py ?? H / 2;
      const cur = viewRef.current;
      const nz = Math.max(MIN_Z, Math.min(MAX_Z, cur.zoom * factor));
      const wx = (cx - cur.x) / cur.zoom;
      const wy = (cy - cur.y) / cur.zoom;
      viewRef.current = { zoom: nz, x: cx - wx * nz, y: cy - wy * nz };
      applyView();
    },
    [applyView]
  );

  const fitAll = useCallback(() => {
    const wrap = viewportRef.current;
    if (!wrap) return;
    const W = wrap.clientWidth || 1;
    const H = wrap.clientHeight || 1;
    const pad = 24;
    const w = Math.max(1, dgSizeRef.current.w);
    const h = Math.max(1, dgSizeRef.current.h);
    const nz = Math.max(MIN_Z, Math.min(1.0, (W - pad * 2) / w, (H - pad * 2) / h));
    viewRef.current = { zoom: nz, x: (W - w * nz) / 2, y: (H - h * nz) / 2 };
    applyView();
  }, [applyView]);

  const reset100 = useCallback(() => {
    const wrap = viewportRef.current;
    const W = wrap?.clientWidth || 1;
    const H = wrap?.clientHeight || 1;
    const cur = viewRef.current;
    const wx = (W / 2 - cur.x) / cur.zoom;
    const wy = (H / 2 - cur.y) / cur.zoom;
    viewRef.current = { zoom: 1, x: W / 2 - wx, y: H / 2 - wy };
    applyView();
  }, [applyView]);

  const centerOn = useCallback(
    (id: string, sheetOpen = true) => {
      const b = boxesRef.current[id];
      const wrap = viewportRef.current;
      if (!b || !wrap) return;
      const W = wrap.clientWidth || 1;
      const H = wrap.clientHeight || 1;
      const cur = viewRef.current;
      const nz = cur.zoom < 0.75 ? 0.9 : cur.zoom;
      const cx = (b.l + b.r) / 2;
      const cy = (b.t + b.b) / 2;
      const availW = sheetOpen && W > 680 ? W - 434 : W;
      viewRef.current = { zoom: nz, x: availW / 2 - cx * nz, y: H / 2 - cy * nz };
      applyView();
    },
    [applyView]
  );

  const measureAndBuildWires = useCallback(() => {
    const dg = dgRef.current;
    if (!dg) return;
    const z = viewRef.current.zoom || 1;
    const R = dg.getBoundingClientRect();
    const dgW = dg.offsetWidth || 1;
    const dgH = dg.offsetHeight || 1;
    dgSizeRef.current = { w: dgW, h: dgH };

    const B: Record<string, CardBox> = {};
    for (const [id, colIdx] of colIndexById.entries()) {
      const el = cardElsRef.current[id];
      if (!el) continue;
      const r = el.getBoundingClientRect();
      B[id] = {
        l: snap((r.left - R.left) / z),
        r: snap((r.right - R.left) / z),
        t: snap((r.top - R.top) / z),
        b: snap((r.bottom - R.top) / z),
        c: colIdx,
      };
    }
    boxesRef.current = B;

    const ry = (id: string, colName: string): number | null => {
      if (!colName) return null;
      const el = cardElsRef.current[id];
      if (!el) return null;
      const li = el.querySelector(`li[data-c="${cssEsc(colName)}"]`);
      if (!li) return null;
      const r = li.getBoundingClientRect();
      return snap((r.top - R.top + r.height / 2) / z);
    };

    interface Endpoint {
      id: string;
      s: number;
      y: number | null;
      o: number;
    }

    const eps: Endpoint[] = [];
    const geo: { rel: ErRel; ea: Endpoint; eb: Endpoint }[] = [];

    for (const rel of allRelations) {
      if (rel.k === "inf" && !showInferred) continue;
      const a = B[rel.ch];
      const b = B[rel.pa];
      if (!a || !b) continue;
      let sa: number;
      let sb: number;
      if (a.c === b.c) {
        sa = sb = a.c <= groups.hub ? -1 : 1;
      } else if (b.c > a.c) {
        sa = 1;
        sb = -1;
      } else {
        sa = -1;
        sb = 1;
      }
      const ea: Endpoint = {
        id: rel.ch,
        s: sa,
        y: ry(rel.ch, rel.col),
        o: (b.t + b.b) / 2,
      };
      const eb: Endpoint = {
        id: rel.pa,
        s: sb,
        y: ry(rel.pa, rel.rc),
        o: (a.t + a.b) / 2,
      };
      eps.push(ea, eb);
      geo.push({ rel, ea, eb });
    }

    const grp: Record<string, Endpoint[]> = {};
    for (const ep of eps) {
      if (ep.y == null) {
        const key = `${ep.id}|${ep.s}`;
        if (!grp[key]) grp[key] = [];
        grp[key].push(ep);
      }
    }
    for (const key in grp) {
      const list = grp[key].sort((p, q) => p.o - q.o);
      const bx = B[list[0].id];
      const h = bx.b - bx.t;
      list.forEach((ep, j) => {
        ep.y = bx.t + (h * (j + 1)) / (list.length + 1);
      });
    }

    const X = (ep: Endpoint) => (ep.s > 0 ? B[ep.id].r : B[ep.id].l);
    // 線は曲線ではなく直角に折れる線にする（どのカードにつながるかを追いやすくする）
    const { colL, colR } = columnEdges(Object.values(B));
    const lanes = orthoLanes(
      geo.map(({ eb }) => ({
        parentCol: B[eb.id].c,
        parentSide: eb.s,
        parentY: eb.y ?? 0,
        parentId: eb.id,
      })),
      colL,
      colR
    );
    const wires: WireGeom[] = geo.map(({ rel, ea, eb }, i) => {
      const x1 = X(ea);
      const y1 = ea.y ?? 0;
      const x2 = X(eb);
      const y2 = eb.y ?? 0;
      const s1 = ea.s;
      const s2 = eb.s;
      const { x: lx, color } = lanes[i];
      const d = `M${x1},${y1}H${lx}V${y2}H${x2}`;
      const PAD = 20;
      const bx: [number, number, number, number] = [
        Math.min(x1, x2, lx) - PAD,
        Math.min(y1, y2) - PAD,
        Math.max(x1, x2, lx) + PAD,
        Math.max(y1, y2) + PAD,
      ];
      const mkPath =
        `M${x1 + s1 * 11},${y1}L${x1},${y1 - 5.5}` +
        `M${x1 + s1 * 11},${y1}L${x1},${y1 + 5.5}` +
        `M${x2 + s2 * 5},${y2 - 5}v10` +
        (rel.nn ? `M${x2 + s2 * 9},${y2 - 5}v10` : "");
      const circle = rel.nn ? null : { cx: x2 + s2 * 14, cy: y2 };
      const tip =
        `${rel.ch}.${rel.col || "?"} → ${rel.pa}.${rel.rc}` +
        (rel.k === "inf" ? `（推定${rel.why ? `：${rel.why}` : ""}）` : "");
      return { idx: rel.idx, k: rel.k, d, mkPath, circle, tip, color, bx };
    });

    // ウィンドウのリサイズなどで呼ばれても形が変わっていなければ SVG を作り直さない。
    // （全スキーマ表示では線が数千本になり、毎回描き直すと macOS の WebKit で GPU プロセスが固まり画面が真っ暗になる）
    const sig =
      `${dgW}x${dgH}|` +
      Object.entries(B)
        .map(([id, b]) => `${id}:${b.l},${b.t},${b.r},${b.b}`)
        .join(";") +
      "|" +
      wires.map((w) => `${w.k}${w.d}${w.mkPath}`).join("|");
    if (sig !== geomSigRef.current) {
      geomSigRef.current = sig;
      setLayoutGeom({ wires, boxes: B, dgW, dgH });
    }

    if (!didInitialFitRef.current && viewportRef.current && viewportRef.current.clientWidth > 0) {
      didInitialFitRef.current = true;
      fitAll();
    } else {
      updateMinimapVp();
    }
  }, [allRelations, colIndexById, fitAll, groups.hub, showInferred, updateMinimapVp]);

  useLayoutEffect(() => {
    measureAndBuildWires();
  }, [measureAndBuildWires, displayCols, mode, columnGap]);

  useEffect(() => {
    const dg = dgRef.current;
    const wrap = viewportRef.current;
    if (!dg || !wrap) return;
    let rafId = 0;
    // 図そのもののサイズが変わったときだけ線を引き直す
    const dgRo = new ResizeObserver(() => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        measureAndBuildWires();
      });
    });
    // 表示枠（ウィンドウ）のサイズ変更では図の形は変わらないので、ミニマップの枠だけ更新する
    let vpRafId = 0;
    const wrapRo = new ResizeObserver(() => {
      cancelAnimationFrame(vpRafId);
      vpRafId = requestAnimationFrame(() => {
        if (!didInitialFitRef.current) measureAndBuildWires();
        else updateMinimapVp();
        scheduleWireDrawRef.current();
      });
    });
    dgRo.observe(dg);
    wrapRo.observe(wrap);
    return () => {
      cancelAnimationFrame(rafId);
      cancelAnimationFrame(vpRafId);
      dgRo.disconnect();
      wrapRo.disconnect();
    };
  }, [measureAndBuildWires, updateMinimapVp]);

  // Wheel pan & Ctrl/Cmd+wheel zoom (non-passive)
  useEffect(() => {
    const wrap = viewportRef.current;
    if (!wrap) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".er-sheet")) return;
      e.preventDefault();
      const r = wrap.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(
          -e.deltaY * (e.deltaMode ? 0.05 : 0.0028) * (e.ctrlKey && !e.metaKey ? 3.2 : 1)
        );
        zoomAt(factor, e.clientX - r.left, e.clientY - r.top);
      } else {
        const k = e.deltaMode ? 32 : 1;
        viewRef.current.x -= (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * k;
        viewRef.current.y -= (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * k;
        applyView();
      }
    };
    wrap.addEventListener("wheel", onWheel, { passive: false });
    return () => wrap.removeEventListener("wheel", onWheel);
  }, [applyView, zoomAt]);

  // Global Esc & '/' shortcut while ER pane is active
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPinnedId(null);
      } else if (
        e.key === "/" &&
        !/INPUT|TEXTAREA|SELECT/.test((document.activeElement as HTMLElement | null)?.tagName || "")
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Search hits
  const hitIds = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    const set = new Set<string>();
    if (!q) return set;
    for (const id of colIndexById.keys()) {
      if (id.toLowerCase().includes(q) || nameOf(id).toLowerCase().includes(q)) {
        set.add(id);
      }
    }
    return set;
  }, [searchText, colIndexById, nameOf]);

  // Highlight computation
  const activeFocus = hoverFocus ?? (pinnedId ? { t: pinnedId } : null);
  const focusState = useMemo(() => {
    const cardCls = new Map<string, "on" | "par" | "chi">();
    const rowCls = new Map<string, "lp" | "lc">();
    const relCls = new Map<number, "hp" | "hc">();

    if (!activeFocus) {
      return { hasFocus: false, cardCls, rowCls, relCls };
    }

    const setCard = (id: string, cls: "on" | "par" | "chi") => {
      const cur = cardCls.get(id);
      if (cur === "on") return;
      if (cls === "chi" && cur === "par") return;
      cardCls.set(id, cls);
    };

    if (activeFocus.r != null) {
      const rel = allRelations[activeFocus.r];
      if (rel && (rel.k === "fk" || showInferred)) {
        setCard(rel.ch, "on");
        setCard(rel.pa, "on");
        relCls.set(rel.idx, "hp");
        if (rel.col) rowCls.set(`${rel.ch}|${rel.col}`, "lp");
        if (rel.rc) rowCls.set(`${rel.pa}|${rel.rc}`, "lp");
      }
    } else if (activeFocus.t) {
      const tid = activeFocus.t;
      setCard(tid, "on");
      for (const rel of allRelations) {
        if (rel.k === "inf" && !showInferred) continue;
        if (!colIndexById.has(rel.ch) || !colIndexById.has(rel.pa)) continue;
        if (rel.ch === tid) {
          relCls.set(rel.idx, "hp");
          setCard(rel.pa, "par");
          if (rel.col) rowCls.set(`${rel.ch}|${rel.col}`, "lp");
          if (rel.rc) rowCls.set(`${rel.pa}|${rel.rc}`, "lp");
        } else if (rel.pa === tid) {
          relCls.set(rel.idx, "hc");
          setCard(rel.ch, "chi");
          if (rel.col) rowCls.set(`${rel.ch}|${rel.col}`, "lc");
          if (rel.rc) rowCls.set(`${rel.pa}|${rel.rc}`, "lc");
        }
      }
    }

    return { hasFocus: true, cardCls, rowCls, relCls };
  }, [activeFocus, allRelations, colIndexById, showInferred]);

  const jumpToTable = useCallback(
    (id: string) => {
      const tbl = tableById.get(id);
      if (tbl?.tableType === "VIEW" && !showViews && groups.vcol) {
        setShowViews(true);
        setPinnedId(id);
        setHoverFocus(null);
        requestAnimationFrame(() => centerOn(id, true));
        return;
      }
      setPinnedId(id);
      setHoverFocus(null);
      centerOn(id, true);
    },
    [centerOn, groups.vcol, showViews, tableById]
  );

  // Canvas pointer pan
  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest(".er-sheet, .er-minimap")) return;
    movedRef.current = false;
    panRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: viewRef.current.x,
      origY: viewRef.current.y,
    };
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (!pan || e.pointerId !== pan.pointerId) return;
    const dx = e.clientX - pan.startX;
    const dy = e.clientY - pan.startY;
    if (!movedRef.current && Math.hypot(dx, dy) < 4) return;
    if (!movedRef.current) {
      movedRef.current = true;
      viewportRef.current?.classList.add("panning");
      try {
        viewportRef.current?.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
    viewRef.current.x = pan.origX + dx;
    viewRef.current.y = pan.origY + dy;
    applyView();
  };

  const handleViewportPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (panRef.current && e.pointerId === panRef.current.pointerId) {
      panRef.current = null;
      viewportRef.current?.classList.remove("panning");
    }
  };

  const handleViewportKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest(".er-sheet")) return;
    const step = 90;
    if (e.key === "ArrowLeft") {
      viewRef.current.x += step;
      applyView();
      e.preventDefault();
    } else if (e.key === "ArrowRight") {
      viewRef.current.x -= step;
      applyView();
      e.preventDefault();
    } else if (e.key === "ArrowUp") {
      viewRef.current.y += step;
      applyView();
      e.preventDefault();
    } else if (e.key === "ArrowDown") {
      viewRef.current.y -= step;
      applyView();
      e.preventDefault();
    } else if (e.key === "+" || e.key === "=") {
      zoomAt(1.2);
      e.preventDefault();
    } else if (e.key === "-" || e.key === "_") {
      zoomAt(1 / 1.2);
      e.preventDefault();
    } else if (e.key === "f" || e.key === "F") {
      fitAll();
      e.preventDefault();
    } else if (e.key === "0") {
      reset100();
      e.preventDefault();
    }
  };

  // Minimap click & drag
  const panToMinimapEvent = (e: React.PointerEvent<HTMLDivElement>) => {
    const svg = mmSvgRef.current;
    const wrap = viewportRef.current;
    if (!svg || !wrap) return;
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const world = pt.matrixTransform(ctm.inverse());
    const W = wrap.clientWidth || 1;
    const H = wrap.clientHeight || 1;
    viewRef.current.x = W / 2 - world.x * viewRef.current.zoom;
    viewRef.current.y = H / 2 - world.y * viewRef.current.zoom;
    applyView();
  };

  const handleMinimapPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    mmDragRef.current = true;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    panToMinimapEvent(e);
  };

  const handleMinimapPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (mmDragRef.current) panToMinimapEvent(e);
  };

  const handleMinimapPointerUp = () => {
    mmDragRef.current = false;
  };

  // Export handlers
  const handleExportHtml = async () => {
    const titleName = schemaFilter === "ALL" ? dbName : `${dbName}_${schemaFilter}`;
    const path = await api.saveFileDialog(`${titleName} ER図.html`, [
      { name: "HTML", extensions: ["html"] },
    ]);
    if (!path) return;
    const html = generateInteractiveErHtml({
      dbName: titleName,
      tables: visibleTables,
      indexes,
    });
    await api.writeTextFile(path, html);
    onToast(`ER図 (HTML) を出力しました: ${path.split("/").pop()}`);
  };

  const handleExportExcel = async () => {
    const titleName = schemaFilter === "ALL" ? dbName : `${dbName}_${schemaFilter}`;
    const path = await api.saveFileDialog(`${titleName} ER図.xlsx`, [
      { name: "Excel", extensions: ["xlsx"] },
    ]);
    if (!path) return;
    try {
      await api.exportErXlsx(path, titleName, visibleTables);
      onToast(`ER図 (Excel) を出力しました: ${path.split("/").pop()}`);
    } catch (e) {
      onToast(`ER図Excel出力エラー: ${String(e)}`);
    }
  };

  const handleExportSvg = async () => {
    const titleName = schemaFilter === "ALL" ? dbName : `${dbName}_${schemaFilter}`;
    const path = await api.saveFileDialog(`${titleName}_ER図.svg`, [
      { name: "SVG", extensions: ["svg"] },
    ]);
    if (!path) return;
    const { wires, boxes, dgW, dgH } = layoutGeom;
    const svgParts: string[] = [];
    svgParts.push(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(dgW)}" height="${Math.ceil(dgH)}" style="background:#f6f8fa;font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans',sans-serif">`
    );
    for (const w of wires) {
      const dash = w.k === "inf" ? ' stroke-dasharray="5 4"' : "";
      const wc = WIRE_COLORS_LIGHT[w.color] ?? "#9aa4b2";
      svgParts.push(`<path d="${w.d}" fill="none" stroke="${wc}" stroke-width="1.3"${dash}/>`);
      svgParts.push(`<path d="${w.mkPath}" fill="none" stroke="${wc}" stroke-width="1.3"/>`);
      if (w.circle) {
        svgParts.push(
          `<circle cx="${w.circle.cx}" cy="${w.circle.cy}" r="3.2" fill="#f6f8fa" stroke="${wc}" stroke-width="1.3"/>`
        );
      }
    }
    for (const [id, b] of Object.entries(boxes)) {
      const t = tableById.get(id);
      if (!t) continue;
      const w = b.r - b.l;
      const h = b.b - b.t;
      const nm = nameOf(id);
      svgParts.push(
        `<rect x="${b.l.toFixed(1)}" y="${b.t.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="6" fill="#ffffff" stroke="#d5dae0"/>`
      );
      svgParts.push(
        `<text x="${(b.l + 10).toFixed(1)}" y="${(b.t + 19).toFixed(1)}" font-size="13" font-weight="700" fill="#111418">${escXml(nm)}</text>`
      );
      let cy = b.t + 35;
      if (nm !== id) {
        svgParts.push(
          `<text x="${(b.l + 10).toFixed(1)}" y="${cy.toFixed(1)}" font-size="11.5" font-family="ui-monospace,Menlo,monospace" fill="#5b636e">${escXml(id)}</text>`
        );
        cy += 14;
      }
      if (mode !== "name") {
        const cols =
          mode === "key"
            ? t.columns.filter((c) => c.isPrimaryKey || fkOf.has(`${id}.${c.name}`))
            : t.columns;
        svgParts.push(
          `<line x1="${b.l.toFixed(1)}" y1="${(cy - 4).toFixed(1)}" x2="${b.r.toFixed(1)}" y2="${(cy - 4).toFixed(1)}" stroke="#d5dae0"/>`
        );
        cy += 12;
        for (const c of cols) {
          const fk = fkOf.get(`${id}.${c.name}`);
          const tag = [c.isPrimaryKey ? "PK" : "", fk ? (fk.k === "inf" ? "FK?" : "FK") : ""]
            .filter(Boolean)
            .join(" ");
          const label = `${tag ? tag + " " : ""}${c.name}${mode === "all" ? ` : ${c.dataType}` : ""}`;
          svgParts.push(
            `<text x="${(b.l + 10).toFixed(1)}" y="${cy.toFixed(1)}" font-size="11.5" font-family="ui-monospace,Menlo,monospace" fill="#111418">${escXml(label)}</text>`
          );
          cy += 19;
        }
      }
    }
    svgParts.push("</svg>");
    await api.writeTextFile(path, svgParts.join("\n"));
    onToast(`ER図 (SVG) を保存しました: ${path.split("/").pop()}`);
  };

  // Detail sheet data for pinned table
  const pinnedTable = pinnedId ? tableById.get(pinnedId) ?? null : null;
  const pinnedOutgoing = useMemo(
    () =>
      pinnedId
        ? allRelations.filter((r) => r.ch === pinnedId && (r.k === "fk" || showInferred))
        : [],
    [allRelations, pinnedId, showInferred]
  );
  const pinnedIncoming = useMemo(
    () =>
      pinnedId
        ? allRelations.filter((r) => r.pa === pinnedId && (r.k === "fk" || showInferred))
        : [],
    [allRelations, pinnedId, showInferred]
  );
  const pinnedIndexes = useMemo(() => {
    if (!pinnedTable) return [];
    return indexes.filter(
      (ix) =>
        ix.tableName.toLowerCase() === pinnedTable.name.toLowerCase() &&
        (!ix.schema ||
          !pinnedTable.schema ||
          ix.schema.toLowerCase() === pinnedTable.schema.toLowerCase())
    );
  }, [indexes, pinnedTable]);

  // 関係線は SVG ではなく 1 枚の canvas に、画面に見えている分だけ描く。
  // 全スキーマ表示では線が数千本になり、SVG のままだと macOS の WebKit で
  // ウィンドウを広げた時などに GPU プロセスが固まり、画面全体が真っ暗になるため。
  const wirePaths = useMemo(
    () =>
      layoutGeom.wires.map((w) => ({
        w,
        line: new Path2D(w.d),
        mk: new Path2D(w.mkPath),
      })),
    [layoutGeom.wires]
  );
  const wireDrawStateRef = useRef({ wirePaths, relCls: focusState.relCls, hasFocus: focusState.hasFocus });
  wireDrawStateRef.current = { wirePaths, relCls: focusState.relCls, hasFocus: focusState.hasFocus };

  const drawWires = useCallback(() => {
    const canvas = wireCanvasRef.current;
    const fgCanvas = wireFgCanvasRef.current;
    const wrap = viewportRef.current;
    if (!canvas || !fgCanvas || !wrap) return;
    const W = wrap.clientWidth;
    const H = wrap.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.max(1, Math.round(W * dpr));
    const ph = Math.max(1, Math.round(H * dpr));
    const prep = (cv: HTMLCanvasElement) => {
      if (cv.width !== pw || cv.height !== ph) {
        cv.width = pw;
        cv.height = ph;
      }
      const c = cv.getContext("2d");
      if (!c) return null;
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, pw, ph);
      return c;
    };
    const bgCtx = prep(canvas);
    const fgCtx = prep(fgCanvas);
    if (!bgCtx || !fgCtx) return;
    let ctx = bgCtx;

    const { x, y, zoom } = viewRef.current;
    const z = zoom || 1;
    // 表示中の範囲（図の座標）
    const vl = -x / z;
    const vt = -y / z;
    const vr = vl + W / z;
    const vb = vt + H / z;
    const css = getComputedStyle(wrap);
    const col = (name: string, fb: string) => css.getPropertyValue(name).trim() || fb;
    const cWire = col("--er-wire", "#b4bcc5");
    const cPar = col("--er-par", "#00a86b");
    const cChi = col("--er-chi", "#d6336c");
    const cFrame = col("--er-frame", "#f6f8fa");
    const cWires = Array.from({ length: WIRE_COLOR_COUNT }, (_, i) =>
      col(`--er-w${i}`, WIRE_COLORS_LIGHT[i])
    );

    for (const c of [bgCtx, fgCtx]) {
      c.setTransform(dpr * z, 0, 0, dpr * z, dpr * x, dpr * y);
      c.lineCap = "butt";
      c.lineJoin = "miter";
    }
    const { wirePaths: paths, relCls, hasFocus } = wireDrawStateRef.current;
    // 縮小しすぎて記号が判読できないときは描かない（描画量を減らす）
    const drawMarks = z >= 0.3;

    const drawOne = (
      p: (typeof paths)[number],
      color: string,
      width: number
    ) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(p.w.k === "inf" ? [5, 4] : []);
      ctx.stroke(p.line);
      if (!drawMarks) return;
      ctx.setLineDash([]);
      ctx.stroke(p.mk);
      if (p.w.circle) {
        ctx.beginPath();
        ctx.arc(p.w.circle.cx, p.w.circle.cy, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = cFrame;
        ctx.fill();
        ctx.stroke();
      }
    };

    const visible = (p: (typeof paths)[number]) => {
      const [l, t, r, b] = p.w.bx;
      return r >= vl && l <= vr && b >= vt && t <= vb;
    };

    ctx.globalAlpha = hasFocus ? 0.13 : 1;
    for (const p of paths) {
      if (relCls.has(p.w.idx) || !visible(p)) continue;
      drawOne(p, cWires[p.w.color] ?? cWire, 1.3);
    }
    ctx.globalAlpha = 1;
    // 強調中の線はカードの上の canvas に描く（薄くしたカードの下に隠れないように）
    ctx = fgCtx;
    for (const p of paths) {
      const hl = relCls.get(p.w.idx);
      if (!hl || !visible(p)) continue;
      drawOne(p, hl === "hp" ? cPar : cChi, 2.4);
    }
  }, []);

  useEffect(() => {
    let raf = 0;
    scheduleWireDrawRef.current = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        drawWires();
      });
    };
    return () => {
      cancelAnimationFrame(raf);
      scheduleWireDrawRef.current = () => {};
    };
  }, [drawWires]);

  // 線の形・強調表示が変わったら描き直す。テーマ切替（html の data-theme）でも色を取り直す
  useEffect(() => {
    scheduleWireDrawRef.current();
  }, [wirePaths, focusState]);
  useEffect(() => {
    const mo = new MutationObserver(() => scheduleWireDrawRef.current());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-skin"] });
    return () => mo.disconnect();
  }, []);

  // SVG にはホバー判定用の透明な線だけを置く（描画はしない）
  const renderWire = (w: WireGeom) => {
    const cls = `er-rel${w.k === "inf" ? " inf" : ""}`;
    return (
      <g
        key={w.idx}
        className={cls}
        onMouseEnter={() => {
          if (!panRef.current || !movedRef.current) setHoverFocus({ r: w.idx });
        }}
        onMouseLeave={() => setHoverFocus(null)}
      >
        <path className="er-hit" d={w.d}>
          <title>{w.tip}</title>
        </path>
      </g>
    );
  };

  return (
    <div className="er-pane">
      <div className="er-top-fixed">
        <div className="er-toolbar">
          <div className="er-title-group">
            <strong className="er-title">ER図 — {dbName}</strong>
            <select
              className="er-schema-select"
              value={schemaFilter}
              onChange={(e) => setSchemaFilter(e.target.value)}
            >
              <option value="ALL">全スキーマ ({tables.length})</option>
              {schemas.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <span className="er-meta">
              テーブル <b>{realTableCount}</b>・外部キー <b>{allRelations.length}</b> 本
              （推定 <b>{inferredCount}</b> 本）
            </span>
          </div>

          <div className="er-ctl">
            <div className="er-search-box">
              <Search size={12} className="er-search-ico" />
              <input
                ref={searchInputRef}
                type="search"
                className="er-search-input"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    const first = Array.from(hitIds)[0];
                    if (first) jumpToTable(first);
                  }
                }}
                placeholder="テーブルを検索 (/ キー)"
                aria-label="テーブルを検索（論理名・物理名）"
              />
            </div>

            <div className="er-seg" role="radiogroup" aria-label="列の表示">
              {(
                [
                  ["name", "名前のみ"],
                  ["key", "キー列"],
                  ["all", "全列"],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  className={mode === val ? "active" : ""}
                  onClick={() => setMode(val)}
                >
                  {label}
                </button>
              ))}
            </div>

            <label className="er-chk">
              <input
                type="checkbox"
                checked={showInferred}
                onChange={(e) => setShowInferred(e.target.checked)}
              />
              推定リレーション
            </label>

            {groups.vcol && (
              <label className="er-chk">
                <input
                  type="checkbox"
                  checked={showViews}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setShowViews(next);
                    if (!next && pinnedTable?.tableType === "VIEW") setPinnedId(null);
                  }}
                />
                ビュー
              </label>
            )}

            <div className="er-zoom-grp" aria-label="拡大縮小">
              <button type="button" className="er-zbtn" onClick={() => zoomAt(1 / 1.2)} title="縮小 (−)">
                −
              </button>
              <span className="er-zlbl" ref={zoomLabelRef}>
                100%
              </span>
              <button type="button" className="er-zbtn" onClick={() => zoomAt(1.2)} title="拡大 (+)">
                ＋
              </button>
              <button type="button" className="er-zbtn" onClick={reset100} title="100%へ戻す (0)">
                1:1
              </button>
              <button type="button" className="er-zbtn" onClick={fitAll} title="全体を表示 (F)">
                全体表示
              </button>
            </div>

            <div className="er-export-grp">
              <button
                type="button"
                className="mini-pill active"
                onClick={handleExportHtml}
                title="固定ヘッダ＋枠内ER図の対話HTMLを出力"
              >
                <Globe size={12} /> HTML出力
              </button>
              <button
                type="button"
                className="mini-pill"
                onClick={handleExportExcel}
                title="ER図マップ・リレーション一覧・カラム一覧のExcelを出力"
              >
                <FileSpreadsheet size={12} className="ico-green" /> Excel出力
              </button>
              <button type="button" className="mini-pill" onClick={handleExportSvg}>
                <Download size={12} /> SVG保存
              </button>
            </div>
          </div>
        </div>

        <div className="er-leg" aria-label="凡例">
          <span>
            <svg width="28" height="12" aria-hidden="true">
              <path d="M2 6H26" stroke="var(--er-par)" strokeWidth="2.4" />
            </svg>
            参照先（親）
          </span>
          <span>
            <svg width="28" height="12" aria-hidden="true">
              <path d="M2 6H26" stroke="var(--er-chi)" strokeWidth="2.4" />
            </svg>
            参照元（子）
          </span>
          <span>
            <svg width="28" height="12" aria-hidden="true">
              <path d="M2 6H26" stroke="var(--er-mut)" strokeWidth="1.6" strokeDasharray="5 4" />
            </svg>
            推定
          </span>
          <span>
            <svg width="42" height="14" aria-hidden="true" fill="none" stroke="var(--er-mut)" strokeWidth="1.5">
              <path d="M2 7H40M10 7L2 2M10 7L2 12M31 2.5v9M35 2.5v9" />
            </svg>
            多 対 1（必須）
          </span>
          <span>
            <svg width="42" height="14" aria-hidden="true" fill="none" stroke="var(--er-mut)" strokeWidth="1.5">
              <path d="M2 7H40M10 7L2 2M10 7L2 12M37 2.5v9" />
              <circle cx="29" cy="7" r="3" fill="var(--er-soft)" />
            </svg>
            多 対 0..1（NULL可）
          </span>
          <span className="er-leg-hint">
            <b className="er-mono" style={{ color: "var(--er-ink)" }}>
              PK
            </b>{" "}
            主キー　<b className="er-mono">FK</b> 外部キー　<b className="er-mono">FK?</b> 推定　/
            ドラッグで移動 · ⌘/Ctrl＋ホイールで拡大縮小 · ダブルクリックでテーブルエディタ
          </span>
        </div>
      </div>

      <div className="er-frame-outer">
        <div
          ref={viewportRef}
          className="er-viewport"
          tabIndex={0}
          aria-label="ER図キャンバス（ドラッグで移動、⌘/Ctrl+ホイールで拡大縮小、Fで全体表示）"
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={handleViewportPointerUp}
          onPointerCancel={handleViewportPointerUp}
          onKeyDown={handleViewportKeyDown}
          onClick={(e) => {
            if (movedRef.current) {
              movedRef.current = false;
              return;
            }
            const target = e.target as HTMLElement | null;
            if (!target?.closest(".er-card, .er-rel, .er-sheet, .er-minimap")) {
              setPinnedId(null);
            }
          }}
        >
          {visibleTables.length === 0 ? (
            <div className="er-empty">表示できるテーブルがありません。</div>
          ) : (
            <>
              <canvas ref={wireCanvasRef} className="er-wire-canvas" aria-hidden="true" />
              <div className="er-stage" ref={stageRef}>
                <div
                  ref={dgRef}
                  className={`er-dg${focusState.hasFocus ? " focus" : ""}${
                    hitIds.size > 0 ? " search" : ""
                  }`}
                  style={{ columnGap }}
                  onMouseLeave={() => setHoverFocus(null)}
                >
                  <svg className="er-wires" aria-hidden="true">
                    {layoutGeom.wires.map(renderWire)}
                  </svg>

                  {displayCols.map(([colTitle, ids]) => (
                    <section className="er-col" key={colTitle}>
                      <h2>{colTitle}</h2>
                      {ids.map((id) => {
                        const tbl = tableById.get(id);
                        if (!tbl) return null;
                        const nm = nameOf(id);
                        const isView = tbl.tableType === "VIEW";
                        const hl = focusState.cardCls.get(id);
                        const isHit = hitIds.has(id);
                        const cardCols =
                          mode === "name"
                            ? []
                            : mode === "key"
                            ? tbl.columns.filter(
                                (c) => c.isPrimaryKey || fkOf.has(`${id}.${c.name}`)
                              )
                            : tbl.columns;
                        const restCount =
                          mode === "name" ? 0 : tbl.columns.length - cardCols.length;

                        return (
                          <div
                            key={id}
                            ref={(el) => {
                              cardElsRef.current[id] = el;
                            }}
                            className={`er-card${isView ? " vw" : ""}${hl ? ` ${hl}` : ""}${
                              isHit ? " hit" : ""
                            }`}
                            tabIndex={0}
                            onMouseEnter={() => {
                              if (!panRef.current || !movedRef.current) setHoverFocus({ t: id });
                            }}
                            onFocus={() => setHoverFocus({ t: id })}
                            onBlur={() => setHoverFocus(null)}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (movedRef.current) {
                                movedRef.current = false;
                                return;
                              }
                              setPinnedId((prev) => (prev === id ? null : id));
                            }}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              onOpenTableEditor(tbl);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                setPinnedId((prev) => (prev === id ? null : id));
                              }
                            }}
                            title="クリックで詳細表示 / ダブルクリックでテーブルエディタを開く"
                          >
                            <div className="er-card-hd">
                              <div className="er-jp">{nm}</div>
                              {nm !== id && <div className="er-ph er-mono">{id}</div>}
                            </div>

                            {mode !== "name" && (
                              <>
                                <ul>
                                  {cardCols.map((c) => {
                                    const fk = fkOf.get(`${id}.${c.name}`);
                                    const rCls = focusState.rowCls.get(`${id}|${c.name}`);
                                    return (
                                      <li
                                        key={c.name}
                                        data-c={c.name}
                                        className={rCls || undefined}
                                      >
                                        <b>{c.isPrimaryKey ? "PK" : ""}</b>
                                        <b className="er-f">
                                          {fk ? (fk.k === "inf" ? "FK?" : "FK") : ""}
                                        </b>
                                        <span>{c.name}</span>
                                        {mode === "all" && (
                                          <span className="er-ty">
                                            {c.dataType}
                                            {c.isNullable ? " null" : ""}
                                          </span>
                                        )}
                                      </li>
                                    );
                                  })}
                                </ul>
                                {restCount > 0 && (
                                  <div className="er-more">ほか {restCount} 列</div>
                                )}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </section>
                  ))}
                </div>
              </div>
              <canvas ref={wireFgCanvasRef} className="er-wire-canvas" aria-hidden="true" />

              {pinnedId && pinnedTable && (
                <aside className="er-sheet" aria-live="polite">
                  <div className="er-sheet-top">
                    <div className="er-sheet-title-wrap">
                      <h3>{nameOf(pinnedId)}</h3>
                      <p className="er-ph er-mono">
                        {pinnedId}　
                        <span>
                          {pinnedTable.tableType === "VIEW"
                            ? "ビュー"
                            : pinnedTable.name.toLowerCase().startsWith("m_")
                            ? "マスタ"
                            : pinnedTable.name.toLowerCase().startsWith("tl_")
                            ? "紐づけ"
                            : "テーブル"}
                          ・{pinnedTable.columns.length} 列
                        </span>
                      </p>
                    </div>
                    <button
                      type="button"
                      className="er-sheet-close"
                      onClick={() => setPinnedId(null)}
                      aria-label="閉じる"
                    >
                      <X size={16} />
                    </button>
                  </div>

                  <div className="er-sheet-actions">
                    <button
                      type="button"
                      className="mini-pill active"
                      onClick={() => onOpenTableEditor(pinnedTable)}
                    >
                      <ExternalLink size={12} /> テーブルエディタで開く
                    </button>
                  </div>

                  <div className="er-tbl-scroll">
                    <table>
                      <colgroup>
                        <col className="er-col-name" />
                        <col className="er-col-type" />
                        <col className="er-col-null" />
                        <col />
                      </colgroup>
                      <thead>
                        <tr>
                          <th>列</th>
                          <th>型</th>
                          <th>NULL</th>
                          <th>備考</th>
                        </tr>
                      </thead>
                      <tbody>
                        {pinnedTable.columns.map((c) => {
                          const fk = fkOf.get(`${pinnedId}.${c.name}`);
                          const notes = [
                            c.isPrimaryKey ? "PK" : null,
                            fk
                              ? `→\u00a0${fk.pa}.${fk.rc}${fk.k === "inf" ? "（推定）" : ""}`
                              : null,
                            c.defaultValue ? `既定 ${c.defaultValue}` : null,
                            c.logicalComment || null,
                          ].filter(Boolean) as string[];
                          return (
                            <tr key={c.name}>
                              <td className="er-mono">{c.name}</td>
                              <td className="er-mono er-c" title={c.dataType}>
                                {c.dataType}
                              </td>
                              <td className="er-c">{c.isNullable ? "可" : ""}</td>
                              <td>
                                {notes.map((n, i) => (
                                  <React.Fragment key={i}>
                                    {i > 0 && <br />}
                                    {n}
                                  </React.Fragment>
                                ))}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {pinnedOutgoing.length > 0 && (
                    <>
                      <h4>参照先（{pinnedOutgoing.length}）</h4>
                      <div className="er-chips">
                        {pinnedOutgoing.map((r) => (
                          <button
                            key={r.idx}
                            type="button"
                            className="er-chip p"
                            onClick={() => jumpToTable(r.pa)}
                          >
                            {nameOf(r.pa)}
                            <span className="er-mono">
                              {r.col ? `${r.col}${r.k === "inf" ? " ?" : ""}` : "推定"}
                            </span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}

                  {pinnedIncoming.length > 0 && (
                    <>
                      <h4>参照元（{pinnedIncoming.length}）</h4>
                      <div className="er-chips">
                        {pinnedIncoming.map((r) => (
                          <button
                            key={r.idx}
                            type="button"
                            className="er-chip c"
                            onClick={() => jumpToTable(r.ch)}
                          >
                            {nameOf(r.ch)}
                            <span className="er-mono">
                              {(r.col || "") + (r.k === "inf" ? " ?" : "")}
                            </span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}

                  {pinnedIndexes.length > 0 && (
                    <>
                      <h4>インデックス</h4>
                      <ul className="er-idx-list">
                        {pinnedIndexes.map((ix) => (
                          <li key={ix.name} className="er-mono">
                            {ix.name}
                            {ix.isUnique ? " [UNIQUE]" : ""} ({ix.columns.join(", ")})
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </aside>
              )}

              <div
                className="er-minimap"
                title="クリック・ドラッグで移動"
                aria-hidden="true"
                onPointerDown={handleMinimapPointerDown}
                onPointerMove={handleMinimapPointerMove}
                onPointerUp={handleMinimapPointerUp}
                onPointerCancel={handleMinimapPointerUp}
              >
                <svg
                  ref={mmSvgRef}
                  viewBox={`0 0 ${Math.max(1, layoutGeom.dgW)} ${Math.max(1, layoutGeom.dgH)}`}
                  preserveAspectRatio="xMidYMid meet"
                >
                  <g>
                    {Object.entries(layoutGeom.boxes).map(([id, b]) => {
                      const hl = focusState.cardCls.get(id);
                      const isHit = hitIds.has(id);
                      const cls = `er-mm-card${hl ? ` ${hl}` : isHit ? " hit" : ""}`;
                      return (
                        <rect
                          key={id}
                          className={cls}
                          x={b.l.toFixed(1)}
                          y={b.t.toFixed(1)}
                          width={Math.max(8, b.r - b.l).toFixed(1)}
                          height={Math.max(8, b.b - b.t).toFixed(1)}
                        />
                      );
                    })}
                  </g>
                  <rect ref={mmVpRef} className="er-mm-vp" />
                </svg>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
