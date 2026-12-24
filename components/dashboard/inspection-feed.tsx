"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  CircleCheck,
  CircleX,
  Download,
  Pause,
  Play,
  Check,
  Undo2,
  X,
  ImageOff,
} from "lucide-react";

import { useTranslation } from "@/lib/i18n/language-context";
import {
  Badge,
  EmptyState,
  FieldLabel,
  GlassButton,
  GlassCard,
  GlassInput,
  GlassPanel,
  GlassSelect,
} from "@/components/ui/glass";
import { labelFor, reliabilityOf } from "@/lib/inference/labels";
import type { FeedItem } from "@/lib/analytics";
import { cn } from "@/lib/utils";

const POLL_INTERVAL_MS = 5000;

/**
 * How often new results may trigger a server re-render.
 *
 * The counters above this feed (inspections, pass rate, defect rate, average
 * latency) and the usage bar beside it are rendered on the server when the
 * page loads. This list polls its own endpoint, so it used to be the only
 * thing that moved: an operator running the edge inspector watched results
 * stream in below a headline that still read "Inspections 0" and "0 of 5,000
 * used". The numbers contradicted the list directly underneath them.
 *
 * `router.refresh()` re-runs the server component and updates all of it. It
 * is throttled well above the poll interval because it costs a full render
 * and several queries, and those counters do not need per-second precision.
 */
const STATS_REFRESH_INTERVAL_MS = 15000;

const ROWS_OPTIONS = [25, 50, 100, 200];
const DEFAULT_ROWS = 50;

interface FeedFilters {
  lineId: string;
  unreviewed: boolean;
  from: string;
  to: string;
  rows: number;
}

/** Build the feed query string from the current filter selection. */
function feedQuery(f: FeedFilters): string {
  const params = new URLSearchParams({ limit: String(f.rows) });
  if (f.lineId) params.set("lineId", f.lineId);
  if (f.unreviewed) params.set("unreviewed", "true");
  if (f.from) params.set("from", f.from);
  if (f.to) params.set("to", f.to);
  return params.toString();
}

export function InspectionFeed({
  initialItems,
  lines,
}: {
  initialItems: FeedItem[];
  /** Distinct line names this org has inspected under — backs the filter. */
  lines: string[];
}) {
  const { t, language } = useTranslation();
  const router = useRouter();
  const [items, setItems] = useState(initialItems);
  const [live, setLive] = useState(true);
  const [lineFilter, setLineFilter] = useState("");
  const [onlyUnreviewed, setOnlyUnreviewed] = useState(false);
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [rows, setRows] = useState(DEFAULT_ROWS);
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<FeedItem | null>(null);
  // Held in a ref so the polling effect never re-subscribes on data change.
  const latestAt = useRef(initialItems[0]?.createdAt ?? null);
  const lastStatsRefreshAt = useRef(0);
  /**
   * Guards against exactly the race this filter set makes likely: a filter
   * change fires an immediate fetch (see the effect below) while the 5s poll
   * interval may already have a request in flight from a moment earlier.
   * Network timing is not ordered by when a request was sent — an older,
   * wrongly-scoped fetch can resolve after a newer one and, with no guard,
   * its `.then` would blindly overwrite correctly-filtered state. Each call
   * stamps its own sequence number and only applies its result if nothing
   * newer has started since.
   */
  const requestSeq = useRef(0);

  const filters: FeedFilters = {
    lineId: lineFilter,
    unreviewed: onlyUnreviewed,
    from: fromDate,
    to: toDate,
    rows,
  };

  const refresh = useCallback(
    async (f: FeedFilters) => {
      const seq = ++requestSeq.current;
      try {
        const res = await fetch(`/api/inspections?${feedQuery(f)}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { items: FeedItem[] };
        if (seq !== requestSeq.current) return; // superseded by a newer request

        const newest = data.items[0]?.createdAt ?? null;
        const hasNewResults = newest !== null && newest !== latestAt.current;

        setItems(data.items);
        latestAt.current = newest ?? latestAt.current;

        // Only when something actually arrived, and not more than once per
        // interval — a quiet line should cost nothing beyond this poll.
        if (hasNewResults && Date.now() - lastStatsRefreshAt.current > STATS_REFRESH_INTERVAL_MS) {
          lastStatsRefreshAt.current = Date.now();
          router.refresh();
        }
      } catch {
        // A dropped poll is not worth surfacing; the next tick retries.
      }
    },
    [router],
  );

  useEffect(() => {
    if (!live) return;
    // Pause polling when the tab is hidden — a dashboard left open on a
    // factory office PC should not bill a request every 5s all night.
    const tick = () => {
      if (document.visibilityState === "visible") void refresh(filters);
    };
    const id = window.setInterval(tick, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `filters` is rebuilt each render; depending on the primitive values keeps the interval stable
  }, [live, lineFilter, onlyUnreviewed, fromDate, toDate, rows, refresh]);

  // A filter change should not wait for the next poll tick to take effect.
  useEffect(() => {
    void refresh(filters);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh is stable via useCallback; re-running it on every render would defeat the point
  }, [lineFilter, onlyUnreviewed, fromDate, toDate, rows]);

  async function setReviewed(id: string, reviewed: boolean) {
    setPendingIds((prev) => new Set(prev).add(id));
    try {
      const res = await fetch(`/api/inspections?id=${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reviewed }),
      });
      if (!res.ok) return;

      const patch = (item: FeedItem): FeedItem => ({
        ...item,
        reviewedAt: reviewed ? new Date().toISOString() : null,
        reviewedByName: reviewed ? t("dashboard.you") : null,
      });

      // Optimistic: the whole point of this action is a fast triage pass
      // across many open items, and re-fetching after every click would
      // undercut that. onlyUnreviewed removes the row entirely once marked,
      // matching what the next poll would show anyway.
      setItems((prev) =>
        onlyUnreviewed && reviewed
          ? prev.filter((item) => item.id !== id)
          : prev.map((item) => (item.id === id ? patch(item) : item)),
      );
      setSelected((prev) => (prev && prev.id === id ? patch(prev) : prev));
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  const openFailCount = items.filter((i) => i.result === "FAIL" && !i.reviewedAt).length;
  const dateFmt = (iso: string) =>
    new Date(iso).toLocaleString(language === "zh" ? "zh-CN" : "en-GB");

  return (
    <>
      <GlassCard
        title={t("dashboard.recent")}
        action={
          <div className="flex flex-wrap items-center gap-2">
            {lines.length > 0 && (
              <GlassSelect
                aria-label={t("dashboard.filterByLine")}
                value={lineFilter}
                onChange={(event) => setLineFilter(event.target.value)}
                className="h-8 py-0 text-xs"
              >
                <option value="">{t("dashboard.allLines")}</option>
                {lines.map((line) => (
                  <option key={line} value={line}>
                    {line}
                  </option>
                ))}
              </GlassSelect>
            )}
            <GlassButton
              size="sm"
              variant={onlyUnreviewed ? "primary" : "ghost"}
              onClick={() => setOnlyUnreviewed((value) => !value)}
              aria-pressed={onlyUnreviewed}
            >
              {t("dashboard.needsReview")}
              {openFailCount > 0 && !onlyUnreviewed && (
                <Badge tone="fail" className="ml-1">
                  {openFailCount}
                </Badge>
              )}
            </GlassButton>
            <GlassButton
              size="sm"
              variant="ghost"
              onClick={() => setLive((value) => !value)}
              aria-pressed={live}
            >
              {live ? (
                <>
                  <Pause className="h-3.5 w-3.5" aria-hidden />
                  {t("dashboard.live")}
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5" aria-hidden />
                  {t("dashboard.paused")}
                </>
              )}
            </GlassButton>
            <a href={`/api/inspections?format=csv&${feedQuery(filters)}`} download>
              <GlassButton size="sm" variant="secondary">
                <Download className="h-3.5 w-3.5" aria-hidden />
                {t("common.export")}
              </GlassButton>
            </a>
          </div>
        }
        flush
      >
        {/* Secondary filter row: date range + rows-per-page. Kept out of the
            header action so the primary controls stay on one line. */}
        <div className="flex flex-wrap items-end gap-3 border-b border-white/15 px-5 py-3 dark:border-white/10">
          <div>
            <FieldLabel htmlFor="feed-from">{t("dashboard.filterFrom")}</FieldLabel>
            <GlassInput
              id="feed-from"
              type="datetime-local"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="h-8 py-0 text-xs"
            />
          </div>
          <div>
            <FieldLabel htmlFor="feed-to">{t("dashboard.filterTo")}</FieldLabel>
            <GlassInput
              id="feed-to"
              type="datetime-local"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="h-8 py-0 text-xs"
            />
          </div>
          {(fromDate || toDate) && (
            <GlassButton
              size="sm"
              variant="ghost"
              onClick={() => {
                setFromDate("");
                setToDate("");
              }}
            >
              {t("dashboard.clearDates")}
            </GlassButton>
          )}
          <div className="ml-auto">
            <FieldLabel htmlFor="feed-rows">{t("dashboard.rows")}</FieldLabel>
            <GlassSelect
              id="feed-rows"
              value={String(rows)}
              onChange={(e) => setRows(Number(e.target.value))}
              className="h-8 py-0 text-xs"
            >
              {ROWS_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </GlassSelect>
          </div>
        </div>

        {items.length === 0 ? (
          <EmptyState
            title={t("common.empty")}
            body={onlyUnreviewed ? t("dashboard.noOpenItems") : t("dashboard.noInspections")}
          />
        ) : (
          // Scrolls inside its own container: new results lengthen the list
          // here, not the whole page, so the inspector above never scrolls off.
          <div className="max-h-[60vh] overflow-y-auto">
            <ul className="divide-y divide-white/25 dark:divide-white/10">
              {items.map((item) => (
                <li key={item.id}>
                  {/* A div, not a button: the row holds the mark-reviewed
                      GlassButton, and a <button> inside a <button> is invalid
                      HTML (it breaks hydration). role/tabIndex/keydown keep it
                      operable from the keyboard. */}
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelected(item)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setSelected(item);
                      }
                    }}
                    className="flex w-full cursor-pointer items-center gap-4 px-5 py-3 text-left transition-colors hover:bg-white/30 focus:outline-none focus-visible:bg-white/30 dark:hover:bg-white/5 dark:focus-visible:bg-white/5"
                  >
                    <span
                      className={cn(
                        "flex h-8 w-8 shrink-0 items-center justify-center rounded-full",
                        item.result === "PASS" ? "bg-pass/15 text-pass" : "bg-fail/15 text-fail",
                      )}
                      aria-hidden
                    >
                      {item.result === "PASS" ? (
                        <CircleCheck className="h-4.5 w-4.5" />
                      ) : (
                        <CircleX className="h-4.5 w-4.5" />
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium text-ink">
                          {item.result === "PASS" ? t("dashboard.pass") : t("dashboard.fail")}
                        </span>
                        {item.defects.slice(0, 3).map((defect, index) => {
                          const reliability = reliabilityOf(defect.type);
                          return (
                            <Badge
                              key={`${item.id}-${index}`}
                              tone={reliability === "low" ? "warn" : "fail"}
                              title={t(
                                `trends.reliability${reliability === "low" ? "Low" : reliability === "high" ? "High" : "Medium"}`,
                              )}
                            >
                              {labelFor(defect.type, language)}{" "}
                              <span className="tabular-nums opacity-80">
                                {Math.round(defect.confidence * 100)}%
                              </span>
                            </Badge>
                          );
                        })}
                        {item.defects.length > 3 && <Badge>+{item.defects.length - 3}</Badge>}
                        {item.result === "FAIL" &&
                          (item.reviewedAt ? (
                            <Badge tone="pass" title={item.reviewedByName ?? undefined}>
                              {t("dashboard.reviewed")}
                            </Badge>
                          ) : (
                            <Badge tone="warn">{t("dashboard.open")}</Badge>
                          ))}
                      </div>

                      <p className="mt-0.5 truncate text-xs text-ink-muted">
                        {/* The server renders this timestamp in UTC and the
                            browser in the viewer's local time, which is a
                            deliberate, expected difference — suppress the
                            hydration warning rather than force one timezone. */}
                        <span suppressHydrationWarning>{dateFmt(item.createdAt)}</span>
                        {item.lineId ? ` · ${item.lineId}` : ""} · {item.processingTimeMs}ms
                        {item.inferenceSource === "edge" ? " · edge" : ""}
                      </p>
                    </div>

                    {item.imageUrl && (
                      // eslint-disable-next-line @next/next/no-img-element -- blob URLs are external and unoptimised by design
                      <img
                        src={item.imageUrl}
                        alt=""
                        loading="lazy"
                        className="hidden h-12 w-16 shrink-0 rounded-lg object-cover sm:block"
                      />
                    )}

                    {item.result === "FAIL" && (
                      <GlassButton
                        size="sm"
                        variant="ghost"
                        disabled={pendingIds.has(item.id)}
                        onClick={(e) => {
                          e.stopPropagation();
                          void setReviewed(item.id, !item.reviewedAt);
                        }}
                        title={
                          item.reviewedAt
                            ? t("dashboard.markUnreviewed")
                            : t("dashboard.markReviewed")
                        }
                      >
                        {item.reviewedAt ? (
                          <Undo2 className="h-3.5 w-3.5" aria-hidden />
                        ) : (
                          <Check className="h-3.5 w-3.5" aria-hidden />
                        )}
                      </GlassButton>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </GlassCard>

      {selected && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
          onClick={() => setSelected(null)}
          role="dialog"
          aria-modal="true"
        >
          <GlassPanel
            className="w-full max-w-lg overflow-hidden p-0"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="relative bg-black/90">
              {selected.imageUrl ? (
                // eslint-disable-next-line @next/next/no-img-element -- blob URLs are external and unoptimised by design
                <img
                  src={selected.imageUrl}
                  alt={t("dashboard.details")}
                  className="aspect-video w-full object-contain"
                />
              ) : (
                <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 text-ink-muted">
                  <ImageOff className="h-6 w-6" aria-hidden />
                  <span className="text-xs">{t("dashboard.noImage")}</span>
                </div>
              )}
              <button
                type="button"
                onClick={() => setSelected(null)}
                aria-label={t("common.close")}
                className="absolute right-2 top-2 flex h-8 w-8 items-center justify-center rounded-full bg-black/50 text-white transition-colors hover:bg-black/70"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>

            <div className="space-y-4 p-5">
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    "flex h-8 w-8 items-center justify-center rounded-full",
                    selected.result === "PASS" ? "bg-pass/15 text-pass" : "bg-fail/15 text-fail",
                  )}
                  aria-hidden
                >
                  {selected.result === "PASS" ? (
                    <CircleCheck className="h-4.5 w-4.5" />
                  ) : (
                    <CircleX className="h-4.5 w-4.5" />
                  )}
                </span>
                <span className="text-base font-semibold text-ink">
                  {selected.result === "PASS" ? t("dashboard.pass") : t("dashboard.fail")}
                </span>
                {selected.result === "FAIL" &&
                  (selected.reviewedAt ? (
                    <Badge tone="pass">{t("dashboard.reviewed")}</Badge>
                  ) : (
                    <Badge tone="warn">{t("dashboard.open")}</Badge>
                  ))}
              </div>

              {selected.defects.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {selected.defects.map((defect, index) => {
                    const reliability = reliabilityOf(defect.type);
                    return (
                      <Badge key={index} tone={reliability === "low" ? "warn" : "fail"}>
                        {labelFor(defect.type, language)}{" "}
                        <span className="tabular-nums opacity-80">
                          {Math.round(defect.confidence * 100)}%
                        </span>
                      </Badge>
                    );
                  })}
                </div>
              )}

              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                <Detail label={t("dashboard.time")} value={dateFmt(selected.createdAt)} />
                <Detail label={t("dashboard.line")} value={selected.lineId || "—"} />
                <Detail label={t("dashboard.category")} value={selected.productCategory} />
                <Detail label={t("dashboard.latency")} value={`${selected.processingTimeMs} ms`} />
                <Detail label={t("dashboard.model")} value={selected.modelVariant} />
                <Detail label={t("dashboard.source")} value={selected.inferenceSource} />
              </dl>

              {selected.result === "FAIL" && (
                <GlassButton
                  size="sm"
                  variant={selected.reviewedAt ? "ghost" : "primary"}
                  disabled={pendingIds.has(selected.id)}
                  onClick={() => void setReviewed(selected.id, !selected.reviewedAt)}
                >
                  {selected.reviewedAt ? (
                    <>
                      <Undo2 className="h-3.5 w-3.5" aria-hidden />
                      {t("dashboard.markUnreviewed")}
                    </>
                  ) : (
                    <>
                      <Check className="h-3.5 w-3.5" aria-hidden />
                      {t("dashboard.markReviewed")}
                    </>
                  )}
                </GlassButton>
              )}
            </div>
          </GlassPanel>
        </div>
      )}
    </>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-ink-muted">{label}</dt>
      <dd className="mt-0.5 break-words font-medium text-ink">{value}</dd>
    </div>
  );
}
