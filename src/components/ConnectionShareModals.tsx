import React, { useEffect, useMemo, useRef, useState } from "react";
import { Download, FileUp, Folder, X } from "lucide-react";
import { api } from "../api";
import {
  applyImport,
  defaultExportFileName,
  planImport,
  type ImportAction,
  type ImportPlanRow,
  type ImportResult,
} from "../connectionShare";
import { folderOf, getFolderOrder, groupProfilesByFolder } from "../connectionFolders";
import type { ConnectionProfile } from "../types";
import { ProfileBadge } from "./ProfileBadge";

const engineLabel = (p: ConnectionProfile) =>
  p.engine === "mysql" ? "MySQL" : p.engine === "postgresql" ? "PostgreSQL" : "SQLite";

const endpointOf = (p: ConnectionProfile) =>
  p.engine === "sqlite"
    ? p.sqlitePath || ":memory:"
    : `${p.host}:${p.port || (p.engine === "postgresql" ? 5432 : 3306)}${p.database ? ` / ${p.database}` : ""}`;

/** 一覧の1行（色・環境タグ・名前・接続先） */
const ProfileSummary: React.FC<{ profile: ConnectionProfile; showFolder?: boolean }> = ({
  profile: p,
  showFolder,
}) => (
  <div className="share-row-main">
    <div className="share-row-top">
      <ProfileBadge profile={p} />
      <span className="share-row-name">{p.name || "(無題)"}</span>
      {showFolder && folderOf(p) && (
        <span className="share-tag share-folder-tag" title="フォルダ">
          <Folder size={10} /> {folderOf(p)}
        </span>
      )}
      {p.isReadOnly && <span className="share-tag">保護ロック</span>}
      {p.useSshTunnel && <span className="share-tag">SSH</span>}
    </div>
    <div className="share-row-sub">
      {engineLabel(p)} · {endpointOf(p)}
      {p.engine !== "sqlite" && p.username ? ` · ${p.username}` : ""}
    </div>
  </div>
);

/** 一部だけ選ばれているときに「－」を表示するチェックボックス */
const TriCheckbox: React.FC<{ checked: boolean; indeterminate: boolean; onChange: (v: boolean) => void }> = ({
  checked,
  indeterminate,
  onChange,
}) => {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return <input ref={ref} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />;
};

// ---------------------------------------------------------------- 書き出し

interface ExportProps {
  profiles: ConnectionProfile[];
  /** 最初にチェックしておく接続（省略時はすべて） */
  initialSelectedIds?: string[] | null;
  onClose: () => void;
  onToast: (msg: string) => void;
}

/** 接続設定を選んで .kiri ファイルに書き出すダイアログ */
export const ConnectionExportModal: React.FC<ExportProps> = ({
  profiles,
  initialSelectedIds,
  onClose,
  onToast,
}) => {
  const [checked, setChecked] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    const pre = initialSelectedIds?.filter((id) => profiles.some((p) => p.id === id));
    for (const p of profiles) init[p.id] = pre && pre.length > 0 ? pre.includes(p.id) : true;
    return init;
  });
  const [busy, setBusy] = useState(false);
  const selected = profiles.filter((p) => checked[p.id]);
  const allChecked = profiles.length > 0 && selected.length === profiles.length;
  const groups = useMemo(() => {
    const g = groupProfilesByFolder(profiles, getFolderOrder());
    return { folders: g.folders.filter((f) => f.profiles.length > 0), ungrouped: g.ungrouped };
  }, [profiles]);
  const setMany = (list: ConnectionProfile[], v: boolean) =>
    setChecked((prev) => {
      const next = { ...prev };
      for (const p of list) next[p.id] = v;
      return next;
    });
  const renderRow = (p: ConnectionProfile) => (
    <label key={p.id} className={`share-row ${checked[p.id] ? "checked" : ""}`}>
      <input
        type="checkbox"
        checked={!!checked[p.id]}
        onChange={(e) => setChecked((prev) => ({ ...prev, [p.id]: e.target.checked }))}
      />
      <ProfileSummary profile={p} />
    </label>
  );

  const handleExport = async () => {
    if (selected.length === 0) return;
    const path = await api.saveFileDialog(defaultExportFileName(selected), [
      { name: "KiriSQL 接続設定", extensions: ["kiri"] },
    ]);
    if (!path) return;
    setBusy(true);
    try {
      const n = await api.exportConnectionFile(path, selected);
      onToast(`接続設定 ${n} 件を書き出しました（パスワードは含まれません）: ${path.split(/[\\/]/).pop()}`);
      onClose();
    } catch (e) {
      onToast(`接続設定の書き出しエラー: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop share-backdrop">
      <div className="modal-card share-modal">
        <div className="modal-header">
          <h3>接続設定を書き出す (.kiri)</h3>
          <button className="icon-mini-btn" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="share-body">
          <div className="share-toolbar">
            <label className="share-check-all">
              <input
                type="checkbox"
                checked={allChecked}
                onChange={(e) => {
                  const next: Record<string, boolean> = {};
                  for (const p of profiles) next[p.id] = e.target.checked;
                  setChecked(next);
                }}
              />
              すべて選択
            </label>
            <span className="share-count">
              {selected.length} / {profiles.length} 件
            </span>
          </div>
          <div className="share-list">
            {profiles.length === 0 && <div className="share-empty">保存済みの接続がありません。</div>}
            {groups.folders.map((f) => {
              const n = f.profiles.filter((p) => checked[p.id]).length;
              return (
                <div key={`f:${f.name}`} className="share-folder">
                  <label className={`share-folder-row ${n > 0 ? "checked" : ""}`}>
                    <TriCheckbox
                      checked={n === f.profiles.length}
                      indeterminate={n > 0 && n < f.profiles.length}
                      onChange={(v) => setMany(f.profiles, v)}
                    />
                    <Folder size={13} className="folder-ico" />
                    <span className="share-folder-name">{f.name}</span>
                    <span className="share-count">
                      {n} / {f.profiles.length}
                    </span>
                  </label>
                  {f.profiles.map(renderRow)}
                </div>
              );
            })}
            {groups.ungrouped.map(renderRow)}
          </div>
          <p className="share-note">
            ホスト・ポート・DB名・ユーザー名・SSH踏み台・環境タグ・保護ロック・フォルダなどを書き出します。
            <strong>パスワードは含まれません。</strong>受け取った人は初回接続時に入力します。
          </p>
        </div>
        <div className="modal-footer">
          <button className="btn-secondary" disabled={busy} onClick={onClose}>
            キャンセル
          </button>
          <button className="btn-primary" disabled={busy || selected.length === 0} onClick={handleExport}>
            <Download size={13} /> 書き出す...
          </button>
        </div>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------- 読み込み

interface ImportProps {
  fileName: string;
  incoming: ConnectionProfile[];
  existing: ConnectionProfile[];
  onClose: () => void;
  onApply: (result: ImportResult) => Promise<void> | void;
}

const ACTION_LABEL: Record<ImportAction, string> = {
  add: "追加する",
  rename: "名前を変えて追加",
  overwrite: "既存を上書き",
  skip: "読み込まない",
};

/** .kiri ファイルの中身を確認し、既存の接続と名前が重なるものの扱いを選んで読み込むダイアログ */
export const ConnectionImportModal: React.FC<ImportProps> = ({
  fileName,
  incoming,
  existing,
  onClose,
  onApply,
}) => {
  const initialRows = useMemo(() => planImport(existing, incoming), [existing, incoming]);
  const [rows, setRows] = useState<ImportPlanRow[]>(initialRows);
  const [busy, setBusy] = useState(false);
  const activeCount = rows.filter((r) => r.action !== "skip").length;
  const conflictCount = rows.filter((r) => r.conflict).length;

  const setAction = (idx: number, action: ImportAction) =>
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, action } : r)));

  const handleImport = async () => {
    setBusy(true);
    try {
      await onApply(applyImport(existing, rows));
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop share-backdrop">
      <div className="modal-card share-modal share-import-modal">
        <div className="modal-header">
          <h3>接続設定を読み込む</h3>
          <button className="icon-mini-btn" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="share-body">
          <div className="share-toolbar">
            <span className="share-file" title={fileName}>
              <FileUp size={13} /> {fileName}
            </span>
            <span className="share-count">
              {incoming.length} 件{conflictCount > 0 ? `（うち ${conflictCount} 件は既存と重複）` : ""}
            </span>
          </div>
          <div className="share-list">
            {rows.map((r, idx) => (
              <div key={`${r.incoming.id}-${idx}`} className={`share-row ${r.action === "skip" ? "skipped" : ""}`}>
                <ProfileSummary profile={r.incoming} showFolder />
                <div className="share-row-side">
                  <select
                    value={r.action}
                    disabled={busy}
                    onChange={(e) => setAction(idx, e.target.value as ImportAction)}
                  >
                    {(r.conflict ? (["rename", "overwrite", "skip"] as const) : (["add", "skip"] as const)).map(
                      (a) => (
                        <option key={a} value={a}>
                          {ACTION_LABEL[a]}
                        </option>
                      )
                    )}
                  </select>
                  {r.conflict && (
                    <span className="share-conflict">
                      {r.identical
                        ? "同じ設定の接続があります"
                        : r.conflict.id === r.incoming.id
                        ? `「${r.conflict.name}」と同じ接続です`
                        : `「${r.conflict.name}」と名前が重なります`}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
          <p className="share-note">
            パスワードはファイルに含まれないため、追加した接続は初回接続時にパスワードを尋ねます。
            上書きした接続は、手元に保存してあるパスワードをそのまま使います。
          </p>
        </div>
        <div className="modal-footer">
          <button className="btn-secondary" disabled={busy} onClick={onClose}>
            キャンセル
          </button>
          <button className="btn-primary" disabled={busy || activeCount === 0} onClick={handleImport}>
            {activeCount} 件を読み込む
          </button>
        </div>
      </div>
    </div>
  );
};
