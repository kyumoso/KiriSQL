import type { ConnectionProfile } from "./types";

/**
 * 接続設定ファイル (.kiri) の読み込みで、既存の接続とどう合わせるかを決めるロジック。
 * 画面に依存しない純粋関数だけを置く。
 */

/** 読み込む接続1件ごとの扱い */
export type ImportAction = "add" | "rename" | "overwrite" | "skip";

export interface ImportPlanRow {
  incoming: ConnectionProfile;
  /** 同じID、または同じ名前の既存の接続（なければ null） */
  conflict: ConnectionProfile | null;
  /** 既存の接続と設定がまったく同じ（パスワード以外） */
  identical: boolean;
  action: ImportAction;
}

export interface ImportResult {
  merged: ConnectionProfile[];
  added: number;
  overwritten: number;
  skipped: number;
}

/** 共有ファイルに載る項目（パスワード関連と id 以外）が同じか。フォルダは並べ方なので比べない */
export function sameSharedSettings(a: ConnectionProfile, b: ConnectionProfile): boolean {
  return (
    a.name === b.name &&
    a.engine === b.engine &&
    a.host === b.host &&
    a.port === b.port &&
    a.database === b.database &&
    a.username === b.username &&
    a.sqlitePath === b.sqlitePath &&
    a.isReadOnly === b.isReadOnly &&
    a.environment === b.environment &&
    a.colorTag === b.colorTag &&
    a.useSshTunnel === b.useSshTunnel &&
    a.sshHost === b.sshHost &&
    a.sshPort === b.sshPort &&
    a.sshUser === b.sshUser &&
    a.sshIdentityFile === b.sshIdentityFile &&
    (a.allowTlsFallback !== false) === (b.allowTlsFallback !== false) &&
    (a.tlsMode ?? "noVerify") === (b.tlsMode ?? "noVerify") &&
    (a.tlsCaFile ?? "") === (b.tlsCaFile ?? "")
  );
}

/**
 * 既存の接続と突き合わせて、各接続の初期の扱いを決める。
 * - 衝突なし → 追加
 * - 同じID か 同じ名前 があり、設定も同じ → スキップ（同じファイルを2回読んだ場合など）
 * - 同じID か 同じ名前 があり、設定が違う → 名前を変えて追加（既存を勝手に書き換えない）
 */
export function planImport(existing: ConnectionProfile[], incoming: ConnectionProfile[]): ImportPlanRow[] {
  return incoming.map((inc) => {
    const conflict =
      existing.find((e) => e.id === inc.id) ?? existing.find((e) => e.name.trim() === inc.name.trim()) ?? null;
    const identical = !!conflict && sameSharedSettings(conflict, inc);
    const action: ImportAction = !conflict ? "add" : identical ? "skip" : "rename";
    return { incoming: inc, conflict, identical, action };
  });
}

/** 「名前 (2)」「名前 (3)」… の中で、まだ使われていない名前を返す */
export function uniqueName(base: string, taken: Set<string>): string {
  const trimmed = base.trim();
  if (!taken.has(trimmed)) return trimmed;
  const stem = trimmed.replace(/ \(\d+\)$/, "");
  for (let n = 2; ; n++) {
    const candidate = `${stem} (${n})`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** 決めた扱いに従って既存の一覧に読み込んだ接続を反映する（元の配列は変更しない） */
export function applyImport(
  existing: ConnectionProfile[],
  rows: ImportPlanRow[],
  newId: () => string = () => crypto.randomUUID()
): ImportResult {
  const merged = [...existing];
  const usedIds = new Set(merged.map((p) => p.id));
  const usedNames = new Set(merged.map((p) => p.name.trim()));
  let added = 0;
  let overwritten = 0;
  let skipped = 0;

  for (const row of rows) {
    const inc = row.incoming;
    if (row.action === "skip") {
      skipped++;
      continue;
    }
    if (row.action === "overwrite" && row.conflict) {
      const idx = merged.findIndex((p) => p.id === row.conflict!.id);
      if (idx >= 0) {
        const cur = merged[idx];
        usedNames.delete(cur.name.trim());
        // 接続のID・パスワード（と保存設定）は手元のものを残す
        merged[idx] = {
          ...inc,
          id: cur.id,
          password: cur.password,
          savePassword: cur.savePassword,
        };
        usedNames.add(inc.name.trim());
        overwritten++;
        continue;
      }
    }
    // 追加（または名前を変えて追加）
    const id = usedIds.has(inc.id) ? newId() : inc.id;
    const name = uniqueName(inc.name, usedNames);
    merged.push({ ...inc, id, name, password: "", savePassword: false });
    usedIds.add(id);
    usedNames.add(name);
    added++;
  }

  return { merged, added, overwritten, skipped };
}

/** 書き出しファイル名の初期値 */
export function defaultExportFileName(selected: ConnectionProfile[]): string {
  // 複数の接続が全部同じフォルダなら、フォルダ名をファイル名にする
  const folders = new Set(selected.map((p) => (p.folder ?? "").trim()));
  const onlyFolder = selected.length > 1 && folders.size === 1 ? [...folders][0] : "";
  const base =
    selected.length === 1
      ? selected[0].name.trim() || "接続設定"
      : onlyFolder || `KiriSQL接続設定_${selected.length}件`;
  // ファイル名に使えない文字を置き換える
  return `${base.replace(/[\\/:*?"<>|]/g, "_")}.kiri`;
}
