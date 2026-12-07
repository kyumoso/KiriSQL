import { getCurrentWindow } from "@tauri-apps/api/window";

const EDGES = [
  ["w", "West"],
  ["e", "East"],
  ["s", "South"],
  ["sw", "SouthWest"],
  ["se", "SouthEast"],
] as const;

/** ウィンドウ外周のリサイズ用ハンドル（macOS WKWebView でリサイズカーソルを出すため） */
export function WindowResizeEdges() {
  return (
    <>
      {EDGES.map(([cls, dir]) => (
        <div
          key={cls}
          className={`win-resize-edge win-resize-${cls}`}
          onMouseDown={() => getCurrentWindow().startResizeDragging(dir).catch(() => {})}
        />
      ))}
    </>
  );
}
