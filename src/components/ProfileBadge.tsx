import { useEnvColors } from "../context/EnvColorsContext";
import { ENV_META, resolveProfileAccent, type ConnectionProfile } from "../types";

/** 接続の環境区分ラベル（開発 / 検証 / 本番）。その接続の識別カラーで表示する */
export function ProfileBadge({ profile }: { profile: ConnectionProfile }) {
  const envColors = useEnvColors();
  const meta = ENV_META[profile.environment];
  if (!meta) return null;
  return (
    <span
      className={`env-badge env-${profile.environment}`}
      style={{ background: resolveProfileAccent(profile, envColors) }}
    >
      {meta.label}
    </span>
  );
}
