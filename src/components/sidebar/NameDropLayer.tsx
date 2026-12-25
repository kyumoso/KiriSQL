import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Table2 } from "lucide-react";
import type { DropChoice } from "../../dropSql";
import type { NameDragState } from "../../hooks/useEditorNameDrag";

/** ドラッグ中の名前と、エディターのどこに入るかを示す線 */
export function NameDragGhost({ drag }: { drag: NameDragState | null }) {
  if (!drag) return null;
  return (
    <>
      {drag.point && (
        <div
          className="name-drop-caret"
          style={{ left: drag.point.left, top: drag.point.top, height: drag.point.bottom - drag.point.top }}
          aria-hidden="true"
        />
      )}
      <div
        className={`conn-drag-ghost ${drag.point ? "" : "no-target"}`}
        style={{ left: drag.x + 14, top: drag.y + 14 }}
        aria-hidden="true"
      >
        <Table2 size={12} />
        <span>{drag.label}</span>
      </div>
    </>
  );
}

/** テーブルを落としたところに出す、差し込む形の一覧 */
export function DropChoiceMenu({
  x,
  y,
  choices,
  onPick,
  onClose,
}: {
  x: number;
  y: number;
  choices: DropChoice[];
  onPick: (choice: DropChoice) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)),
    });
    el.querySelector("button")?.focus();
  }, [x, y]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="ctx-menu name-drop-menu"
      role="menu"
      style={pos}
      onKeyDown={(e) => {
        const items = Array.from(ref.current?.querySelectorAll("button") ?? []);
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
        }
      }}
    >
      {choices.map((c) => (
        <button key={c.id} role="menuitem" onClick={() => onPick(c)}>
          <span>{c.label}</span>
          {c.text !== null && !c.text.includes("\n") && <span className="name-drop-hint">{c.text}</span>}
        </button>
      ))}
    </div>
  );
}
