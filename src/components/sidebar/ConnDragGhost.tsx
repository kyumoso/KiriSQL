import { GripVertical } from "lucide-react";
import type { ConnDragState } from "../../hooks/useConnectionDrag";

/** ドラッグ中の接続名をポインターの横に出す */
export function ConnDragGhost({ drag }: { drag: ConnDragState | null }) {
  if (!drag) return null;
  return (
    <div className="conn-drag-ghost" style={{ left: drag.x + 14, top: drag.y + 14 }} aria-hidden="true">
      <GripVertical size={12} />
      <span>{drag.label}</span>
    </div>
  );
}
