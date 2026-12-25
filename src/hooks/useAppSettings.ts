import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { DEFAULT_ENV_COLORS, normalizeEnvColors, type AppSettings } from "../types";

export const DEFAULT_APP_SETTINGS: AppSettings = {
  onePassword: { enabled: false, cliPath: "" },
  editor: { fontSize: 12.5, lineWrapping: false, tabSize: 2, showRuler: true },
  format: { keywordCase: "upper", indentWidth: 2 },
  execution: { timeoutSecs: 0, confirmDmlEverywhere: false },
  updates: { checkOnStartup: true },
  envColors: DEFAULT_ENV_COLORS,
};

/** 読み込んだ設定の欠けた項目を既定値で補う（古い settings.json 対策） */
export function withDefaults(s: Partial<AppSettings> | null | undefined): AppSettings {
  const d = DEFAULT_APP_SETTINGS;
  return {
    onePassword: { ...d.onePassword, ...(s?.onePassword ?? {}) },
    editor: { ...d.editor, ...(s?.editor ?? {}) },
    format: { ...d.format, ...(s?.format ?? {}) },
    execution: { ...d.execution, ...(s?.execution ?? {}) },
    updates: { ...d.updates, ...(s?.updates ?? {}) },
    envColors: normalizeEnvColors(s?.envColors),
  };
}

/** 環境設定（config_dir/settings.json）を読み込み、保存する */
export function useAppSettings() {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    api
      .loadAppSettings()
      .then((s) => setSettings(withDefaults(s)))
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  const saveSettings = useCallback(async (next: AppSettings) => {
    await api.saveAppSettings(next);
    setSettings(next);
  }, []);

  return { settings, saveSettings, loaded };
}
