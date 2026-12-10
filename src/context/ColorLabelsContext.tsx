import { createContext, useContext } from "react";
import { DEFAULT_COLOR_LABELS, type ColorLabel } from "../types";

/** 識別カラーごとの環境区分（設定画面で編集）。接続ラベルの表示に使う */
export const ColorLabelsContext = createContext<ColorLabel[]>(DEFAULT_COLOR_LABELS);

export function useColorLabels(): ColorLabel[] {
  return useContext(ColorLabelsContext);
}
