import { PanelLeft, Plus, Table2, X } from "lucide-react";
import { useConnections } from "../../context/ConnectionsContext";
import { resolveProfileAccent, type SqlTabDoc } from "../../types";
import { useEnvColors } from "../../context/EnvColorsContext";

interface Props {
  tabs: SqlTabDoc[];
  activeTabId: string;
  sidebarVisible: boolean;
  onShowSidebar: () => void;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onAddTab: () => void;
}

/** ドキュメントタブの列（Query-1 / テーブル名 / ER図 ...） */
export function DocTabBar({ tabs, activeTabId, sidebarVisible, onShowSidebar, onSelectTab, onCloseTab, onAddTab }: Props) {
  const { profiles } = useConnections();
  const envColors = useEnvColors();
  return (
    <div className="doc-tab-bar">
      {!sidebarVisible && (
        <button className="icon-mini-btn" title="データベースツリーを表示 (F12)" onClick={onShowSidebar}>
          <PanelLeft size={13} />
        </button>
      )}
      {tabs.map((t) => {
        const p = profiles.find((x) => x.id === t.boundProfileId);
        const accent = p ? resolveProfileAccent(p, envColors) : undefined;
        return (
          <div
            key={t.id}
            className={`doc-tab ${t.id === activeTabId ? "active" : ""}`}
            style={{ borderTopColor: accent || "transparent" }}
            onClick={() => onSelectTab(t.id)}
          >
            {t.kind === "table" && <Table2 size={11} className="ico-crimson" />}
            <span>
              {t.title}
              {t.kind === "sql" && t.isDirty ? " *" : ""}
            </span>
            <button
              className="doc-tab-close"
              onClick={(e) => {
                e.stopPropagation();
                onCloseTab(t.id);
              }}
            >
              <X size={11} />
            </button>
          </div>
        );
      })}
      <button className="doc-tab-plus" title="新規SQLシートを追加 (⌘T)" onClick={onAddTab}>
        <Plus size={15} strokeWidth={2.5} />
      </button>
    </div>
  );
}
