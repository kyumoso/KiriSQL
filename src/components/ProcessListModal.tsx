import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, FilePlus, Lock, OctagonX, RefreshCw, Unplug, X } from "lucide-react";
import { api } from "../api";
import { ProfileBadge } from "./ProfileBadge";
import type { ConnectionProfile, ServerProcess } from "../types";

interface ProcessListModalProps {
  profile: ConnectionProfile;
  /** 保護ロック中は停止ボタンを出さない（バックエンドでも拒否する） */
  isReadOnly: boolean;
  /** タブID → タブ名（このアプリのタブ接続を見分けるため） */
  tabTitles: Record<string, string>;
  onOpenSql: (sql: string) => void;
  onClose: () => void;
}

const AUTO_REFRESH_MS = 2000;
/** この秒数以上動いているクエリは色を付けて目立たせる */
const LONG_RUNNING_SEC = 30;

/** 経過秒を「1時間02分」「3分04秒」「12秒」の形にする */
export function formatElapsed(sec: number | null | undefined): string {
  if (sec == null || sec < 0) return "";
  if (sec < 60) return `${sec}秒`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}分${String(sec % 60).padStart(2, "0")}秒`;
  const h = Math.floor(m / 60);
  return `${h}時間${String(m % 60).padStart(2, "0")}分`;
}

/** 実行中のクエリ（MySQL: PROCESSLIST / PostgreSQL: pg_stat_activity）を一覧し、停止する */
export const ProcessListModal: React.FC<ProcessListModalProps> = ({
  profile,
  isReadOnly,
  tabTitles,
  onOpenSql,
  onClose,
}) => {
  const isPg = profile.engine === "postgresql";
  const [processes, setProcesses] = useState<ServerProcess[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [hideIdle, setHideIdle] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [filter, setFilter] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [killingId, setKillingId] = useState<number | null>(null);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const inFlight = useRef(false);

  const reload = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      const res = await api.listServerProcesses(profile.id);
      setProcesses(res.processes);
      setError(null);
      setLoadedAt(new Date());
    } catch (e) {
      setError(String(e));
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [profile.id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!autoRefresh) return;
    const t = window.setInterval(() => void reload(), AUTO_REFRESH_MS);
    return () => window.clearInterval(t);
  }, [autoRefresh, reload]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return processes.filter((p) => {
      if (hideIdle && p.isIdle && !p.tabId) return false;
      if (!q) return true;
      return [String(p.id), p.user, p.host, p.database ?? "", p.command, p.state ?? "", p.query ?? "", p.application ?? ""]
        .some((v) => v.toLowerCase().includes(q));
    });
  }, [processes, hideIdle, filter]);

  const selected = processes.find((p) => p.id === selectedId) ?? null;
  const idleHidden = processes.length - processes.filter((p) => !(p.isIdle && !p.tabId)).length;

  const kill = async (p: ServerProcess, terminate: boolean) => {
    const label = isPg ? `PID ${p.id}` : `ID ${p.id}`;
    const action = terminate ? "接続を切断" : "実行中のクエリを停止";
    const owner = p.tabId ? `\n（このアプリのタブ「${tabTitles[p.tabId] ?? "閉じたタブ"}」の接続です）` : "";
    const prodWarn = profile.environment === "prod" ? "【本番】" : "";
    const preview = p.query ? `\n\n${p.query.slice(0, 300)}${p.query.length > 300 ? "…" : ""}` : "";
    const note = terminate
      ? "\n\n接続ごと切断します。トランザクション中なら未コミットの変更はロールバックされます。"
      : "\n\n更新系のSQLは止めた時点までの変更がロールバックされます。";
    if (!window.confirm(`${prodWarn}${profile.name} の ${label} の${action}しますか？${owner}${preview}${note}`)) return;
    setKillingId(p.id);
    try {
      const msg = await api.killServerProcess(profile.id, p.id, terminate);
      setStatus(msg);
      await reload();
    } catch (e) {
      setStatus(String(e));
    } finally {
      setKillingId(null);
    }
  };

  const ownerLabel = (p: ServerProcess) => {
    if (p.isSelf) return <span className="proc-tag self">この一覧</span>;
    if (p.tabId) return <span className="proc-tag app">{tabTitles[p.tabId] ?? "閉じたタブ"}</span>;
    return null;
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card process-modal">
        <div className="modal-header">
          <h3 className="proc-title">
            実行中のクエリ — {profile.name} <ProfileBadge profile={profile} />
          </h3>
          <button className="icon-mini-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="conv-toolbar proc-toolbar">
          <button className="mini-pill" disabled={loading} onClick={() => void reload()} title="再読み込み">
            <RefreshCw size={12} className={loading ? "spin" : ""} /> 再読込
          </button>
          <label className="proc-check">
            <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
            自動更新 (2秒)
          </label>
          <label className="proc-check">
            <input type="checkbox" checked={hideIdle} onChange={(e) => setHideIdle(e.target.checked)} />
            待機中の接続を隠す{hideIdle && idleHidden > 0 ? ` (${idleHidden})` : ""}
          </label>
          <input
            className="proc-filter"
            placeholder="絞り込み (ユーザー / DB / SQL …)"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <span className="proc-count">
            {visible.length} / {processes.length} 件
            {loadedAt ? ` · ${loadedAt.toLocaleTimeString()}` : ""}
          </span>
        </div>

        {isReadOnly && (
          <div className="proc-lock-banner">
            <Lock size={13} /> 保護ロック中のため、一覧の表示のみです（停止するには保護ロックを解除してください）。
          </div>
        )}
        {error && <div className="proc-error">{error}</div>}

        <div className="grid-scroll proc-grid-wrap">
          <table className="kiri-grid proc-grid">
            <thead>
              <tr>
                <th className="th-phys">{isPg ? "PID" : "ID"}</th>
                <th className="th-phys">ユーザー</th>
                <th className="th-phys">ホスト</th>
                <th className="th-phys">DB</th>
                <th className="th-phys">{isPg ? "状態" : "コマンド"}</th>
                <th className="th-phys">経過</th>
                <th className="th-phys">{isPg ? "待機" : "ステート"}</th>
                <th className="th-phys proc-sql-col">SQL</th>
                {!isReadOnly && <th className="th-phys">停止</th>}
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 ? (
                <tr>
                  <td colSpan={isReadOnly ? 8 : 9} className="proc-empty">
                    {loading && processes.length === 0 ? "読み込み中…" : "表示する接続はありません。"}
                  </td>
                </tr>
              ) : (
                visible.map((p) => {
                  const long = !p.isIdle && (p.timeSec ?? 0) >= LONG_RUNNING_SEC && !!p.query;
                  return (
                    <tr
                      key={p.id}
                      className={`proc-row ${p.id === selectedId ? "selected" : ""} ${p.isIdle ? "idle" : ""} ${long ? "long" : ""}`}
                      onClick={() => setSelectedId(p.id)}
                    >
                      <td className="num">{p.id}</td>
                      <td>{p.user}</td>
                      <td>{p.host}</td>
                      <td>{p.database ?? ""}</td>
                      <td>{p.command}</td>
                      <td className="num">{formatElapsed(p.timeSec)}</td>
                      <td>{p.state ?? ""}</td>
                      <td className="proc-sql-cell" title={p.query ?? ""}>
                        {ownerLabel(p)}
                        {p.query ? p.query.replace(/\s+/g, " ") : ""}
                      </td>
                      {!isReadOnly && (
                        <td className="proc-actions">
                          {!p.isSelf && (
                            <div className="proc-action-btns">
                              <button
                                className="mini-pill"
                                title="実行中のSQLだけ止める（接続は残す）"
                                disabled={killingId !== null || p.isIdle}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void kill(p, false);
                                }}
                              >
                                <OctagonX size={12} /> クエリ停止
                              </button>
                              <button
                                className="mini-pill danger"
                                title="接続ごと切断する"
                                disabled={killingId !== null}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void kill(p, true);
                                }}
                              >
                                <Unplug size={12} /> 切断
                              </button>
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="proc-detail">
          <div className="conv-pane-hdr">
            <span>
              {selected
                ? `${isPg ? "PID" : "ID"} ${selected.id} の SQL${selected.application ? `（${selected.application}）` : ""}`
                : "行を選ぶと SQL 全文を表示します"}
            </span>
            <div className="conv-pane-btns">
              <button
                className="mini-pill"
                disabled={!selected?.query}
                onClick={() => {
                  if (!selected?.query) return;
                  void navigator.clipboard.writeText(selected.query);
                  setStatus("SQL をコピーしました。");
                }}
              >
                <Copy size={12} /> コピー
              </button>
              <button
                className="mini-pill"
                disabled={!selected?.query}
                onClick={() => selected?.query && onOpenSql(selected.query)}
              >
                <FilePlus size={12} /> 新規タブで開く
              </button>
            </div>
          </div>
          <pre className="proc-detail-sql">{selected?.query ?? ""}</pre>
        </div>

        <div className="modal-footer space-between">
          <span className="conv-status">{status}</span>
          <button className="btn-secondary" onClick={onClose}>
            閉じる
          </button>
        </div>
      </div>
    </div>
  );
};
