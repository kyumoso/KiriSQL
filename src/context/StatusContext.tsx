import { createContext, useContext, useState, type ReactNode } from "react";

/**
 * 画面下部ステータスバーのメッセージを、アプリ全体から書き換えられるようにする Context。
 *
 * 値（メッセージ文字列）と更新関数を別々の Context に分けているのがポイント。
 * - 更新関数 (setStatusMessage) は useState の setter なので常に同じ参照 → これだけを使う
 *   フックやコンポーネントは、メッセージが変わっても再レンダリングされない
 * - メッセージを表示するのはステータスバーだけなので、そこだけが useStatusMessage() で購読する
 */
type SetStatus = (message: string) => void;

const StatusMessageContext = createContext<string | null>(null);
const SetStatusContext = createContext<SetStatus | null>(null);

const INITIAL_STATUS = "データベースツリーの表示と非表示を切り替えるには F12 を押します。";

export function StatusProvider({ children }: { children: ReactNode }) {
  const [statusMessage, setStatusMessage] = useState<string>(INITIAL_STATUS);
  return (
    <SetStatusContext.Provider value={setStatusMessage}>
      <StatusMessageContext.Provider value={statusMessage}>{children}</StatusMessageContext.Provider>
    </SetStatusContext.Provider>
  );
}

/** ステータスバーに表示中のメッセージを読む（ステータスバー用） */
export function useStatusMessage(): string {
  const message = useContext(StatusMessageContext);
  if (message === null) throw new Error("useStatusMessage は <StatusProvider> の内側で使ってください");
  return message;
}

/** ステータスバーのメッセージを書き換える関数を取得する */
export function useSetStatus(): SetStatus {
  const setStatus = useContext(SetStatusContext);
  if (!setStatus) throw new Error("useSetStatus は <StatusProvider> の内側で使ってください");
  return setStatus;
}
