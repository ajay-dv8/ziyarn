/**
 * The one path in this table that ships to a browser: `@repo/widget-core`
 * streams here, and the widget is embedded on third-party pages.
 *
 * Exported on its own so the widget bundle inlines a string. Importing
 * `API_ROUTES` instead pulls the whole table in — bundlers cannot tree-shake a
 * single property off an object literal, which cost widget.js 2 KB. `chat` above
 * points at this same constant, so the two cannot drift.
 */
export const CHAT_PATH = "/api/chat";
/**
 * Visitor-initiated handoff to a human agent. Used when the AI is unavailable
 * or its tokens are exhausted and the visitor asks to speak to a human.
 */
export const CHAT_ESCALATE_PATH = "/api/chat/escalate";

/**
 * Every route handler under `app/api`, named once.
 *
 * This is the HTTP surface, not the service layer. `@repo/api` (services/api)
 * is the in-process domain logic these handlers call; the two share a word, not
 * a purpose. Do not merge them.
 *
 * Two rules:
 *
 * 1. Paths, never URLs. No query strings live here — they differ per caller
 *    (`domainId`, `agentId`, `page`), and one baked-in variant misleads the next
 *    caller into appending a second `?`.
 * 2. Dynamic segments are functions, not templates. `byId(agentId)` is typed;
 *    `` `${API_ROUTES.agents.root}/${id}` `` is the string building this module
 *    exists to remove, and nothing would check the result.
 *
 * The shape mirrors the URL tree: a node with children is an object, a static
 * leaf is a string, a dynamic leaf is a function. `root` is the collection URL
 * and `byId` is its `/:id` child.
 *
 * This lives in a package rather than in `apps/web` because `@repo/widget-core`
 * streams to the chat path; it cannot import an app to learn it.
 */
export const API_ROUTES = {
  agents: {
    root: "/api/agents",
    byId: (agentId: string) => `/api/agents/${agentId}`,
    defaultByAgent: (agentId: string) => `/api/agents/${agentId}/default`,
  },
  analytics: "/api/analytics",
  auth: {
    /** The mount itself: `app/api/auth/[...all]`. Better Auth owns all of it. */
    root: "/api/auth",
    /**
     * Better Auth's own endpoints, not ours. The app reaches them through
     * `authClient` rather than by hand — these are listed to document the mount,
     * so that nobody invents `/api/auth/sign-in/email` as a literal. If you find
     * yourself writing a fetch to one of them, there is a client method for it.
     */
    signInEmail: "/api/auth/sign-in/email",
    signInSocial: "/api/auth/sign-in/social",
    signUpEmail: "/api/auth/sign-up/email",
    requestPasswordReset: "/api/auth/request-password-reset",
    resetPassword: "/api/auth/reset-password",
    sendVerificationEmail: "/api/auth/send-verification-email",
    verifyEmail: "/api/auth/verify-email",
    changePassword: "/api/auth/change-password",
    changeEmail: "/api/auth/change-email",
    deleteUser: "/api/auth/delete-user",
    /** OAuth redirect prefix. Providers append their id: `/callback/google`. */
    callback: "/api/auth/callback",
    /** POST only, despite looking like a link. */
    signOut: "/api/auth/sign-out",
  },
  billing: {
    checkout: "/api/billing/checkout",
    portal: "/api/billing/portal",
    paystack: {
      cancel: "/api/billing/paystack/cancel",
      initialize: "/api/billing/paystack/initialize",
      reconcile: "/api/billing/paystack/reconcile",
      verify: "/api/billing/paystack/verify",
      /** Called by Paystack, never by us. */
      webhook: "/api/billing/paystack/webhook",
    },
  },
  bookings: {
    root: "/api/bookings",
    byId: (bookingId: string) => `/api/bookings/${bookingId}`,
  },
  bookingSettings: {
    root: "/api/booking-settings",
    slots: "/api/booking-settings/slots",
  },
  campaigns: {
    root: "/api/campaigns",
    send: (campaignId: string) => `/api/campaigns/${campaignId}/send`,
    schedule: (campaignId: string) => `/api/campaigns/${campaignId}/schedule`,
    cancelSchedule: (campaignId: string) =>
      `/api/campaigns/${campaignId}/cancel-schedule`,
    /** Called by the scheduler, never by us. */
    processScheduled: "/api/campaigns/process-scheduled",
  },
  chat: {
    root: CHAT_PATH,
    escalate: CHAT_ESCALATE_PATH,
    /** Host-server-only pass exchange; never called from a browser. */
    identity: "/api/chat/identity",
  },
  customers: "/api/customers",
  domains: {
    /** Owner/admin end-user erasure and anonymisation. */
    endUser: (domainId: string, endUserId: string) =>
      `/api/domains/${domainId}/end-users/${endUserId}`,
  },
  /** Public liveness/readiness check used by uptime monitoring. */
  health: "/api/health",
  integrations: {
    databases: "/api/integrations/databases",
    stripeConnect: "/api/integrations/stripe-connect",
  },
  invite: {
    accept: "/api/invite/accept",
  },
  knowledge: {
    upload: "/api/knowledge/upload",
    crawl: "/api/knowledge/crawl",
    byId: (documentId: string) => `/api/knowledge/${documentId}`,
    file: (documentId: string) => `/api/knowledge/${documentId}/file`,
  },
  /**
   * Catch-all: `key` is a slash-separated object path (`<userId>/<id>.png`),
   * not a single segment. Do not encodeURIComponent it.
   */
  logos: (key: string) => `/api/logos/${key}`,
  orders: {
    syncDatabase: "/api/orders/sync-database",
  },
  portal: {
    booking: "/api/portal/booking",
    pay: "/api/portal/pay",
  },
  products: {
    root: "/api/products",
    create: "/api/products/new",
    byId: (productId: string) => `/api/products/${productId}`,
    syncDatabase: "/api/products/sync-database",
  },
  public: {
    bookings: "/api/public/bookings",
    bookingSettings: "/api/public/booking-settings",
    bookingSlots: "/api/public/booking-slots",
  },
  settings: {
    root: "/api/settings",
    password: "/api/settings/password",
  },
  uploads: {
    logo: "/api/uploads/logo",
  },
  usage: "/api/usage",
  webhooks: {
    /** Called by Resend, never by us. */
    resend: "/api/webhooks/resend",
    /** Called by Stripe, never by us. */
    stripe: "/api/webhooks/stripe",
  },
  workspace: {
    root: "/api/workspace",
    byId: (workspaceId: string) => `/api/workspace/${workspaceId}`,
    invite: (workspaceId: string) => `/api/workspace/${workspaceId}/invite`,
    inviteById: (workspaceId: string, inviteId: string) =>
      `/api/workspace/${workspaceId}/invites/${inviteId}`,
    memberById: (workspaceId: string, memberId: string) =>
      `/api/workspace/${workspaceId}/members/${memberId}`,
  },
  teams: {
    root: "/api/teams",
    byId: (teamId: string) => `/api/teams/${teamId}`,
    members: (teamId: string) => `/api/teams/${teamId}/members`,
    invites: (teamId: string) => `/api/teams/${teamId}/invites`,
    acceptInvite: "/api/teams/invites/accept",
  },
} as const;
