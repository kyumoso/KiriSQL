import { BookOpen, Database, FolderOpen, Plus, Search, Terminal } from "lucide-react";
import { useMemo, useState } from "react";
import { loadRecentConnectionIds, sortByRecent } from "../../recentConnections";
import type { ConnectionProfile } from "../../types";
import { ProfileBadge } from "../ProfileBadge";

interface Props {
  profiles: ConnectionProfile[];
  onConnect: (p: ConnectionProfile) => void;
  onOpenConnections: () => void;
  onOpenSql: () => void;
  onOpenHelp: () => void;
}

const MAX_SHOWN = 8;

function describe(p: ConnectionProfile): string {
  if (p.engine === "sqlite") return `SQLite · ${p.sqlitePath || "(ファイル未指定)"}`;
  const engine = p.engine === "postgresql" ? "PostgreSQL" : "MySQL";
  const db = p.database ? ` / ${p.database}` : "";
  return `${engine} · ${p.host || "localhost"}${db}`;
}

/** どこにも接続していないときに結果欄の場所に出すスタート画面 */
export function StartPanel({ profiles, onConnect, onOpenConnections, onOpenSql, onOpenHelp }: Props) {
  const [recent] = useState(loadRecentConnectionIds);
  const [q, setQ] = useState("");
  const list = useMemo(() => {
    const sorted = sortByRecent(profiles, recent);
    const needle = q.trim().toLowerCase();
    const hit = needle
      ? sorted.filter((p) => `${p.name} ${p.host} ${p.database} ${p.folder ?? ""}`.toLowerCase().includes(needle))
      : sorted;
    return hit.slice(0, MAX_SHOWN);
  }, [profiles, recent, q]);
  const recentSet = new Set(recent);

  return (
    <div className="start-panel">
      <div className="start-inner">
        <div className="start-head">
          <div className="start-title">接続して始めましょう</div>
          <div className="start-sub">接続先をクリックすると接続して、このタブで SQL を実行できます。</div>
        </div>

        {profiles.length === 0 ? (
          <div className="start-empty">
            <Database size={22} className="ico-blue" />
            <div>まだ接続先がありません。</div>
            <button className="btn-primary" onClick={onOpenConnections}>
              <Plus size={13} /> 接続先を追加
            </button>
          </div>
        ) : (
          <>
            <div className="start-list-head">
              <span>{recent.length ? "最近使った接続" : "接続先"}</span>
              {profiles.length > MAX_SHOWN && (
                <label className="start-search">
                  <Search size={12} />
                  <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="接続名・ホストで絞り込み" />
                </label>
              )}
            </div>
            <div className="start-list">
              {list.map((p) => (
                <button key={p.id} className="start-conn" onClick={() => onConnect(p)} title={`${p.name} に接続`}>
                  <ProfileBadge profile={p} />
                  <span className="start-conn-name">{p.name}</span>
                  {p.folder && <span className="start-conn-folder">{p.folder}</span>}
                  <span className="start-conn-desc">{describe(p)}</span>
                  {recentSet.has(p.id) && <span className="start-conn-recent">最近</span>}
                  <span className="start-conn-go">接続</span>
                </button>
              ))}
              {list.length === 0 && <div className="start-none">一致する接続先がありません</div>}
            </div>
          </>
        )}

        <div className="start-actions">
          <button className="start-action" onClick={onOpenConnections}>
            <Database size={14} className="ico-blue" />
            <span>接続先の追加・編集</span>
            <kbd>⌘K</kbd>
          </button>
          <button className="start-action" onClick={onOpenSql}>
            <FolderOpen size={14} className="ico-amber" />
            <span>SQLファイルを開く</span>
            <kbd>⌘O</kbd>
          </button>
          <button className="start-action" onClick={onOpenHelp}>
            <BookOpen size={14} className="ico-teal" />
            <span>操作ガイド</span>
            <kbd>F1</kbd>
          </button>
        </div>
        <div className="start-tip">
          <Terminal size={12} /> 接続後は <kbd>⌘Return</kbd> / <kbd>F5</kbd> で実行、<kbd>⌘P</kbd> でテーブル検索
        </div>
      </div>
    </div>
  );
}
