import { cache } from "react";

import { domainsService } from "./domains-service";
import { workspaceService } from "./workspace-service";

/**
 * Request-scoped reads shared by the dashboard layout and its pages. React's
 * cache lives for one server render, so two pages in the same request reuse
 * the layout's domains/workspaces instead of re-querying them.
 */
function headersFromCookie(cookie: string) {
  const requestHeaders = new Headers();
  if (cookie) requestHeaders.set("cookie", cookie);
  return requestHeaders;
}

const cachedDomains = cache(async (cookie: string) =>
  domainsService.listDomains(headersFromCookie(cookie)),
);

const cachedWorkspaces = cache(async (cookie: string) =>
  workspaceService.listWorkspaces(headersFromCookie(cookie)),
);

const cachedActivePlan = cache(async (cookie: string) =>
  workspaceService.getActiveWorkspacePlan(headersFromCookie(cookie)),
);

export function listDomainsForDashboard(requestHeaders: Headers) {
  return cachedDomains(requestHeaders.get("cookie") ?? "");
}

export function listWorkspacesForDashboard(requestHeaders: Headers) {
  return cachedWorkspaces(requestHeaders.get("cookie") ?? "");
}

export function getActiveWorkspacePlanForDashboard(requestHeaders: Headers) {
  return cachedActivePlan(requestHeaders.get("cookie") ?? "");
}
