import { useRef, useState } from "react";
import type React from "react";

/**
 * ドラッグで動かせる画面分割の状態。
 * - 左サイドバーの表示/非表示と幅
 * - SQLエディタと結果ペインの上下比率
 */
export function useSplitLayout() {
  const [sidebarVisible, setSidebarVisible] = useState<boolean>(true);
  const [sidebarWidth, setSidebarWidth] = useState<number>(320);
  const [editorRatio, setEditorRatio] = useState<number>(0.46);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);

  const toggleSidebar = () => setSidebarVisible((v) => !v);

  /** マウスを離すまで mousemove を追いかける共通処理 */
  const trackDrag = (onMove: (ev: MouseEvent) => void) => {
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const startSidebarDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    trackDrag((ev) => {
      setSidebarWidth(Math.min(540, Math.max(210, startW + (ev.clientX - startX))));
    });
  };

  const startEditorSplitDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    trackDrag((ev) => {
      const ratio = (ev.clientY - rect.top) / Math.max(200, rect.height);
      setEditorRatio(Math.min(0.8, Math.max(0.18, ratio)));
    });
  };

  return {
    sidebarVisible,
    setSidebarVisible,
    toggleSidebar,
    sidebarWidth,
    editorRatio,
    splitContainerRef,
    startSidebarDrag,
    startEditorSplitDrag,
  };
}
