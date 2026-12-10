import { createContext, useContext } from "react";
import { DEFAULT_ENV_COLORS, type EnvColors } from "../types";

/** 識別カラー「自動」のときの環境区分ごとの色（設定画面で変更） */
export const EnvColorsContext = createContext<EnvColors>(DEFAULT_ENV_COLORS);

export function useEnvColors(): EnvColors {
  return useContext(EnvColorsContext);
}
