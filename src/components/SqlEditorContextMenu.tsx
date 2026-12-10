import { useEffect, useLayoutEffect, useRef, useState } from "react";

export interface EditorMenuItem {
  label: string;
  /** 右側に出すショートカット表記 */
  hint?: string;
  disabled?: boolean;
  run: () => void;
}

/** null は区切り線 */
export type EditorMenuEntry = EditorMenuItem | null;

interface Props {
  x: number;
  y: number;
  items: EditorMenuEntry[];
  onClose: () => void;
}

/** SQLエディタを右クリックしたときのメニュー */
export function SqlEditorContextMenu({ x, y, items, onClose }: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // 画面の端からはみ出すときは内側へずらす
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const margin = 6;
    setPos({
      left: Math.max(margin, Math.min(x, window.innerWidth - r.width - margin)),
      top: Math.max(margin, Math.min(y, window.innerHeight - r.height - margin)),
    });
  }, [x, y]);

  // メニューの外を押す・Esc・ウィンドウのリサイズ/スクロールで閉じる
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="ctx-menu sql-editor-ctx"
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((it, i) =>
        it === null ? (
          <div key={`sep-${i}`} className="ctx-sep" />
        ) : (
          <button
            key={it.label}
            role="menuitem"
            disabled={it.disabled}
            // フォーカスをエディタに残したまま実行する（選択範囲が消えないように）
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onClose();
              it.run();
            }}
          >
            <span>{it.label}</span>
            {it.hint && <span className="ctx-hint">{it.hint}</span>}
          </button>
        )
      )}
    </div>
  );
}
