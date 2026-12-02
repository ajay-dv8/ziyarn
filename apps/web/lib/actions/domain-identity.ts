"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";

import { DomainServiceError } from "@repo/api/domains";
import { PlanLimitError } from "@repo/api/plans";

import { APP_ROUTES } from "@/constants/routes";
import { domainsService } from "@/services/domains-service";

export type IdentityActionResult =
  | {
      ok: true;
      enabled?: boolean;
      key?: string;
      keyPrefix?: string | null;
      keyCreatedAt?: string | null;
    }
  | { ok: false; error: string };

function errorResult(error: unknown): Extract<IdentityActionResult, { ok: false }> {
  if (error instanceof DomainServiceError || error instanceof PlanLimitError) {
    return { ok: false, error: error.message };
  }
  console.error("Unexpected identity settings error:", error);
  return { ok: false, error: "Something went wrong, please try again" };
}

export async function setIdentifiedChatEnabledAction(
  domainId: string,
  enabled: boolean,
): Promise<IdentityActionResult> {
  try {
    const result = await domainsService.setIdentifiedChatEnabled(
      domainId,
      enabled,
      await headers(),
    );
    revalidatePath(APP_ROUTES.DASHBOARD_DOMAINS);
    return { ok: true, ...result };
  } catch (error) {
    return errorResult(error);
  }
}

export async function rotateIdentityKeyAction(
  domainId: string,
): Promise<IdentityActionResult> {
  try {
    const result = await domainsService.rotateIdentityKey(
      domainId,
      await headers(),
    );
    revalidatePath(APP_ROUTES.DASHBOARD_DOMAINS);
    return { ok: true, ...result };
  } catch (error) {
    return errorResult(error);
  }
}
