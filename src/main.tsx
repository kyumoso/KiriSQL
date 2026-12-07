import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import App from "./App";
import "./styles.css";

interface BoundaryState {
  error: Error | null;
}

class KiriErrorBoundary extends React.Component<
  { children: React.ReactNode },
  BoundaryState
> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            height: "100vh",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "14px",
            padding: "24px",
            background: "#1c1f26",
            color: "#edf2fa",
            fontFamily:
              '-apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif',
          }}
        >
          <h2 style={{ margin: 0, fontSize: "17px" }}>
            画面描画中にエラーが発生しました
          </h2>
          <pre
            style={{
              maxWidth: "760px",
              width: "100%",
              maxHeight: "220px",
              overflow: "auto",
              padding: "12px",
              borderRadius: "8px",
              background: "#262b36",
              border: "1px solid #404759",
              fontSize: "12px",
              whiteSpace: "pre-wrap",
              color: "#ff8a84",
            }}
          >
            {this.state.error.message}
          </pre>
          <div style={{ display: "flex", gap: "10px" }}>
            <button
              className="btn-secondary"
              onClick={() => this.setState({ error: null })}
            >
              そのまま再試行
            </button>
            <button
              className="btn-primary"
              onClick={() => {
                try {
                  localStorage.removeItem("kirisql.workspace.tabs.v1");
                } catch {}
                window.location.reload();
              }}
            >
              タブ状態をリセットして復帰
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <KiriErrorBoundary>
      <App />
    </KiriErrorBoundary>
  </React.StrictMode>
);

// 起動スプラッシュ: 初回描画が済んだら（最低 1.2 秒は見せてから）メインウィンドウへ切り替える。
// メインウィンドウは非表示で起動するため、描画フレーム待ち（rAF）ではなく setTimeout で待つ。
const SPLASH_MIN_MS = 1200;
if ("__TAURI_INTERNALS__" in window) {
  window.setTimeout(() => {
    invoke("app_ready").catch(() => {});
  }, Math.max(0, SPLASH_MIN_MS - performance.now()));
}
