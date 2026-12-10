import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { AppSettings } from "../types";

export const DEFAULT_APP_SETTINGS: AppSettings = {
  onePassword: { enabled: false, cliPath: "" },
};

/** 環境設定（config_dir/settings.json）を読み込み、保存する */
export function useAppSettings() {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);

  useEffect(() => {
    api
      .loadAppSettings()
      .then((s) =>
        setSettings({
          ...DEFAULT_APP_SETTINGS,
          ...s,
          onePassword: { ...DEFAULT_APP_SETTINGS.onePassword, ...(s?.onePassword ?? {}) },
        })
      )
      .catch(() => {});
  }, []);

  const saveSettings = useCallback(async (next: AppSettings) => {
    await api.saveAppSettings(next);
    setSettings(next);
  }, []);

  return { settings, saveSettings };
}
