import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { PLAN_DISPLAY_NAMES } from "@repo/api/plans";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@repo/ui/components/card";

import { CreateDomainButton } from "@/components/domains/create-domain-button";
import { DomainCardMenu } from "@/components/domains/domain-card-menu";
import { DomainLogo } from "@/components/domains/domain-logo";
import { DomainSettingsPanel } from "@/components/domains/domain-settings-panel";
import { DomainTabs } from "@/components/domains/domain-tabs";
import { EmbedSnippet } from "@/components/domains/embed-snippet";
import { WidgetPreviewSwitcher } from "@/components/domains/widget-preview-switcher";
import { APP_ROUTES } from "@/constants/routes";
import { aiConfigService } from "@/services/ai-config-service";
import { domainsService } from "@/services/domains-service";

export const metadata: Metadata = {
  title: "Domains",
};

export default async function DomainsPage({
  searchParams,
}: {
  searchParams: Promise<{ domainId?: string; tab?: string }>;
}) {
  const requestHeaders = await headers();
  const domains = await domainsService.listDomains(requestHeaders);
  const { domainId, tab } = await searchParams;

  // With ?domainId= this page is that one domain's Overview tab; without it, it
  // is the list. One route, one convention — the same way the agents and
  // knowledge pages already resolve a domain.
  if (domainId) {
    const domain = domains.find((entry) => entry.id === domainId);
    if (!domain) {
      // A stale link to a domain that has since been deleted. Send them
      // somewhere real rather than rendering an empty shell.
      redirect(APP_ROUTES.DASHBOARD_DOMAINS);
    }
    const [embedConfig, aiWorkspace, aiOverride, identitySettings] =
      await Promise.all([
        domainsService
          .getEmbedConfig(domain.id, requestHeaders)
          .catch(() => null),
        aiConfigService.getWorkspaceConfig(requestHeaders),
        aiConfigService
          .getDomainOverride(domain.id, requestHeaders)
          .catch(() => null),
        domainsService.getIdentitySettings(domain.id, requestHeaders),
      ]);

    // Settings is a section of this page rather than its own route, so it is
    // selected with ?tab= instead of a path.
    if (tab === "settings") {
      return (
        <div className="space-y-6">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              {domain.name} settings
            </h1>
            <p className="text-sm text-muted-foreground">
              How this domain is named, labelled and embedded.
            </p>
          </div>

          <DomainTabs domainId={domain.id} active="settings" />

          <DomainSettingsPanel
            domainId={domain.id}
            domainName={domain.name}
            slug={domain.slug}
            logoUrl={domain.logoUrl}
            plan={domain.plan}
            businessType={domain.businessType}
            widgetVariant={domain.widgetVariant}
            chatTrigger={domain.chatTrigger}
            chatTriggerConfig={domain.chatTriggerConfig}
            locations={domain.locations}
            aiOverride={aiOverride}
            aiWorkspace={aiWorkspace}
            identitySettings={identitySettings}
            embedSecret={embedConfig?.secret ?? null}
          />
        </div>
      );
    }

    return (
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <DomainLogo name={domain.name} logoUrl={domain.logoUrl} size="md" />
            <div className="min-w-0">
              <h1 className="truncate text-2xl font-semibold tracking-tight">
                {domain.name}
              </h1>
              <p className="text-sm text-muted-foreground">
                {PLAN_DISPLAY_NAMES[domain.plan]} plan · {domain.slug}
              </p>
            </div>
          </div>

          <DomainCardMenu
            domainId={domain.id}
            domainName={domain.name}
            businessType={domain.businessType}
            widgetVariant={domain.widgetVariant}
            plan={domain.plan}
          />
        </div>

        <DomainTabs domainId={domain.id} active="overview" />

        {embedConfig ? (
          <Card>
            <CardHeader>
              <CardTitle>Install on {domain.name}</CardTitle>
              <CardDescription>
                Paste this before the closing &lt;/body&gt; tag.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <EmbedSnippet
                domainId={domain.id}
                widgetUrl={embedConfig.widgetUrl}
                slug={embedConfig.slug}
                secret={embedConfig.secret}
                variant={embedConfig.variant}
              />
            </CardContent>
          </Card>
        ) : null}

        {embedConfig ? (
          <WidgetPreviewSwitcher
            slug={embedConfig.slug}
            secret={embedConfig.secret}
            domainName={domain.name}
            savedVariant={embedConfig.variant}
          />
        ) : null}
      </div>
    );
  }

  const embedConfigs = await Promise.all(
    domains.map((domain) =>
      domainsService
        .getEmbedConfig(domain.id, requestHeaders)
        .catch(() => null),
    ),
  );
  const previewDomain = domains[0];
  const preview = previewDomain ? embedConfigs[0] : null;

  return (
    <div className="space-y-8">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-semibold">Domains</h1>
          <p className="text-sm text-muted-foreground">
            Each domain gets its own agent, knowledge base and embed widget.
          </p>
        </div>

        <CreateDomainButton />
      </div>

      <div className="space-y-4">
        {domains.map((domain, index) => (
          <Card key={domain.id}>
            <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
              <div className="flex min-w-0 items-start gap-3">
                <DomainLogo
                  name={domain.name}
                  logoUrl={domain.logoUrl}
                  size="md"
                />
                <div className="min-w-0 space-y-1.5">
                  {/* The way into a domain's tabs. Without this the list is a
                      dead end: the only route in would be the sidebar. */}
                  <CardTitle className="truncate">
                    <Link
                      href={`${APP_ROUTES.DASHBOARD_DOMAINS}?domainId=${domain.id}`}
                      className="hover:underline underline-offset-4"
                    >
                      {domain.name}
                    </Link>
                  </CardTitle>
                  <CardDescription>
                    {PLAN_DISPLAY_NAMES[domain.plan]} plan · {domain.slug}
                  </CardDescription>
                </div>
              </div>

              <DomainCardMenu
                domainId={domain.id}
                domainName={domain.name}
                businessType={domain.businessType}
                widgetVariant={domain.widgetVariant}
                plan={domain.plan}
              />
            </CardHeader>
            <CardContent className="space-y-4">
              {embedConfigs[index] && (
                <EmbedSnippet
                  domainId={domain.id}
                  widgetUrl={embedConfigs[index].widgetUrl}
                  slug={embedConfigs[index].slug}
                  secret={embedConfigs[index].secret}
                  variant={embedConfigs[index].variant}
                />
              )}
            </CardContent>
          </Card>
        ))}
        {domains.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No domains yet — click &quot;New domain&quot; to get started.
          </p>
        )}
      </div>

      {preview && previewDomain && (
        <WidgetPreviewSwitcher
          slug={preview.slug}
          secret={preview.secret}
          domainName={previewDomain.name}
          savedVariant={preview.variant}
        />
      )}
    </div>
  );
}
