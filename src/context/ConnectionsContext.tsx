import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { api } from "../api";
import { PasswordPromptModal } from "../components/PasswordPromptModal";
import type { ConnectionProfile, SchemaSnapshot } from "../types";
import { useSetStatus } from "./StatusContext";

/**
 * 接続プロファイルと「いま接続中のDB（セッション）」を管理する Context。
 *
 * - profiles      : 保存済みの接続設定一覧
 * - sessions      : 接続中のプロファイルID → 取得済みスキーマ
 * - connectingIds : 接続処理中のプロファイルID
 *
 * パスワードを保存しない接続のためのパスワード入力ダイアログも、この Provider が表示する。
 * 呼び出し側は connectProfile() を await するだけでよい。
 */

/** connectProfile() の結果。キャンセルと失敗を呼び出し側で区別できるようにしている */
export type ConnectResult =
  | { status: "connected"; snapshot: SchemaSnapshot }
  | { status: "failed" }
  | { status: "cancelled" };

interface ConnectionsContextValue {
  profiles: ConnectionProfile[];
  sessions: Record<string, SchemaSnapshot>;
  connectingIds: Record<string, boolean>;
  /** 接続済みのプロファイルだけ */
  connectedProfiles: ConnectionProfile[];
  connectProfile: (profile: ConnectionProfile) => Promise<ConnectResult>;
  disconnectProfile: (profileId: string) => Promise<void>;
  refreshSchema: (profileId: string | undefined) => Promise<void>;
  switchSchema: (profile: ConnectionProfile, schema: string) => Promise<void>;
  /** 接続設定ダイアログからの保存（接続中セッションの読み取り専用状態も同期する） */
  saveProfiles: (next: ConnectionProfile[]) => Promise<void>;
  /** 保護ロック（読み取り専用）の ON/OFF を切り替える */
  toggleReadOnly: (profile: ConnectionProfile) => Promise<void>;
}

/** OS のキーチェーン等が使えずパスワードを保存しなかった接続があれば、その旨のメッセージを返す */
function passwordNotSavedMessage(names: string[] | null | undefined): string | null {
  if (!names || names.length === 0) return null;
  return `【注意】OS のキーチェーン（パスワード保管庫）が使えないため、${names.join("、")} のパスワードは保存しませんでした。次回接続時に入力してください。`;
}

const ConnectionsContext = createContext<ConnectionsContextValue | null>(null);

export function ConnectionsProvider({ children }: { children: ReactNode }) {
  const setStatus = useSetStatus();
  const [profiles, setProfiles] = useState<ConnectionProfile[]>([]);
  const [sessions, setSessions] = useState<Record<string, SchemaSnapshot>>({});
  const [connectingIds, setConnectingIds] = useState<Record<string, boolean>>({});
  // パスワードを保存しない接続で、このアプリ起動中だけ覚えておくパスワード
  const sessionPasswordsRef = useRef<Record<string, string>>({});
  const [pendingPwdPrompt, setPendingPwdPrompt] = useState<{
    profile: ConnectionProfile;
    resolve: (answer: { password: string; save: boolean } | null) => void;
  } | null>(null);

  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;

  useEffect(() => {
    api
      .loadProfiles()
      .then((list) => setProfiles(list))
      .catch(() => {});
  }, []);

  /** パスワード入力ダイアログを出し、入力（キャンセル時は null）を Promise で返す */
  const requestPassword = useCallback(
    (profile: ConnectionProfile): Promise<{ password: string; save: boolean } | null> =>
      new Promise((resolve) => {
        setPendingPwdPrompt({ profile, resolve });
      }),
    []
  );

  const connectProfile = useCallback(
    async (profile: ConnectionProfile): Promise<ConnectResult> => {
      let effectiveProfile = profile;
      // パスワード入力ダイアログで「保存する」が選ばれた（接続に成功したら保存する）
      let savePasswordAfterConnect = false;
      // 1Password の参照がある接続はバックエンドが接続時に読み出すので入力を求めない
      const usesOnePassword = !!profile.onePasswordRef?.trim();
      if (profile.engine !== "sqlite" && !profile.savePassword && !usesOnePassword) {
        const cached = sessionPasswordsRef.current[profile.id];
        if (profile.password) {
          sessionPasswordsRef.current[profile.id] = profile.password;
        } else if (cached !== undefined) {
          effectiveProfile = { ...profile, password: cached };
        } else {
          const entered = await requestPassword(profile);
          if (entered === null) {
            setStatus(`${profile.name} への接続をキャンセルしました。`);
            return { status: "cancelled" };
          }
          sessionPasswordsRef.current[profile.id] = entered.password;
          effectiveProfile = { ...profile, password: entered.password };
          savePasswordAfterConnect = entered.save;
        }
      }
      setConnectingIds((prev) => ({ ...prev, [profile.id]: true }));
      setStatus(`${profile.name} へ接続中...`);
      try {
        const snap = await api.connectDatabase(effectiveProfile);
        setSessions((prev) => ({ ...prev, [profile.id]: snap }));
        if (savePasswordAfterConnect) {
          // 以降はパスワードを保存する接続として扱う（OS のキーチェーン等に保存される）
          const nextProfiles = profilesRef.current.map((p) =>
            p.id === profile.id ? { ...p, password: effectiveProfile.password, savePassword: true } : p
          );
          setProfiles(nextProfiles);
          api
            .saveProfiles(nextProfiles)
            .then((unsaved) => {
              const msg = passwordNotSavedMessage(unsaved);
              if (msg) setStatus(msg);
            })
            .catch((e) => setStatus(`パスワードの保存に失敗しました: ${String(e)}`));
        }
        setStatus(
          `${profile.name} へ接続完了 — テーブル ${snap.tables.length} 件を取得しました。` +
            (snap.tlsDisabled
              ? "【注意】TLS に失敗したため暗号化なしで接続しています。"
              : "")
        );
        return { status: "connected", snapshot: snap };
      } catch (e) {
        if (!profile.savePassword) {
          delete sessionPasswordsRef.current[profile.id];
        }
        setStatus(`接続エラー: ${String(e)}`);
        return { status: "failed" };
      } finally {
        setConnectingIds((prev) => ({ ...prev, [profile.id]: false }));
      }
    },
    [requestPassword, setStatus]
  );

  const disconnectProfile = useCallback(
    async (profileId: string) => {
      await api.disconnectDatabase(profileId).catch(() => {});
      delete sessionPasswordsRef.current[profileId];
      setSessions((prev) => {
        const next = { ...prev };
        delete next[profileId];
        return next;
      });
      const prof = profiles.find((p) => p.id === profileId);
      setStatus(`「${prof?.name ?? "接続"}」を切断しました。`);
    },
    [profiles, setStatus]
  );

  const refreshSchema = useCallback(
    async (profileId: string | undefined) => {
      if (!profileId || !sessions[profileId]) return;
      setStatus("スキーマを再取得中...");
      try {
        const snap = await api.refreshSchema(profileId);
        setSessions((prev) => ({ ...prev, [profileId]: snap }));
        setStatus(`スキーマ再取得完了（テーブル ${snap.tables.length} 件）`);
      } catch (e) {
        setStatus(`再取得エラー: ${String(e)}`);
      }
    },
    [sessions, setStatus]
  );

  const switchSchema = useCallback(
    async (profile: ConnectionProfile, schema: string) => {
      const nextSc = await api.switchSchema(profile.id, schema);
      setSessions((prev) => ({
        ...prev,
        [profile.id]: { ...prev[profile.id], activeSchema: nextSc },
      }));
      setStatus(`[${profile.name}] カレントスキーマを「${nextSc}」に切り替えました。`);
    },
    [setStatus]
  );

  const saveProfiles = useCallback(
    async (next: ConnectionProfile[]) => {
      const synced: ConnectionProfile[] = [];
      for (const p of next) {
        const s = sessions[p.id];
        if (s && s.isReadOnly !== p.isReadOnly) {
          try {
            await api.setReadOnly(p.id, p.isReadOnly);
            setSessions((prev) => ({
              ...prev,
              [p.id]: { ...prev[p.id], isReadOnly: p.isReadOnly },
            }));
            synced.push(p);
          } catch (e) {
            setStatus(`[${p.name}] ${String(e)}`);
            synced.push({ ...p, isReadOnly: s.isReadOnly });
          }
        } else {
          synced.push(p);
        }
      }
      setProfiles(synced);
      const unsaved = await api.saveProfiles(synced);
      const msg = passwordNotSavedMessage(unsaved);
      if (msg) setStatus(msg);
    },
    [sessions, setStatus]
  );

  const toggleReadOnly = useCallback(
    async (profile: ConnectionProfile) => {
      const session = sessions[profile.id] ?? null;
      const currentRo = session ? session.isReadOnly : profile.isReadOnly;
      const nextRo = !currentRo;
      try {
        if (session) {
          await api.setReadOnly(profile.id, nextRo);
          setSessions((prev) => ({
            ...prev,
            [profile.id]: { ...prev[profile.id], isReadOnly: nextRo },
          }));
        }
        const nextProfiles = profiles.map((p) =>
          p.id === profile.id ? { ...p, isReadOnly: nextRo } : p
        );
        setProfiles(nextProfiles);
        await api.saveProfiles(nextProfiles);
        setStatus(
          nextRo
            ? `[${profile.name}] 読み取り専用保護ロックを有効化しました (READ ONLY)`
            : `[${profile.name}] 保護ロックを解除しました${session ? " (DBセッションも READ WRITE へ切替)" : ""}`
        );
      } catch (e) {
        setStatus(`保護ロック切替エラー: ${String(e)}`);
      }
    },
    [profiles, sessions, setStatus]
  );

  const connectedProfiles = useMemo(
    () => profiles.filter((p) => !!sessions[p.id]),
    [profiles, sessions]
  );

  const value = useMemo<ConnectionsContextValue>(
    () => ({
      profiles,
      sessions,
      connectingIds,
      connectedProfiles,
      connectProfile,
      disconnectProfile,
      refreshSchema,
      switchSchema,
      saveProfiles,
      toggleReadOnly,
    }),
    [
      profiles,
      sessions,
      connectingIds,
      connectedProfiles,
      connectProfile,
      disconnectProfile,
      refreshSchema,
      switchSchema,
      saveProfiles,
      toggleReadOnly,
    ]
  );

  return (
    <ConnectionsContext.Provider value={value}>
      {children}
      {/* パスワードを保存しない接続のパスワード入力ダイアログ */}
      {pendingPwdPrompt && (
        <PasswordPromptModal
          profile={pendingPwdPrompt.profile}
          onSubmit={(password, save) => {
            pendingPwdPrompt.resolve({ password, save });
            setPendingPwdPrompt(null);
          }}
          onCancel={() => {
            pendingPwdPrompt.resolve(null);
            setPendingPwdPrompt(null);
          }}
        />
      )}
    </ConnectionsContext.Provider>
  );
}

export function useConnections(): ConnectionsContextValue {
  const ctx = useContext(ConnectionsContext);
  if (!ctx) throw new Error("useConnections は <ConnectionsProvider> の内側で使ってください");
  return ctx;
}
