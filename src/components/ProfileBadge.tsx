import { useColorLabels } from "../context/ColorLabelsContext";
import { profileEnvLabel, type ConnectionProfile } from "../types";

/**
 * 接続のラベル（開発 / 検証 / 本番）。識別カラーに割り当てた環境区分を、その色のバッジで出す。
 * 割り当てのない色の接続には何も出さない。
 */
export function ProfileBadge({ profile }: { profile: ConnectionProfile }) {
  const labels = useColorLabels();
  const lab = profileEnvLabel(profile, labels);
  if (!lab) return null;
  return (
    <span className={`env-badge env-${lab.env}`} style={{ background: lab.color }}>
      {lab.text}
    </span>
  );
}
