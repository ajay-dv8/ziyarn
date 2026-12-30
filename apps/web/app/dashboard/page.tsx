import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";

import { PLAN_DISPLAY_NAMES } from "@repo/api/plans";
import {
  pickActiveWorkspaceId,
  readActiveWorkspaceCookie,
} from "@repo/api/workspaces/active-cookie";
import { Button } from "@repo/ui/components/button";
import {
  Card,
  CardContent,
} from "@repo/ui/components/card";
import { ArrowRight, Globe } from "lucide-react";

import { OverviewDashboard } from "@/components/dashboard/overview-dashboard";
import { APP_ROUTES } from "@/constants/routes";
import { parseDashboardRange } from "@/lib/dashboard-overview";
import { analyticsService } from "@/services/analytics-service";
import { chatService } from "@/services/chat-service";
import {
  listDomainsForDashboard,
  listWorkspacesForDashboard,
} from "@/services/dashboard-data";
import { usageService } from "@/services/usage-service";

export const metadata: Metadata = {
  title: "Overview",
};

function displayPlanName(plan: string): string {
  return (
    (PLAN_DISPLAY_NAMES as Record<string, string>)[plan] ?? plan
  );
}

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ domainId?: string; range?: string }>;
}) {
  const requestHeaders = await headers();
  const [domains, workspaces, params] = await Promise.all([
    listDomainsForDashboard(requestHeaders),
    listWorkspacesForDashboard(requestHeaders),
    searchParams,
  ]);

  if (domains.length === 0) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <Card className="max-w-md border-dashed text-center">
          <CardContent className="flex flex-col items-center gap-4 py-12">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-primary/10">
              <Globe size={22} className="text-primary" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-lg font-semibold">Create your first domain</h2>
              <p className="text-sm text-muted-foreground">
                A domain is your helpdesk — it gets its own AI agent and embed
                widget. Set one up to get started.
              </p>
            </div>
            <Button render={<Link href={APP_ROUTES.DASHBOARD_DOMAINS} />}>
              Create a domain
              <ArrowRight />
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const selectedDomain =
    domains.find((domain) => domain.id === params.domainId) ?? domains[0];
  if (!selectedDomain) return null;

  const range = parseDashboardRange(params.range);
  const activeWorkspaceId = pickActiveWorkspaceId(
    workspaces.map((workspace) => workspace.id),
    readActiveWorkspaceCookie(requestHeaders),
  );

  const [analytics, conversationsToday, usage] = await Promise.all([
    analyticsService.getAnalytics(
      { domainId: selectedDomain.id, range },
      requestHeaders,
    ),
    chatService.countConversationsTodayForDomains([selectedDomain.id]),
    usageService.getMonthlyUsage(activeWorkspaceId),
  ]);

  return (
    <OverviewDashboard
      domains={domains.map((domain) => ({
        id: domain.id,
        name: domain.name,
        slug: domain.slug,
        logoUrl: domain.logoUrl,
        businessType: domain.businessType,
        planLabel: displayPlanName(domain.plan),
        createdAt: domain.createdAt.toISOString(),
      }))}
      selectedDomainId={selectedDomain.id}
      range={range}
      analytics={analytics}
      conversationsToday={conversationsToday}
      usage={usage}
      planLabel={displayPlanName(usage.plan)}
    />
  );
}
