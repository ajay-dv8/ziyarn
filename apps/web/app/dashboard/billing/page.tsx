import type { Metadata } from "next";
import { headers } from "next/headers";

import { getPlanLimits, PLAN_DISPLAY_NAMES } from "@repo/api/plans";
import { formatPlanPrice } from "@repo/api/paystack";
import { Button } from "@repo/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@repo/ui/components/card";

import { CancelSubscriptionButton } from "@/components/dashboard/cancel-subscription-button";
import { ManageSubscriptionButton } from "@/components/dashboard/manage-subscription-button";
import { PaystackReturnHandler } from "@/components/dashboard/paystack-return-handler";
import { RestorePlanButton } from "@/components/dashboard/restore-plan-button";
import { UpgradeButton } from "@/components/dashboard/upgrade-button";
import { getActiveWorkspaceAccess } from "@/lib/workspace-access";
import { authService } from "@/services/auth-service";
import { billingService } from "@/services/billing-service";
import { getActiveWorkspacePlanForDashboard } from "@/services/dashboard-data";

export const metadata: Metadata = {
  title: "Billing",
};

const PLANS: Array<{
  id: "standard" | "pro" | "ultimate";
  name: string;
  blurb: string;
}> = [
  { id: "standard", name: "Plus", blurb: "For growing teams" },
  { id: "pro", name: "Business", blurb: "For serious operators" },
  { id: "ultimate", name: "Enterprise", blurb: "For platforms" },
];

function formatLimit(value: number): string {
  if (!Number.isFinite(value)) return "Unlimited";
  return value.toLocaleString();
}

export default async function BillingPage() {
  const requestHeaders = await headers();
  const session = await authService.getSession(requestHeaders);
  if (!session) {
    return null;
  }
  const [access, plan, fetchedSubscription] = await Promise.all([
    getActiveWorkspaceAccess(requestHeaders),
    getActiveWorkspacePlanForDashboard(requestHeaders),
    billingService.getSubscription(session.user.id),
  ]);
  const limits = getPlanLimits(plan);
  const canManageBilling = access.ok && access.role === "owner";
  const subscription = canManageBilling ? fetchedSubscription : null;

  return (
    <div className="space-y-6">
      {canManageBilling ? <PaystackReturnHandler /> : null}

      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Billing</h1>
        <p className="text-sm text-muted-foreground">
          The workspace owner&apos;s plan sets the limits for every domain in
          this workspace.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Current plan</CardTitle>
          <CardDescription>
            {plan === "free"
              ? "This workspace is on the free plan."
              : `This workspace is on the ${PLAN_DISPLAY_NAMES[plan]} plan — every domain in it gets these limits.`}
            {subscription?.status === "active"
              ? ` Subscription ${subscription.status}${
                  subscription.currentPeriodEnd
                    ? `, renews ${subscription.currentPeriodEnd.toLocaleDateString("en-US")}`
                    : ""
                }.`
              : ""}
            {canManageBilling
              ? ""
              : " Only the workspace owner can change billing."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <ul className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <li className="rounded-lg border p-3">
              <p className="text-xs text-muted-foreground">Domains</p>
              <p className="text-lg font-semibold">{formatLimit(limits.maxDomains)} max</p>
            </li>
            <li className="rounded-lg border p-3">
              <p className="text-xs text-muted-foreground">AI credits / month</p>
              <p className="text-lg font-semibold">{formatLimit(limits.creditsPerMonth)}</p>
            </li>
            <li className="rounded-lg border p-3">
              <p className="text-xs text-muted-foreground">Conversations / day</p>
              <p className="text-lg font-semibold">{formatLimit(limits.conversationsPerDay)}</p>
            </li>
            <li className="rounded-lg border p-3">
              <p className="text-xs text-muted-foreground">Emails / month</p>
              <p className="text-lg font-semibold">{formatLimit(limits.emailsPerMonth)}</p>
            </li>
          </ul>
        </CardContent>
      </Card>

      <div className="grid gap-4 sm:grid-cols-3">
        {PLANS.map((planOption) => (
          <Card
            key={planOption.id}
            className={plan === planOption.id ? "border-primary" : undefined}
          >
            <CardHeader>
              <CardTitle>{planOption.name}</CardTitle>
              <CardDescription>{planOption.blurb}</CardDescription>
              <p className="text-2xl font-semibold tracking-tight">
                {formatPlanPrice(planOption.id)}
              </p>
            </CardHeader>
            <CardContent>
              {canManageBilling ? (
                <UpgradeButton
                  plan={planOption.id}
                  label="Upgrade"
                  current={plan === planOption.id}
                  email={session.user.email}
                />
              ) : (
                <p className="text-sm text-muted-foreground">
                  Only the workspace owner can change the plan.
                </p>
              )}
            </CardContent>
          </Card>
        ))}
      </div>

      <Card className={plan === "custom" ? "border-primary" : undefined}>
        <CardHeader>
          <CardTitle>Custom</CardTitle>
          <CardDescription>Tailored for your needs</CardDescription>
          <p className="text-2xl font-semibold tracking-tight">Custom pricing</p>
        </CardHeader>
        <CardContent>
          {plan === "custom" ? (
            <Button variant="secondary" disabled className="w-full">
              Current plan
            </Button>
          ) : (
            <Button render={<a href="mailto:sales@ziyarn.com" />} className="w-full">
              Contact Sales
            </Button>
          )}
        </CardContent>
      </Card>

      {canManageBilling &&
      subscription?.customerSubscriptionCode &&
      subscription.status !== "canceled" ? (
        <Card>
          <CardHeader>
            <CardTitle>Manage subscription</CardTitle>
            <CardDescription>
              Cancel your Paystack subscription. Your domains revert to the
              free plan immediately.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <CancelSubscriptionButton />
          </CardContent>
        </Card>
      ) : canManageBilling && subscription?.stripeCustomerId ? (
        <Card>
          <CardHeader>
            <CardTitle>Manage subscription</CardTitle>
            <CardDescription>
              Cancel, switch plans or update your payment method.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ManageSubscriptionButton />
          </CardContent>
        </Card>
      ) : null}

      {canManageBilling &&
      plan === "free" &&
      subscription?.status !== "active" ? (
        <Card>
          <CardHeader>
            <CardTitle>Restore a payment</CardTitle>
            <CardDescription>
              If a Paystack payment went through but your plan did not change,
              restore it here.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <RestorePlanButton email={session.user.email} />
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
