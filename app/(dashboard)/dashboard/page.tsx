import { redirect } from "next/navigation";

import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { distinctLines, recentInspections, summaryStats } from "@/lib/analytics";
import { withDbRetry } from "@/lib/db-retry";
import { usageFor } from "@/lib/usage";
import { effectiveTier } from "@/lib/plans";
import { publicModelUrl } from "@/lib/inference/model-source";
import { InspectionFeed } from "@/components/dashboard/inspection-feed";
import { EdgeInspector } from "@/components/dashboard/edge-inspector";
import { StatsRow, PageHeading } from "@/components/dashboard/stats-row";
import { UsageProgressBar } from "@/components/dashboard/usage-progress-bar";
import { TrialBanner } from "@/components/dashboard/trial-banner";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const session = await auth();
  if (!session?.user?.organizationId) redirect("/signin");
  const organizationId = session.user.organizationId;

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Ride out a transient DB blip (cold Supabase connection, pooler hiccup)
  // before surfacing anything; a hard failure falls through to the dashboard
  // error boundary rather than white-screening.
  const [organization, stats, items, usage, lines] = await withDbRetry(() =>
    Promise.all([
      prisma.organization.findUniqueOrThrow({ where: { id: organizationId } }),
      summaryStats(organizationId, since),
      recentInspections(organizationId, { limit: 40 }),
      usageFor(organizationId),
      distinctLines(organizationId),
    ]),
  );

  const tier = effectiveTier(organization);

  const modelUrl = publicModelUrl();

  return (
    <div className="space-y-5">
      <PageHeading titleKey="dashboard.title" subtitleKey="dashboard.subtitle" />

      <TrialBanner
        tier={tier}
        trialEndsAt={organization.trialEndsAt}
        manualAccessUntil={organization.manualAccessUntil}
        manualPlanTier={organization.manualPlanTier}
        remaining={usage.remaining}
      />

      <StatsRow stats={stats} />

      {/*
        Directly under the metrics: the inspector is what an operator opens
        this page to start, and it should not sit below a feed that grows
        without bound and pushes it off the screen.
      */}
      <EdgeInspector modelUrl={modelUrl} />

      <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
        <InspectionFeed initialItems={items} lines={lines} />
        <UsageProgressBar usage={usage} showUpgrade={tier === "TRIAL" || tier === "STARTER"} />
      </div>
    </div>
  );
}
