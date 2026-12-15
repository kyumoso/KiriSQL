import { useEffect, useState } from "react";

/** "kiri" は桐の木目・生成り・墨・藍の和風テーマ（ライト系） */
export type ThemeMode = "system" | "light" | "dark" | "kiri";

const THEME_KEY = "kirisql.theme.v2";

function prefersDark(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : false;
}

/**
 * 外観モード（OS 連動 / ライト / ダーク）の状態管理。
 * - OS の外観変更を監視し、system モード時は自動追従する
 * - <html data-theme="..."> と data-skin（桐テーマ）を更新し、選択内容を localStorage に保存する
 */
export function useThemeMode() {
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      return saved === "light" || saved === "dark" || saved === "kiri" ? saved : "system";
    } catch {
      return "system";
    }
  });
  const [osDark, setOsDark] = useState<boolean>(prefersDark);
  const dark = themeMode === "system" ? osDark : themeMode === "dark";

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (ev: MediaQueryListEvent) => setOsDark(ev.matches);
    setOsDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    // 桐テーマはライトの上に色と木目を重ねる（data-skin で上書き）
    if (themeMode === "kiri") document.documentElement.setAttribute("data-skin", "kiri");
    else document.documentElement.removeAttribute("data-skin");
    try {
      localStorage.setItem(THEME_KEY, themeMode);
    } catch {}
  }, [dark, themeMode]);

  return { themeMode, setThemeMode, dark };
}
