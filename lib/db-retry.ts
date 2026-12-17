import { Prisma } from "@/lib/generated/prisma";

/**
 * Prisma error codes that mean "the database was momentarily unreachable",
 * not "your query is wrong". Only these are worth retrying — retrying a real
 * query bug just delays the failure.
 *
 *   P1001 can't reach database server      P1008 operation timed out
 *   P1002 database server timed out         P1017 server closed the connection
 *   P2024 timed out acquiring a pooled connection (PgBouncer under load)
 */
const TRANSIENT_CODES = new Set(["P1001", "P1002", "P1008", "P1017", "P2024"]);

function isTransient(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientInitializationError) return true;
  if (err instanceof Prisma.PrismaClientKnownRequestError) return TRANSIENT_CODES.has(err.code);
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return /can't reach database|connection (terminated|closed|reset)|econnreset|etimedout|timed out|server has closed|too many connections|connection pool/.test(
    msg,
  );
}

/**
 * Run a DB operation with a short exponential backoff on *transient* connection
 * errors. Kept deliberately small — the point is to ride out a cold Supabase
 * connection or a one-off pooler hiccup during a live demo, not to mask a real
 * outage. Worst-case added latency at the defaults is ~1s before giving up, at
 * which point the caller (or the route's error boundary) handles the failure.
 */
export async function withDbRetry<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const base = opts.baseDelayMs ?? 150;
  let lastErr: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === attempts - 1 || !isTransient(err)) throw err;
      const delay = base * 2 ** attempt + Math.floor(Math.random() * 100);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastErr;
}
