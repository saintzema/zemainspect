"use client";

import { useEffect } from "react";

/**
 * Segment error boundary for the whole dashboard. If a server render throws —
 * most likely a transient database blip (a cold Supabase connection, a pooler
 * hiccup) — the operator sees a calm "reconnecting" card with a retry button
 * instead of a white screen or a raw stack trace mid-demo. Deliberately depends
 * on nothing but Tailwind + React so it can never itself fail to render.
 */
export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[dashboard] render error:", error);
  }, [error]);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-center">
      <div className="text-lg font-semibold text-ink">Reconnecting to the server</div>
      <p className="max-w-md text-sm text-ink-muted">
        正在重新连接服务器，请稍候。 A temporary problem reaching the database — your data is safe. Try
        again in a moment.
      </p>
      <button
        onClick={() => reset()}
        className="rounded-glass bg-accent px-4 py-2 text-sm font-medium text-white transition hover:opacity-90"
      >
        Try again · 重试
      </button>
    </div>
  );
}
