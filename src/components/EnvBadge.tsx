import { ENV_META, type EnvTag } from "../types";

/** 環境区分のラベル（開発=緑 / 検証=橙 / 本番=赤） */
export function EnvBadge({ environment }: { environment: EnvTag | undefined }) {
  const meta = environment ? ENV_META[environment] : undefined;
  if (!meta) return null;
  return <span className={`env-badge env-${environment}`}>{meta.label}</span>;
}
