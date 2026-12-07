import { ChevronDown, Database, Plus } from "lucide-react";
import { useConnections } from "../../context/ConnectionsContext";
import { ENV_META, resolveProfileAccent, type ConnectionProfile, type SchemaSnapshot } from "../../types";
import { ConnectionStatusPill, engineLabel, statusDotClass } from "./ConnectionStatusPill";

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
  const { profiles, sessions, connectingIds } = useConnections();
  const activeBusy = activeProfile ? !!connectingIds[activeProfile.id] : false;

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
                color: activeProfile ? resolveProfileAccent(activeProfile) : "#3b88e8",
                opacity: activeSession ? 1 : 0.55,
                flexShrink: 0,
              }}
            />
            {activeProfile && <span className={statusDotClass(activeBusy, !!activeSession)} />}
          </span>
          {activeProfile && (
            <span className={`env-badge env-${activeProfile.environment}`}>
              {ENV_META[activeProfile.environment].label}
            </span>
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
          {profiles.map((p) => {
            const isConn = !!sessions[p.id];
            const isBusy = !!connectingIds[p.id];
            const isBound = activeProfile?.id === p.id;
            const ro = sessions[p.id]?.isReadOnly ?? p.isReadOnly;
            return (
              <button
                key={p.id}
                className={`a5-conn-dd-item ${isBound ? "selected" : ""}`}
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
                        color: resolveProfileAccent(p),
                        opacity: isConn ? 1 : 0.55,
                      }}
                    />
                    <span className={statusDotClass(isBusy, isConn)} />
                  </span>
                  <span className={`env-badge env-${p.environment}`}>{ENV_META[p.environment].label}</span>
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
          })}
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
