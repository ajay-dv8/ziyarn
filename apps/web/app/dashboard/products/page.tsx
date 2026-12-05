import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";

import { getPlanLimits, type Plan } from "@repo/api/plans";
import {
  Card,
  CardContent,
} from "@repo/ui/components/card";

import { CreateProductButton } from "@/components/dashboard/create-product-button";
import { ProductsList } from "@/components/dashboard/products-list";
import { SyncDatabaseProductsButton } from "@/components/dashboard/sync-database-products-button";
import { UpgradeButton } from "@/components/dashboard/upgrade-button";
import { APP_ROUTES } from "@/constants/routes";
import { authService } from "@/services/auth-service";
import { listDomainsForDashboard } from "@/services/dashboard-data";
import { productsService } from "@/services/products-service";
import { settingsService } from "@/services/settings-service";
import { getBusinessTypeConfig } from "@repo/api/domains/business-types";

export const metadata: Metadata = {
  title: "Products",
};

const PLAN_RANK: Record<Plan, number> = {
  free: 0,
  standard: 1,
  pro: 2,
  ultimate: 3,
  custom: 4,
};

export default async function ProductsPage({
  searchParams,
}: {
  searchParams: Promise<{ domainId?: string }>;
}) {
  const requestHeaders = await headers();
  const session = await authService.getSession(requestHeaders);
  if (!session) {
    return null;
  }

  const domains = await listDomainsForDashboard(requestHeaders);
  const plan = domains.reduce<Plan>(
    (best, domain) => (PLAN_RANK[domain.plan] > PLAN_RANK[best] ? domain.plan : best),
    "free",
  );
  const { maxProductsPerDomain } = getPlanLimits(plan);

  const { domainId } = await searchParams;
  const selected = domains.find((domain) => domain.id === domainId) ?? domains[0];
  const domainProducts = selected
    ? await productsService.listProducts({ domainId: selected.id }, requestHeaders)
    : [];

  const settings = await settingsService.getSettings(requestHeaders);
  const businessConfig = getBusinessTypeConfig(selected?.businessType);

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{businessConfig.labels.productsPlural}</h1>
          <p className="text-sm text-muted-foreground">
            Catalog items your agents can sell in chat. Visitors pay through a
            secure portal link.
          </p>
        </div>
        {selected ? (
          <div className="flex flex-wrap items-start gap-2">
            <SyncDatabaseProductsButton domainId={selected.id} />
            <CreateProductButton
              domains={domains.map((domain) => ({ id: domain.id, name: domain.name }))}
              domainId={selected.id}
              defaultCurrency={settings.defaultCurrency}
            />
          </div>
        ) : (
          <UpgradeButton
              plan="standard"
              label="Upgrade to Standard"
              current={false}
              email={session.user.email}
            />
        )}
      </div>

      {domains.length > 1 ? (
        <div className="flex flex-wrap gap-2">
          {domains.map((domain) => (
            <Link
              key={domain.id}
              href={`${APP_ROUTES.DASHBOARD_PRODUCTS}?domainId=${domain.id}`}
              className={`rounded-lg border px-3 py-1.5 text-sm transition-colors ${
                selected?.id === domain.id
                  ? "border-primary bg-primary/10 font-medium text-primary"
                  : "border-input text-muted-foreground hover:text-foreground"
              }`}
            >
              {domain.name}
            </Link>
          ))}
        </div>
      ) : null}

      {!selected ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-2 py-12 text-center">
            <p className="text-sm font-medium">No domains yet</p>
            <p className="text-sm text-muted-foreground">
              Create a domain first, then add products to its catalog.
            </p>
          </CardContent>
        </Card>
      ) : maxProductsPerDomain === 0 ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <p className="text-sm font-medium">Catalog products need a paid plan</p>
            <p className="text-sm text-muted-foreground">
              Upgrade to Plus or above to let your agents sell in chat.
            </p>
            <UpgradeButton
              plan="standard"
              label="Upgrade to Plus"
              current={false}
              email={session.user.email}
            />
          </CardContent>
        </Card>
      ) : domainProducts.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-2 py-12 text-center">
            <p className="text-sm font-medium">No products yet</p>
            <p className="text-sm text-muted-foreground">
              Add your first product to let agents sell it in chat.
            </p>
          </CardContent>
        </Card>
      ) : (
        <ProductsList
          domainId={selected.id}
          products={domainProducts.map((product) => ({
            id: product.id,
            name: product.name,
            description: product.description,
            imageUrl: product.imageUrl,
            productUrl: product.productUrl,
            priceCents: product.priceCents,
            currency: product.currency,
            active: product.active,
            availability: product.availability,
          }))}
        />
      )}
    </div>
  );
}
