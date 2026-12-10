/**
 * F9 整形を「選択範囲だけ」に効かせるための置き換え計算。
 * CodeMirror に依存しない純粋関数にしてある。
 */

export interface FormatChange {
  from: number;
  to: number;
  insert: string;
}

/**
 * doc の [from, to) を format で整形した置き換えを返す。変化しない場合は null。
 *
 * - 範囲が空なら全文を整形する（従来どおり）。
 * - 選択範囲の前後の空白・改行はそのまま残す（formatBasicSql は前後を trim するため）。
 * - 選択範囲が行の途中（字下げの直後）から始まるときは、整形で増えた 2 行目以降にも
 *   その字下げを付けて、まわりの SQL と段がそろうようにする。
 */
export function computeFormatChange(
  doc: string,
  from: number,
  to: number,
  format: (sql: string) => string
): FormatChange | null {
  if (to <= from) {
    const formatted = format(doc);
    return formatted === doc ? null : { from: 0, to: doc.length, insert: formatted };
  }
  const selected = doc.slice(from, to);
  const lead = selected.match(/^\s*/)?.[0] ?? "";
  const trail = selected.slice(lead.length).match(/\s*$/)?.[0] ?? "";
  const body = selected.slice(lead.length, selected.length - trail.length);
  if (!body) return null;

  // 本体の先頭がある行の、行頭から本体までが空白だけならそれを字下げとみなす
  const bodyStart = from + lead.length;
  const lineStart = doc.lastIndexOf("\n", bodyStart - 1) + 1;
  const before = doc.slice(lineStart, bodyStart);
  const baseIndent = /^[ \t]*$/.test(before) ? before : "";

  let formatted = format(body);
  if (baseIndent) formatted = formatted.replace(/\n/g, `\n${baseIndent}`);
  const insert = lead + formatted + trail;
  return insert === selected ? null : { from, to, insert };
}
