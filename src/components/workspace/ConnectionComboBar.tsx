import { Fragment } from "react";
import { ChevronDown, Database, Folder, Plus } from "lucide-react";
import { groupProfilesByFolder, useFolderView } from "../../connectionFolders";
import { useConnections } from "../../context/ConnectionsContext";
import { resolveProfileAccent, type ConnectionProfile, type SchemaSnapshot } from "../../types";
import { ConnectionStatusPill, engineLabel, statusDotClass } from "./ConnectionStatusPill";
import { ProfileBadge } from "../ProfileBadge";
import { useEnvColors } from "../../context/EnvColorsContext";

interface Props {
  activeProfile: ConnectionProfile | null;
  activeSession: SchemaSnapshot | null;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  /** プルダウンで接続先が選ばれたとき */
  onPickProfile: (profile: ConnectionProfile) => void;
  onOpenConnections: () => void;
}

/** SQLタブ上部の「接続先」コンボボックス */
export function ConnectionComboBar({
  activeProfile,
  activeSession,
  open,
  onToggle,
  onClose,
  onPickProfile,
  onOpenConnections,
}: Props) {
  const envColors = useEnvColors();
  const { profiles, sessions, connectingIds } = useConnections();
  const activeBusy = activeProfile ? !!connectingIds[activeProfile.id] : false;

  const { order: folderOrder } = useFolderView();
  const groups = groupProfilesByFolder(profiles, folderOrder);

  const renderItem = (p: ConnectionProfile, inFolder: boolean) => {
    const isConn = !!sessions[p.id];
    const isBusy = !!connectingIds[p.id];
    const isBound = activeProfile?.id === p.id;
    const ro = sessions[p.id]?.isReadOnly ?? p.isReadOnly;
    return (
      <button
        key={p.id}
        className={`a5-conn-dd-item ${isBound ? "selected" : ""} ${inFolder ? "in-folder" : ""}`}
        onClick={() => {
          onClose();
          onPickProfile(p);
        }}
      >
        <span className="a5-conn-dd-left">
          <span className="db-icon-with-dot">
            <Database
              size={13}
              style={{
                color: resolveProfileAccent(p, envColors),
                opacity: isConn ? 1 : 0.55,
              }}
            />
            <span className={statusDotClass(isBusy, isConn)} />
          </span>
          <ProfileBadge profile={p} />
          <span>
            {p.name}
            {ro ? " [読取専用]" : ""}
          </span>
        </span>
        <span className="a5-conn-dd-right">
          <span className="a5-conn-dd-hint">{engineLabel(p.engine)}</span>
          <ConnectionStatusPill busy={isBusy} connected={isConn} readOnly={ro} />
        </span>
      </button>
    );
  };

  return (
    <div className="a5-conn-bar-wrap">
      <button
        className="a5-conn-combo-btn"
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
      >
        <span className="a5-conn-combo-left">
          <span className="db-icon-with-dot">
            <Database
              size={14}
              style={{
                color: activeProfile ? resolveProfileAccent(activeProfile, envColors) : "#3b88e8",
                opacity: activeSession ? 1 : 0.55,
                flexShrink: 0,
              }}
            />
            {activeProfile && <span className={statusDotClass(activeBusy, !!activeSession)} />}
          </span>
          {activeProfile && (
            <ProfileBadge profile={activeProfile} />
          )}
          <span className="a5-conn-combo-title">
            {activeProfile
              ? `${activeProfile.name}${(activeSession?.isReadOnly ?? activeProfile.isReadOnly) ? " [読取専用]" : ""}`
              : "未接続 (クリックして接続先を選択)"}
          </span>
          {activeProfile && (
            <ConnectionStatusPill
              busy={activeBusy}
              connected={!!activeSession}
              readOnly={!!activeSession?.isReadOnly}
            />
          )}
        </span>
        <span className="a5-conn-combo-right">
          {activeProfile && <span className="a5-conn-dd-hint">{engineLabel(activeProfile.engine)}</span>}
          <span className="a5-conn-combo-arrow">
            <ChevronDown size={14} />
          </span>
        </span>
      </button>

      {open && (
        <div className="a5-conn-dropdown" onClick={(e) => e.stopPropagation()}>
          {groups.folders
            .filter((f) => f.profiles.length > 0)
            .map((f) => (
              <Fragment key={`f:${f.name}`}>
                <div className="a5-conn-dd-folder">
                  <Folder size={11} /> {f.name}
                </div>
                {f.profiles.map((p) => renderItem(p, true))}
              </Fragment>
            ))}
          {groups.ungrouped.map((p) => renderItem(p, false))}
          <div className="popup-sep" />
          <button
            className="a5-conn-dd-item"
            onClick={() => {
              onClose();
              onOpenConnections();
            }}
          >
            <span className="a5-conn-dd-left">
              <Plus size={13} className="ico-blue" />
              <span>データベース接続の追加と削除・識別カラー設定...</span>
            </span>
            <span className="a5-conn-dd-hint">⌘K</span>
          </button>
        </div>
      )}
    </div>
  );
}
