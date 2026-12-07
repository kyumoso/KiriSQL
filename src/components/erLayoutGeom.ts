// Geometry types and helpers for the ER diagram's wire layer.
//
// The wire layer can hold thousands of SVG paths when every schema is shown.
// Repainting it is expensive in WKWebView (the GPU process can become
// unresponsive), so the pane only replaces its layout state when the geometry
// really changed. Coordinates are rounded so measurement noise does not count
// as a change.

export interface CardBox {
  l: number;
  r: number;
  t: number;
  b: number;
  c: number;
}

export interface WireGeom {
  idx: number;
  k: "fk" | "inf";
  d: string;
  mkPath: string;
  circle: { cx: number; cy: number } | null;
  tip: string;
}

export interface ErLayoutGeom {
  wires: WireGeom[];
  boxes: Record<string, CardBox>;
  dgW: number;
  dgH: number;
}

/** Below this zoom the arrowhead / cardinality markers are too small to read. */
export const ER_MARKER_MIN_ZOOM = 0.4;

/** Delay before re-measuring after the diagram itself changes size. */
export const ER_REBUILD_DEBOUNCE_MS = 120;

/** Rounds a diagram coordinate to 0.1px so path strings stay stable. */
export function roundCoord(v: number): number {
  return Math.round(v * 10) / 10;
}

function sameBox(a: CardBox, b: CardBox): boolean {
  return a.l === b.l && a.r === b.r && a.t === b.t && a.b === b.b && a.c === b.c;
}

function sameWire(a: WireGeom, b: WireGeom): boolean {
  return (
    a.idx === b.idx &&
    a.k === b.k &&
    a.d === b.d &&
    a.mkPath === b.mkPath &&
    a.tip === b.tip &&
    a.circle?.cx === b.circle?.cx &&
    a.circle?.cy === b.circle?.cy
  );
}

/** True when both layouts would render exactly the same wires and minimap. */
export function isSameErLayout(a: ErLayoutGeom, b: ErLayoutGeom): boolean {
  if (a.dgW !== b.dgW || a.dgH !== b.dgH) return false;
  if (a.wires.length !== b.wires.length) return false;
  for (let i = 0; i < a.wires.length; i++) {
    if (!sameWire(a.wires[i], b.wires[i])) return false;
  }
  const aKeys = Object.keys(a.boxes);
  if (aKeys.length !== Object.keys(b.boxes).length) return false;
  for (const key of aKeys) {
    const other = b.boxes[key];
    if (!other || !sameBox(a.boxes[key], other)) return false;
  }
  return true;
}
