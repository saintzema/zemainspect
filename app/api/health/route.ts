import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";
import { withDbRetry } from "@/lib/db-retry";

export const runtime = "nodejs";
// Never cache: a health check must reflect the database's state right now, and
// this route is also what the keep-alive cron pings to keep Supabase active.
export const dynamic = "force-dynamic";

/**
 * Liveness probe with a real (trivial) database round-trip.
 *
 * 200 {status:"ok", db:"ok"} when the DB answered, 503 {status:"error", db:"error"}
 * with the message when it did not. Public and unauthenticated on purpose: the
 * Vercel keep-alive cron and any external uptime monitor need to hit it, and it
 * reveals nothing sensitive (a bare SELECT 1, and connection errors carry the
 * host but never credentials).
 */
export async function GET() {
  const startedAt = Date.now();
  try {
    await withDbRetry(() => prisma.$queryRaw`SELECT 1`, { attempts: 2, baseDelayMs: 250 });
    return NextResponse.json(
      { status: "ok", db: "ok", latency_ms: Date.now() - startedAt },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    return NextResponse.json(
      { status: "error", db: "error", error: message, latency_ms: Date.now() - startedAt },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
