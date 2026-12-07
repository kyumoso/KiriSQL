// tauri-plugin-updater のエラーを、ステータスバー向けのわかりやすい日本語に変換する。
// 生のエラーメッセージ（英語）は console に出すので、ここでは利用者が次に何をすればよいかを優先する。

export function describeUpdateError(error: unknown): string {
  const raw = String(error ?? "");
  const msg = raw.toLowerCase();

  if (msg.includes("signature")) {
    return "アップデートファイルの署名を確認できなかったため、更新を中止しました。";
  }
  if (
    msg.includes("valid release json") ||
    msg.includes("404") ||
    msg.includes("not found") ||
    msg.includes("status code")
  ) {
    return "最新版の情報を取得できませんでした。時間をおいて再度お試しください。";
  }
  if (
    msg.includes("error sending request") ||
    msg.includes("dns") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("connect") ||
    msg.includes("network")
  ) {
    return "アップデートを確認できませんでした。ネットワーク接続を確認してください。";
  }
  const short = raw.length > 80 ? `${raw.slice(0, 80)}…` : raw;
  return short
    ? `アップデートを確認できませんでした（${short}）`
    : "アップデートを確認できませんでした。";
}
