import type React from "react";
import { useEffect } from "react";
import { Braces, Hash, ListOrdered, Loader2, SquareFunction } from "lucide-react";
import { api } from "../../api";
import type { RoutineMeta } from "../../types";

export interface RoutineCacheEntry {
  loading: boolean;
  items: RoutineMeta[];
  error: string | null;
}

interface Props {
  profileId: string;
  schema: string;
  /** 絞り込み中のトークン（空なら絞り込みなし） */
  filterTokens: string[];
  expanded: (key: string) => boolean;
  toggleNode: (key: string) => void;
  cache: RoutineCacheEntry | undefined;
  setCache: (entry: RoutineCacheEntry) => void;
  selectedKey: string | null;
  onSelect: (key: string, routine: RoutineMeta) => void;
  onOpen: (routine: RoutineMeta) => void;
  Caret: (p: { expanded: boolean }) => React.ReactElement;
}

export const routineKey = (r: RoutineMeta) => `${r.kind}:${r.schema}.${r.name}(${r.arguments ?? ""})`;

/** 一覧の 2 列目に出す補足（PostgreSQL は引数、関数は戻り値の型、無ければコメント） */
function routineDetail(r: RoutineMeta): string {
  const parts: string[] = [];
  if (r.kind !== "SEQUENCE" && r.arguments !== null) parts.push(`(${r.arguments})`);
  if (r.returns) parts.push(`→ ${r.returns}`);
  if (parts.length === 0 && r.comment) parts.push(r.comment);
  return parts.join(" ");
}

function matches(r: RoutineMeta, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const hay = `${r.schema}.${r.name} ${r.comment ?? ""}`.toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

/** スキーマの下に出す「ストアド・関数」「シーケンス」フォルダ。開いたときに初めて読み込む */
export function RoutineFolders({
  profileId,
  schema,
  filterTokens,
  expanded,
  toggleNode,
  cache,
  setCache,
  selectedKey,
  onSelect,
  onOpen,
  Caret,
}: Props) {
  const rtnKey = `rtn:${profileId}:${schema}`;
  const seqKey = `seq:${profileId}:${schema}`;
  const filtering = filterTokens.length > 0;
  const rtnOpen = expanded(rtnKey);
  const seqOpen = expanded(seqKey);
  // 絞り込みでは読み込まない（スキーマが多いと全部に問い合わせてしまうため）。読み込み済みの分だけ絞り込む
  const need = !cache && (rtnOpen || seqOpen);

  useEffect(() => {
    if (!need) return;
    // 読み込み中の印を付けると need が false になるので、ここでは後始末（中断）をしない
    setCache({ loading: true, items: [], error: null });
    api
      .listRoutines(profileId, schema)
      .then((items) => setCache({ loading: false, items, error: null }))
      .catch((e) => setCache({ loading: false, items: [], error: String(e) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [need, profileId, schema]);

  const all = (cache?.items ?? []).filter((r) => matches(r, filterTokens));
  const routines = all.filter((r) => r.kind !== "SEQUENCE");
  const sequences = all.filter((r) => r.kind === "SEQUENCE");
  const count = (n: number) => (cache && !cache.loading ? `(${n})` : "");

  const renderRow = (r: RoutineMeta) => {
    const key = routineKey(r);
    const detail = routineDetail(r);
    const Icon = r.kind === "PROCEDURE" ? Braces : r.kind === "SEQUENCE" ? Hash : SquareFunction;
    return (
      <div
        key={key}
        className={`tree-table-row ${selectedKey === key ? "selected" : ""}`}
        title={`${r.kind === "PROCEDURE" ? "プロシージャ" : r.kind === "SEQUENCE" ? "シーケンス" : "関数"} ${r.schema}.${r.name}${
          detail ? " " + detail : ""
        }\nクリックで定義を表示 / ダブルクリックで新しいタブに開く`}
        onClick={() => onSelect(key, r)}
        onDoubleClick={() => onOpen(r)}
      >
        <Icon size={12} className={r.kind === "PROCEDURE" ? "ico-purple" : r.kind === "SEQUENCE" ? "ico-teal" : "ico-blue"} />
        <span className="tbl-phys">{r.name}</span>
        {detail && <span className="tbl-logic routine-detail">{detail}</span>}
      </div>
    );
  };

  const status = (empty: string) =>
    cache?.loading ? (
      <div className="tree-note">
        <Loader2 size={11} className="tree-spin" /> 読み込み中...
      </div>
    ) : cache?.error ? (
      <div className="tree-note error" title={cache.error}>
        {cache.error}
      </div>
    ) : (
      <div className="tree-note">{empty}</div>
    );

  // 絞り込み中は、一致するものが無いフォルダを出さない
  const showRtn = !filtering || (!!cache && routines.length > 0);
  const showSeq = !filtering || (!!cache && sequences.length > 0);

  return (
    <>
      {showRtn && (
        <>
          <div className="tree-schema-row" onClick={() => toggleNode(rtnKey)}>
            <span className="tree-caret">
              <Caret expanded={filtering || rtnOpen} />
            </span>
            <SquareFunction size={12} className="ico-purple" />
            <span>ストアド・関数 {count(routines.length)}</span>
          </div>
          {(filtering || rtnOpen) && (
            <div className="tree-table-list">
              {routines.length > 0 ? routines.map(renderRow) : status("ストアド・関数はありません")}
            </div>
          )}
        </>
      )}
      {showSeq && (
        <>
          <div className="tree-schema-row" onClick={() => toggleNode(seqKey)}>
            <span className="tree-caret">
              <Caret expanded={filtering || seqOpen} />
            </span>
            <ListOrdered size={12} className="ico-teal" />
            <span>シーケンス {count(sequences.length)}</span>
          </div>
          {(filtering || seqOpen) && (
            <div className="tree-table-list">
              {sequences.length > 0 ? sequences.map(renderRow) : status("シーケンスはありません")}
            </div>
          )}
        </>
      )}
    </>
  );
}
