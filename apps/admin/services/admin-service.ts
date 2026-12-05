import { eq, sql, desc, count, ilike, and, gte, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  user,
  domains,
  workspaces,
  workspaceMembers,
  agents,
  conversations,
  messages,
  payments,
  subscriptions,
  products,
  bookings,
  customers,
  admins,
} from "@repo/database/schema";

export async function getPlatformStats() {
  const result = await db.execute<{
    users: number;
    domains: number;
    conversations: number;
    payments: number;
    active_subscriptions: number;
    total_revenue: string | number;
  }>(sql`
    select
      (select count(*)::int from ${user}) as users,
      (select count(*)::int from ${domains}) as domains,
      (select count(*)::int from ${conversations}) as conversations,
      (select count(*)::int from ${payments}) as payments,
      (
        select count(*)::int
        from ${subscriptions}
        where ${subscriptions.status} = 'active'
      ) as active_subscriptions,
      (
        select coalesce(sum(${payments.amountMinor}), 0)::bigint
        from ${payments}
        where ${payments.status} = 'paid'
      ) as total_revenue
  `);
  const stats = result.rows[0];

  return {
    users: Number(stats?.users ?? 0),
    domains: Number(stats?.domains ?? 0),
    conversations: Number(stats?.conversations ?? 0),
    payments: Number(stats?.payments ?? 0),
    activeSubscriptions: Number(stats?.active_subscriptions ?? 0),
    totalRevenue: Number(stats?.total_revenue ?? 0),
  };
}

export async function listUsers({
  page = 1,
  search,
  pageSize = 20,
}: {
  page?: number;
  search?: string;
  pageSize?: number;
} = {}) {
  const offset = (page - 1) * pageSize;

  const where = search
    ? and(
        ilike(user.email, `%${search}%`),
      )
    : undefined;

  const [users, [total]] = await Promise.all([
    db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        emailVerified: user.emailVerified,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      })
      .from(user)
      .where(where)
      .orderBy(desc(user.createdAt))
      .limit(pageSize)
      .offset(offset),
    db.select({ count: count() }).from(user).where(where),
  ]);

  const userIds = users.map((userData) => userData.id);
  const userDomains =
    userIds.length === 0
      ? []
      : await db
          .select({ ownerId: domains.ownerId, plan: domains.plan })
          .from(domains)
          .where(inArray(domains.ownerId, userIds));

  const domainsByOwner = new Map<string, Array<{ plan: string }>>();
  for (const domain of userDomains) {
    if (!domain.ownerId) continue;
    const ownerDomains = domainsByOwner.get(domain.ownerId) ?? [];
    ownerDomains.push({ plan: domain.plan });
    domainsByOwner.set(domain.ownerId, ownerDomains);
  }

  const planRank: Record<string, number> = {
    free: 0,
    standard: 1,
    pro: 2,
    ultimate: 3,
    custom: 4,
  };

  const enriched = users.map((userData) => {
    const { updatedAt, ...rest } = userData;
    const ownerDomains = domainsByOwner.get(userData.id) ?? [];
    const bestPlan = ownerDomains.reduce<string>(
      (best, domain) =>
        (planRank[domain.plan] ?? 0) > (planRank[best] ?? 0)
          ? domain.plan
          : best,
      "free",
    );

    return {
      ...rest,
      domainCount: ownerDomains.length,
      plan: bestPlan,
      lastActive: updatedAt,
    };
  });

  return {
    users: enriched,
    total: total?.count ?? 0,
    page,
    pageSize,
  };
}

export async function getUserDetail(userId: string) {
  const [userData] = await db
    .select()
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);

  if (!userData) return null;

  const [userDomains, userWorkspaces, userSubscriptions] = await Promise.all([
    db.select().from(domains).where(eq(domains.ownerId, userId)),
    db
      .select({
        id: workspaces.id,
        name: workspaces.name,
        createdAt: workspaces.createdAt,
      })
      .from(workspaces)
      .innerJoin(
        workspaceMembers,
        eq(workspaceMembers.workspaceId, workspaces.id),
      )
      .where(eq(workspaceMembers.userId, userId)),
    db.select().from(subscriptions).where(eq(subscriptions.ownerId, userId)),
  ]);

  return {
    ...userData,
    domains: userDomains,
    workspaces: userWorkspaces,
    subscriptions: userSubscriptions,
  };
}

export async function listDomains({
  page = 1,
  search,
  plan,
  pageSize = 20,
}: {
  page?: number;
  search?: string;
  plan?: string;
  pageSize?: number;
} = {}) {
  const offset = (page - 1) * pageSize;

  const conditions = [];
  if (search) {
    conditions.push(ilike(domains.name, `%${search}%`));
  }
  if (plan) {
    conditions.push(eq(domains.plan, plan as "free" | "standard" | "pro" | "ultimate" | "custom"));
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [domainList, [total]] = await Promise.all([
    db
      .select({
        id: domains.id,
        name: domains.name,
        slug: domains.slug,
        plan: domains.plan,
        businessType: domains.businessType,
        ownerId: domains.ownerId,
        createdAt: domains.createdAt,
      })
      .from(domains)
      .where(where)
      .orderBy(desc(domains.createdAt))
      .limit(pageSize)
      .offset(offset),
    db.select({ count: count() }).from(domains).where(where),
  ]);

  const domainIds = domainList.map((domain) => domain.id);
  const ownerIds = [
    ...new Set(
      domainList
        .map((domain) => domain.ownerId)
        .filter((ownerId): ownerId is string => Boolean(ownerId)),
    ),
  ];

  const ownersPromise =
    ownerIds.length === 0
      ? Promise.resolve(
          [] as Array<{ id: string; name: string; email: string }>,
        )
      : db
          .select({ id: user.id, name: user.name, email: user.email })
          .from(user)
          .where(inArray(user.id, ownerIds));
  const conversationCountsPromise =
    domainIds.length === 0
      ? Promise.resolve([] as Array<{ domainId: string; count: number }>)
      : db
          .select({ domainId: agents.domainId, count: count() })
          .from(conversations)
          .innerJoin(agents, eq(conversations.agentId, agents.id))
          .where(inArray(agents.domainId, domainIds))
          .groupBy(agents.domainId);

  const [owners, conversationCounts] = await Promise.all([
    ownersPromise,
    conversationCountsPromise,
  ]);

  const ownersById = new Map(owners.map((owner) => [owner.id, owner]));
  const countsByDomain = new Map(
    conversationCounts.map((row) => [row.domainId, row.count]),
  );

  const enriched = domainList.map((domain) => {
    const owner = domain.ownerId ? ownersById.get(domain.ownerId) : undefined;

    return {
      ...domain,
      ownerName: owner?.name ?? "Unknown",
      ownerEmail: owner?.email ?? "Unknown",
      conversationCount: countsByDomain.get(domain.id) ?? 0,
    };
  });

  return {
    domains: enriched,
    total: total?.count ?? 0,
    page,
    pageSize,
  };
}

export async function getDomainDetail(domainId: string) {
  const [domain] = await db
    .select()
    .from(domains)
    .where(eq(domains.id, domainId))
    .limit(1);

  if (!domain) return null;

  const owner = domain.ownerId
    ? (
        await db
          .select({ name: user.name, email: user.email })
          .from(user)
          .where(eq(user.id, domain.ownerId))
          .limit(1)
      )[0]
    : undefined;

  const domainAgents = await db
    .select()
    .from(agents)
    .where(eq(agents.domainId, domainId));

  const [convCount] = await db
    .select({ count: count() })
    .from(conversations)
    .innerJoin(agents, eq(agents.domainId, domainId))
    .where(eq(conversations.agentId, agents.id));

  const [paymentTotal] = await db
    .select({ total: sql<number>`coalesce(sum(${payments.amountMinor}), 0)` })
    .from(payments)
    .where(eq(payments.domainId, domainId));

  const [productCount] = await db
    .select({ count: count() })
    .from(products)
    .where(eq(products.domainId, domainId));

  const [bookingCount] = await db
    .select({ count: count() })
    .from(bookings)
    .where(eq(bookings.domainId, domainId));

  const [customerCount] = await db
    .select({ count: count() })
    .from(customers)
    .where(eq(customers.domainId, domainId));

  return {
    ...domain,
    ownerName: owner?.name ?? "Unknown",
    ownerEmail: owner?.email ?? "Unknown",
    agents: domainAgents,
    conversationCount: convCount?.count ?? 0,
    totalRevenue: paymentTotal?.total ?? 0,
    productCount: productCount?.count ?? 0,
    bookingCount: bookingCount?.count ?? 0,
    customerCount: customerCount?.count ?? 0,
  };
}

export async function listWorkspaces({
  page = 1,
  pageSize = 20,
}: {
  page?: number;
  pageSize?: number;
} = {}) {
  const offset = (page - 1) * pageSize;

  const [workspaceList, [total]] = await Promise.all([
    db
      .select()
      .from(workspaces)
      .orderBy(desc(workspaces.createdAt))
      .limit(pageSize)
      .offset(offset),
    db.select({ count: count() }).from(workspaces),
  ]);

  const workspaceIds = workspaceList.map((workspace) => workspace.id);
  const ownerIds = [
    ...new Set(workspaceList.map((workspace) => workspace.ownerId)),
  ];

  const ownersPromise =
    ownerIds.length === 0
      ? Promise.resolve(
          [] as Array<{ id: string; name: string; email: string }>,
        )
      : db
          .select({ id: user.id, name: user.name, email: user.email })
          .from(user)
          .where(inArray(user.id, ownerIds));
  const memberCountsPromise =
    workspaceIds.length === 0
      ? Promise.resolve([] as Array<{ workspaceId: string; count: number }>)
      : db
          .select({
            workspaceId: workspaceMembers.workspaceId,
            count: count(),
          })
          .from(workspaceMembers)
          .where(inArray(workspaceMembers.workspaceId, workspaceIds))
          .groupBy(workspaceMembers.workspaceId);
  const domainCountsPromise =
    workspaceIds.length === 0
      ? Promise.resolve([] as Array<{ workspaceId: string; count: number }>)
      : db
          .select({ workspaceId: domains.workspaceId, count: count() })
          .from(domains)
          .where(inArray(domains.workspaceId, workspaceIds))
          .groupBy(domains.workspaceId);

  const [owners, memberCounts, domainCounts] = await Promise.all([
    ownersPromise,
    memberCountsPromise,
    domainCountsPromise,
  ]);

  const ownersById = new Map(owners.map((owner) => [owner.id, owner]));
  const membersByWorkspace = new Map(
    memberCounts.map((row) => [row.workspaceId, row.count]),
  );
  const domainsByWorkspace = new Map(
    domainCounts.map((row) => [row.workspaceId, row.count]),
  );

  const enriched = workspaceList.map((workspace) => {
    const owner = ownersById.get(workspace.ownerId);
    return {
      ...workspace,
      ownerName: owner?.name ?? "Unknown",
      ownerEmail: owner?.email ?? "Unknown",
      memberCount: membersByWorkspace.get(workspace.id) ?? 0,
      domainCount: domainsByWorkspace.get(workspace.id) ?? 0,
    };
  });

  return {
    workspaces: enriched,
    total: total?.count ?? 0,
    page,
    pageSize,
  };
}

export async function listConversations({
  page = 1,
  status,
  pageSize = 20,
}: {
  page?: number;
  status?: string;
  pageSize?: number;
} = {}) {
  const offset = (page - 1) * pageSize;

  const where = status ? eq(conversations.status, status as "active" | "escalated" | "resolved" | "closed") : undefined;

  const [conversationList, [total]] = await Promise.all([
    db
      .select({
        id: conversations.id,
        title: conversations.title,
        status: conversations.status,
        visitorId: conversations.visitorId,
        createdAt: conversations.createdAt,
        agentId: conversations.agentId,
        agentName: agents.name,
        domainName: domains.name,
      })
      .from(conversations)
      .innerJoin(agents, eq(conversations.agentId, agents.id))
      .innerJoin(domains, eq(agents.domainId, domains.id))
      .where(where)
      .orderBy(desc(conversations.createdAt))
      .limit(pageSize)
      .offset(offset),
    db.select({ count: count() }).from(conversations).where(where),
  ]);

  const conversationIds = conversationList.map(
    (conversation) => conversation.id,
  );
  const messageCounts =
    conversationIds.length === 0
      ? []
      : await db
          .select({
            conversationId: messages.conversationId,
            count: count(),
          })
          .from(messages)
          .where(inArray(messages.conversationId, conversationIds))
          .groupBy(messages.conversationId);

  const countsByConversation = new Map(
    messageCounts.map((row) => [row.conversationId, row.count]),
  );

  const enriched = conversationList.map((conversation) => ({
    ...conversation,
    messageCount: countsByConversation.get(conversation.id) ?? 0,
  }));

  return {
    conversations: enriched,
    total: total?.count ?? 0,
    page,
    pageSize,
  };
}

export async function getRevenueStats({ days = 30 }: { days?: number } = {}) {
  const since = new Date();
  since.setDate(since.getDate() - days);

  const revenueByDay = await db
    .select({
      date: sql<string>`date(${payments.createdAt})`,
      total: sql<number>`sum(${payments.amountMinor})`,
      count: count(),
    })
    .from(payments)
    .where(
      and(
        eq(payments.status, "paid"),
        gte(payments.createdAt, since),
      ),
    )
    .groupBy(sql`date(${payments.createdAt})`)
    .orderBy(sql`date(${payments.createdAt})`);

  const totalRevenue = await db
    .select({ total: sql<number>`coalesce(sum(${payments.amountMinor}), 0)` })
    .from(payments)
    .where(eq(payments.status, "paid"));

  const revenueByPlan = await db
    .select({
      plan: domains.plan,
      total: sql<number>`sum(${payments.amountMinor})`,
      count: count(),
    })
    .from(payments)
    .innerJoin(domains, eq(domains.id, payments.domainId))
    .where(eq(payments.status, "paid"))
    .groupBy(domains.plan);

  return {
    revenueByDay,
    totalRevenue: totalRevenue[0]?.total ?? 0,
    revenueByPlan,
  };
}

export async function listAdmins() {
  return db
    .select({
      id: admins.id,
      email: admins.email,
      name: admins.name,
      role: admins.role,
      createdAt: admins.createdAt,
    })
    .from(admins)
    .orderBy(desc(admins.createdAt));
}
