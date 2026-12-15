import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Copy, RefreshCw, Search, ShieldCheck, User, Users, X } from "lucide-react";
import { api } from "../api";
import { ProfileBadge } from "./ProfileBadge";
import type { ConnectionProfile, DbGrant, DbPrivilegeList, DbUser } from "../types";

interface Props {
  profile: ConnectionProfile;
  onToast: (msg: string) => void;
  onClose: () => void;
}

const LEVEL_LABEL: Record<string, string> = {
  GLOBAL: "サーバー全体",
  DATABASE: "データベース",
  SCHEMA: "スキーマ",
  TABLE: "テーブル",
  VIEW: "ビュー",
  SEQUENCE: "シーケンス",
  COLUMN: "列",
};

/** 一覧で一度に描く権限行の上限 */
const RENDER_LIMIT = 3_000;

const userLabel = (u: DbUser) => (u.host ? `${u.name}@${u.host}` : u.name);

/** ユーザー（ロール）と、それぞれの権限を一覧で見る（変更はしない） */
export const PrivilegesModal: React.FC<Props> = ({ profile, onToast, onClose }) => {
  const isPg = profile.engine === "postgresql";
  const [data, setData] = useState<DbPrivilegeList | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 選んだユーザーの表示名（null = すべて） */
  const [selected, setSelected] = useState<string | null>(null);
  const [userFilter, setUserFilter] = useState("");
  const [objFilter, setObjFilter] = useState("");
  const [hideOwner, setHideOwner] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api.listDbPrivileges(profile.id));
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [profile.id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const grantCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const g of data?.grants ?? []) m.set(g.grantee, (m.get(g.grantee) ?? 0) + 1);
    return m;
  }, [data]);

  const users = useMemo(() => {
    const q = userFilter.trim().toLowerCase();
    const list = data?.users ?? [];
    // 権限はあるが一覧に無い名前（PUBLIC など）も選べるようにする
    const known = new Set(list.map(userLabel));
    const extra: DbUser[] = [...grantCount.keys()]
      .filter((g) => !known.has(g))
      .map((g) => ({ name: g, host: null, attributes: g === "PUBLIC" ? ["全員"] : [], memberOf: [] }));
    return [...list, ...extra].filter((u) => !q || userLabel(u).toLowerCase().includes(q));
  }, [data, userFilter, grantCount]);

  const selectedUser = users.find((u) => userLabel(u) === selected) ?? null;

  const grants = useMemo(() => {
    const q = objFilter.trim().toLowerCase();
    return (data?.grants ?? []).filter((g) => {
      if (selected && g.grantee !== selected) return false;
      if (hideOwner && g.privileges.length === 1 && g.privileges[0] === "OWNER") return false;
      if (!q) return true;
      return (
        g.object.toLowerCase().includes(q) ||
        g.privileges.some((p) => p.toLowerCase().includes(q)) ||
        (!selected && g.grantee.toLowerCase().includes(q))
      );
    });
  }, [data, selected, objFilter, hideOwner]);

  const copyTsv = () => {
    const head = ["ユーザー", "種類", "対象", "権限", "GRANT可"];
    const lines = [head.join("\t")].concat(
      grants.map((g) =>
        [g.grantee, LEVEL_LABEL[g.level] ?? g.level, g.object, g.privileges.join(", "), g.grantable ? "YES" : ""].join("\t")
      )
    );
    navigator.clipboard.writeText(lines.join("\n")).catch(() => {});
    onToast(`権限 ${grants.length} 件をコピーしました（Excel に貼り付けできます）`);
  };

  const renderGrant = (g: DbGrant, i: number) => (
    <tr key={i}>
      {!selected && <td className="priv-grantee">{g.grantee}</td>}
      <td>
        <span className={`priv-level lv-${g.level.toLowerCase()}`}>{LEVEL_LABEL[g.level] ?? g.level}</span>
      </td>
      <td className="priv-object" title={g.object}>
        {g.object || (g.level === "GLOBAL" ? "*.*" : "")}
      </td>
      <td className="priv-privs">
        {g.privileges.map((p) => (
          <span key={p} className={`priv-chip ${p === "OWNER" || p === "ALL PRIVILEGES" ? "strong" : ""}`}>
            {p}
          </span>
        ))}
      </td>
      <td className="priv-grantable">{g.grantable ? "✓" : ""}</td>
    </tr>
  );

  return (
    <div className="modal-backdrop">
      <div className="modal-card process-modal privileges-modal">
        <div className="modal-header">
          <h3 className="proc-title">
            <ShieldCheck size={16} /> ユーザーと権限 — {profile.name} <ProfileBadge profile={profile} />
          </h3>
          <button className="icon-mini-btn" onClick={onClose} title="閉じる (Esc)">
            <X size={16} />
          </button>
        </div>

        <div className="conv-toolbar proc-toolbar">
          <button className="mini-pill" disabled={loading} onClick={() => void reload()} title="再読み込み">
            <RefreshCw size={12} className={loading ? "spin" : ""} /> 再読込
          </button>
          <div className="priv-search">
            <Search size={12} />
            <input
              value={objFilter}
              placeholder="対象・権限で絞り込み"
              onChange={(e) => setObjFilter(e.target.value)}
              spellCheck={false}
            />
          </div>
          {isPg && (
            <label className="proc-check" title="所有者であることだけを示す行を隠します">
              <input type="checkbox" checked={hideOwner} onChange={(e) => setHideOwner(e.target.checked)} />
              所有者の行を隠す
            </label>
          )}
          <span className="proc-count">見るだけの画面です（権限は変更しません）</span>
          <button className="mini-pill" onClick={copyTsv} disabled={grants.length === 0} title="表示中の権限をタブ区切りでコピー">
            <Copy size={12} /> コピー
          </button>
        </div>

        {error && <div className="proc-error">{error}</div>}
        {data && data.notes.length > 0 && (
          <div className="proc-lock-banner">
            {data.notes.map((n) => (
              <span key={n}>{n}</span>
            ))}
          </div>
        )}

        <div className="priv-body">
          <div className="priv-users">
            <div className="priv-search priv-user-filter">
              <Search size={12} />
              <input
                value={userFilter}
                placeholder={isPg ? "ロールを検索" : "ユーザーを検索"}
                onChange={(e) => setUserFilter(e.target.value)}
                spellCheck={false}
              />
            </div>
            <div className="priv-user-list">
              <div className={`priv-user ${selected === null ? "selected" : ""}`} onClick={() => setSelected(null)}>
                <Users size={13} />
                <span className="priv-user-name">すべて</span>
                <span className="priv-user-count">{data?.grants.length ?? 0}</span>
              </div>
              {users.map((u) => {
                const label = userLabel(u);
                return (
                  <div
                    key={label}
                    className={`priv-user ${selected === label ? "selected" : ""}`}
                    onClick={() => setSelected(label)}
                    title={[label, ...u.attributes, u.memberOf.length ? `所属: ${u.memberOf.join(", ")}` : ""]
                      .filter(Boolean)
                      .join("\n")}
                  >
                    <User size={13} />
                    <span className="priv-user-name">
                      {u.name}
                      {u.host && <span className="priv-user-host">@{u.host}</span>}
                    </span>
                    <span className="priv-user-count">{grantCount.get(label) ?? 0}</span>
                    {u.attributes.length > 0 && (
                      <span className="priv-user-attrs">
                        {u.attributes.map((a) => (
                          <span key={a} className={`priv-attr ${/SUPER/.test(a) ? "warn" : ""}`}>
                            {a}
                          </span>
                        ))}
                      </span>
                    )}
                  </div>
                );
              })}
              {data && users.length === 0 && <div className="tree-note">該当するユーザーはありません</div>}
            </div>
          </div>

          <div className="priv-grants">
            {selectedUser && (selectedUser.memberOf.length > 0 || selectedUser.attributes.length > 0) && (
              <div className="priv-user-summary">
                <strong>{userLabel(selectedUser)}</strong>
                {selectedUser.attributes.map((a) => (
                  <span key={a} className={`priv-attr ${/SUPER/.test(a) ? "warn" : ""}`}>
                    {a}
                  </span>
                ))}
                {selectedUser.memberOf.length > 0 && (
                  <span className="priv-member">所属ロール: {selectedUser.memberOf.join(", ")}（そのロールの権限も使えます）</span>
                )}
              </div>
            )}
            <div className="grid-scroll">
              <table className="kiri-grid priv-grid">
                <thead>
                  <tr>
                    {!selected && <th>ユーザー</th>}
                    <th>種類</th>
                    <th>対象</th>
                    <th>権限</th>
                    <th title="WITH GRANT OPTION（他のユーザーに権限を渡せる）">GRANT可</th>
                  </tr>
                </thead>
                <tbody>
                  {grants.length === 0 ? (
                    <tr>
                      <td colSpan={selected ? 4 : 5} className="proc-empty">
                        {loading && !data ? "読み込み中…" : "表示する権限はありません。"}
                      </td>
                    </tr>
                  ) : (
                    grants.slice(0, RENDER_LIMIT).map(renderGrant)
                  )}
                </tbody>
              </table>
              {grants.length > RENDER_LIMIT && (
                <div className="tree-note">
                  先頭 {RENDER_LIMIT.toLocaleString("ja-JP")} 件を表示しています（全 {grants.length.toLocaleString("ja-JP")} 件。絞り込みで探せます）
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
