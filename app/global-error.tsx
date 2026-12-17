"use client";

/**
 * Last-resort boundary: catches errors thrown in the root layout itself, where
 * no app styling or providers are guaranteed. It replaces the whole document,
 * so it must render its own <html>/<body> and leans only on inline styles —
 * nothing here can depend on something that might be the thing that broke.
 */
export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#0b0f17",
          color: "#eaf0fb",
          fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
        }}
      >
        <div style={{ maxWidth: 420, padding: 24, textAlign: "center" }}>
          <h1 style={{ fontSize: 18, margin: "0 0 8px" }}>ZemaInspect is reconnecting</h1>
          <p style={{ fontSize: 14, opacity: 0.8, margin: "0 0 16px" }}>
            A temporary error occurred. Please try again. 发生临时错误，请重试。
          </p>
          <button
            onClick={() => reset()}
            style={{
              padding: "8px 16px",
              borderRadius: 8,
              border: "none",
              background: "#3b82f6",
              color: "#fff",
              fontSize: 14,
              cursor: "pointer",
            }}
          >
            Try again · 重试
          </button>
        </div>
      </body>
    </html>
  );
}
