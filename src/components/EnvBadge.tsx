import type { EnvTag } from "../types";

/**
 * 本番接続の目印バッジ。動きが変わる（更新系 SQL の確認・TLS の自動切替なし）のは本番だけなので、
 * 本番のときだけ「本番」と出し、それ以外は何も出さない。接続の色分けは識別カラーで行う。
 */
export function EnvBadge({ environment }: { environment: EnvTag | undefined }) {
  if (environment !== "prod") return null;
  return <span className="env-badge env-prod" title="本番環境として扱う接続">本番</span>;
}
