import { randomBytes } from "node:crypto";

import { and, count, eq, inArray, sql } from "drizzle-orm";

import type { Database } from "@repo/database";
import {
  teams,
  teamMembers,
  workspaces,
  workspaceMembers,
  workspaceInvites,
} from "@repo/database/schema/workspaces";
import { user } from "@repo/database/schema/auth";
import { domains } from "@repo/database/schema/domains";
import { subscriptions } from "@repo/database/schema/billing";
import {
  assertCanAddMember,
  assertCanCreateWorkspace,
  getPlanLimits,
} from "@repo/api/plans";
import {
  planForSubscription,
  resolveUserPlan,
  resolveWorkspacePlan,
} from "@repo/api/workspaces/plan";
import { resolveActiveWorkspaceId } from "@repo/api/workspaces/active";
import { APP_ROUTES, absoluteUrl } from "@repo/routes";
import type { Plan } from "@repo/api/plans/schemas";
import {
  createWorkspaceSchema,
  renameWorkspaceSchema,
  inviteMemberSchema,
  updateMemberRoleSchema,
  transferWorkspaceOwnershipSchema,
  acceptInviteSchema,
  type CreateWorkspaceInput,
  type RenameWorkspaceInput,
  type InviteMemberInput,
  type UpdateMemberRoleInput,
  type TransferWorkspaceOwnershipInput,
  type AcceptInviteInput,
} from "@repo/api/workspaces/schemas";

export type SessionWithUser = {
  user: { id: string };
} | null;

export class WorkspaceServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceServiceError";
  }
}

const unauthorized = () =>
  new WorkspaceServiceError(401, "UNAUTHORIZED", "You must be signed in");

const forbidden = () =>
  new WorkspaceServiceError(
    403,
    "FORBIDDEN",
    "You do not have access to this workspace",
  );

const notFound = () =>
  new WorkspaceServiceError(404, "NOT_FOUND", "Workspace not found");

const inviteNotFound = () =>
  new WorkspaceServiceError(404, "INVITE_NOT_FOUND", "Invite not found");

const memberNotFound = () =>
  new WorkspaceServiceError(404, "MEMBER_NOT_FOUND", "Member not found");

const inviteExpired = () =>
  new WorkspaceServiceError(410, "INVITE_EXPIRED", "This invite has expired");

const inviteConflict = () =>
  new WorkspaceServiceError(
    409,
    "INVITE_CONFLICT",
    "This person is already a member",
  );

/** Admins manage members and viewers; only the owner manages admins. */
const ownerRequired = (action: string) =>
  new WorkspaceServiceError(
    403,
    "OWNER_REQUIRED",
    `Only the workspace owner can ${action}`,
  );

const cannotRemoveOwner = () =>
  new WorkspaceServiceError(
    400,
    "CANNOT_REMOVE_OWNER",
    "Cannot remove the workspace owner",
  );

const cannotChangeOwnerRole = () =>
  new WorkspaceServiceError(
    400,
    "CANNOT_CHANGE_OWNER_ROLE",
    "Cannot change the owner's role",
  );

const cannotTransferToSelf = () =>
  new WorkspaceServiceError(
    400,
    "CANNOT_TRANSFER_TO_SELF",
    "You already own this workspace",
  );

const transferTargetNotEligible = () =>
  new WorkspaceServiceError(
    400,
    "TRANSFER_TARGET_NOT_ELIGIBLE",
    "Promote this member to admin or member before transferring ownership",
  );

const ownerMismatch = () =>
  new WorkspaceServiceError(
    409,
    "OWNER_MISMATCH",
    "Workspace ownership is inconsistent. Contact support.",
  );

function generateInviteToken(): string {
  return randomBytes(32).toString("hex");
}

/** Invite links are absolute so they work pasted into any mail client. */
function appBaseUrl(): string {
  return (
    process.env.BASE_APP_URL ??
    process.env.NEXT_PUBLIC_BETTER_AUTH_URL ??
    process.env.BETTER_AUTH_URL ??
    "http://localhost:3000"
  ).replace(/\/$/, "");
}

export function inviteUrl(token: string): string {
  return `${absoluteUrl(appBaseUrl(), APP_ROUTES.ACCEPT_INVITE)}?token=${encodeURIComponent(token)}`;
}

/** How long an invite stays acceptable. */
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Workspace service: manages workspaces, members, and invites.
 * Each workspace owns domains and has a plan applied to all its domains.
 */
export function createWorkspaceService(deps: {
  db: Database;
  getSession: (headers: Headers) => Promise<SessionWithUser>;
}) {
  const { db, getSession } = deps;

  /** Finds a workspace the user is a member of. */
  const requireWorkspaceMembership = async (
    workspaceId: string,
    userId: string,
  ) => {
    const [membership] = await db
      .select()
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, userId),
        ),
      )
      .limit(1);

    if (!membership) throw forbidden();
    return membership;
  };

  /** Finds a workspace and verifies the user is an admin or owner. */
  const requireWorkspaceAdmin = async (
    workspaceId: string,
    userId: string,
  ) => {
    const membership = await requireWorkspaceMembership(workspaceId, userId);
    if (membership.role !== "owner" && membership.role !== "admin") {
      throw forbidden();
    }
    return membership;
  };

  /** Destructive workspace actions are owner-only. */
  const requireWorkspaceOwner = async (
    workspaceId: string,
    userId: string,
    action: string,
  ) => {
    const membership = await requireWorkspaceMembership(workspaceId, userId);
    if (membership.role !== "owner") {
      throw ownerRequired(action);
    }
    return membership;
  };

  /** Finds a workspace by ID. */
  const requireWorkspace = async (workspaceId: string) => {
    const [workspace] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);

    if (!workspace) throw notFound();
    return workspace;
  };

  return {
    /** Lists workspaces the user belongs to. */
    listWorkspaces: async (headers: Headers) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();

      const memberships = await db
        .select({
          workspace: workspaces,
          role: workspaceMembers.role,
          plan: subscriptions.plan,
          subscriptionStatus: subscriptions.status,
        })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
        .leftJoin(subscriptions, eq(subscriptions.ownerId, workspaces.ownerId))
        .where(eq(workspaceMembers.userId, session.user.id))
        // First-joined first: the fallback active workspace is the first row.
        .orderBy(workspaceMembers.createdAt);

      return memberships.map(
        ({ workspace, role, plan, subscriptionStatus }) => ({
          ...workspace,
          role,
          plan: planForSubscription(
            plan && subscriptionStatus
              ? { plan, status: subscriptionStatus }
              : null,
          ),
        }),
      );
    },

    /** Returns a workspace and the caller's role if they are a member. */
    getWorkspace: async (workspaceId: string, headers: Headers) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      const membership = await requireWorkspaceMembership(
        workspaceId,
        session.user.id,
      );
      const workspace = await requireWorkspace(workspaceId);
      return { ...workspace, role: membership.role };
    },

    /** The workspace the dashboard is showing, or null when the user has none. */
    getActiveWorkspaceId: async (headers: Headers) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      return resolveActiveWorkspaceId(db, headers, session.user.id);
    },

    /** The plan whose limits apply to the active workspace. */
    getActiveWorkspacePlan: async (headers: Headers): Promise<Plan> => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      const workspaceId = await resolveActiveWorkspaceId(
        db,
        headers,
        session.user.id,
      );
      return workspaceId ? resolveWorkspacePlan(db, workspaceId) : "free";
    },

    /** Creates a workspace and makes the creator the owner. */
    createWorkspace: async (input: CreateWorkspaceInput, headers: Headers) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      const body = createWorkspaceSchema.parse(input);

      const [existingWorkspaces, plan] = await Promise.all([
        db
          .select({ id: workspaces.id })
          .from(workspaceMembers)
          .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
          .where(eq(workspaceMembers.userId, session.user.id)),
        resolveUserPlan(db, session.user.id),
      ]);

      assertCanCreateWorkspace(getPlanLimits(plan), existingWorkspaces.length);

      // No transaction: the neon-http driver this app connects through has
      // none. Instead the owner row is compensated for — a workspace nobody
      // can administer is worse than no workspace, so it is removed again.
      const [created] = await db
        .insert(workspaces)
        .values({
          name: body.name,
          ownerId: session.user.id,
        })
        .returning();

      if (!created) {
        throw new WorkspaceServiceError(
          500,
          "CREATE_FAILED",
          "Failed to create workspace",
        );
      }

      try {
        await db.insert(workspaceMembers).values({
          workspaceId: created.id,
          userId: session.user.id,
          role: "owner",
        });
      } catch (error) {
        await db.delete(workspaces).where(eq(workspaces.id, created.id));
        throw error;
      }

      return created;
    },

    /** Renames a workspace. Owners and admins may. */
    updateWorkspace: async (
      workspaceId: string,
      input: RenameWorkspaceInput,
      headers: Headers,
    ) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      await requireWorkspaceAdmin(workspaceId, session.user.id);

      const body = renameWorkspaceSchema.parse(input);

      const [updated] = await db
        .update(workspaces)
        .set({ name: body.name, updatedAt: new Date() })
        .where(eq(workspaces.id, workspaceId))
        .returning();

      if (!updated) throw notFound();
      return updated;
    },

    /**
     * Deletes a workspace with its memberships, teams and pending invites (all
     * cascade). Owner-only, and refused while the workspace still has domains:
     * a domain carries conversations, customers and orders, so deleting it is
     * a separate, explicit decision.
     */
    deleteWorkspace: async (workspaceId: string, headers: Headers) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      await requireWorkspaceOwner(
        workspaceId,
        session.user.id,
        "delete this workspace",
      );

      const [domainCountRow] = await db
        .select({ count: count() })
        .from(domains)
        .where(eq(domains.workspaceId, workspaceId));
      if ((domainCountRow?.count ?? 0) > 0) {
        throw new WorkspaceServiceError(
          409,
          "WORKSPACE_NOT_EMPTY",
          "Move or delete this workspace's domains before deleting it",
        );
      }

      await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    },

    /** Lists all members of a workspace. */
    listMembers: async (workspaceId: string, headers: Headers) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      await requireWorkspaceMembership(workspaceId, session.user.id);

      const members = await db
        .select({
          member: workspaceMembers,
          userName: user.name,
          userEmail: user.email,
          userImage: user.image,
        })
        .from(workspaceMembers)
        .innerJoin(user, eq(workspaceMembers.userId, user.id))
        .where(eq(workspaceMembers.workspaceId, workspaceId));

      return members;
    },

    /** Sends an invite to join a workspace. */
    inviteMember: async (
      workspaceId: string,
      input: InviteMemberInput,
      headers: Headers,
    ) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      await requireWorkspaceAdmin(workspaceId, session.user.id);

      const body = inviteMemberSchema.parse(input);
      const workspace = await requireWorkspace(workspaceId);

      // Seats are consumed by members AND pending invites, so both are counted
      // against the plan limit.
      const [plan, memberCountRow, inviteCountRow] = await Promise.all([
        resolveWorkspacePlan(db, workspaceId),
        db
          .select({ memberCount: count() })
          .from(workspaceMembers)
          .where(eq(workspaceMembers.workspaceId, workspaceId)),
        db
          .select({ inviteCount: count() })
          .from(workspaceInvites)
          .where(eq(workspaceInvites.workspaceId, workspaceId)),
      ]);

      assertCanAddMember(
        getPlanLimits(plan),
        (memberCountRow[0]?.memberCount ?? 0) + (inviteCountRow[0]?.inviteCount ?? 0),
      );

      const normalizedEmail = body.email.toLowerCase();

      // Check if already a member
      const [existingUser] = await db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, normalizedEmail))
        .limit(1);

      if (existingUser) {
        const [existingMember] = await db
          .select()
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, workspaceId),
              eq(workspaceMembers.userId, existingUser.id),
            ),
          )
          .limit(1);

        if (existingMember) throw inviteConflict();
      }

      // Check for pending invite
      const [existingInvite] = await db
        .select()
        .from(workspaceInvites)
        .where(
          and(
            eq(workspaceInvites.workspaceId, workspaceId),
            eq(workspaceInvites.email, normalizedEmail),
          ),
        )
        .limit(1);

      // Re-inviting refreshes the existing invite rather than adding a seat,
      // so an owner who mistyped the role does not burn two seats.
      const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
      const savedInvite = existingInvite
        ? (
            await db
              .update(workspaceInvites)
              .set({
                role: body.role,
                token: generateInviteToken(),
                invitedBy: session.user.id,
                expiresAt,
              })
              .where(eq(workspaceInvites.id, existingInvite.id))
              .returning()
          )[0]
        : (
            await db
              .insert(workspaceInvites)
              .values({
                workspaceId,
                email: normalizedEmail,
                role: body.role,
                token: generateInviteToken(),
                invitedBy: session.user.id,
                expiresAt,
              })
              .returning()
          )[0];

      if (!savedInvite) {
        throw new WorkspaceServiceError(
          500,
          "INVITE_FAILED",
          "Failed to create the invite",
        );
      }

      // The accept link is returned rather than emailed here: this module must
      // stay free of SMTP so it never drags nodemailer into a client bundle.
      return {
        invite: savedInvite,
        workspace,
        inviteUrl: inviteUrl(savedInvite.token),
      };
    },

    /** Lists pending invites for a workspace. */
    listInvites: async (workspaceId: string, headers: Headers) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      await requireWorkspaceMembership(workspaceId, session.user.id);

      return db
        .select()
        .from(workspaceInvites)
        .where(eq(workspaceInvites.workspaceId, workspaceId));
    },

    /** Accepts a workspace invite by token. */
    acceptInvite: async (input: AcceptInviteInput, headers: Headers) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      const body = acceptInviteSchema.parse(input);

      const [invite] = await db
        .select()
        .from(workspaceInvites)
        .where(eq(workspaceInvites.token, body.token))
        .limit(1);

      if (!invite) throw inviteNotFound();
      if (new Date(invite.expiresAt) < new Date()) throw inviteExpired();

      // No transaction on this driver, so order the writes so the recoverable
      // failure is harmless: adding the member is idempotent (checked above),
      // and an invite left behind after a failed delete is simply re-accepted.
      const [existingMember] = await db
        .select()
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, invite.workspaceId),
            eq(workspaceMembers.userId, session.user.id),
          ),
        )
        .limit(1);

      if (!existingMember) {
        await db.insert(workspaceMembers).values({
          workspaceId: invite.workspaceId,
          userId: session.user.id,
          role: invite.role,
        });
      }

      await db.delete(workspaceInvites).where(eq(workspaceInvites.id, invite.id));

      return { workspaceId: invite.workspaceId };
    },

    /** Updates a member's role. */
    updateMemberRole: async (
      workspaceId: string,
      input: UpdateMemberRoleInput,
      headers: Headers,
    ) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      const actor = await requireWorkspaceAdmin(workspaceId, session.user.id);

      const body = updateMemberRoleSchema.parse(input);

      const [member] = await db
        .select()
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.id, body.memberId),
          ),
        )
        .limit(1);

      if (!member) throw memberNotFound();
      if (member.role === "owner") throw cannotChangeOwnerRole();

      // Only the owner manages admins. Everyone else manages members and
      // viewers — an admin cannot promote themselves or demote a peer.
      if (member.role === "admin" && actor.role !== "owner") {
        throw ownerRequired("change another admin's role");
      }

      const [updated] = await db
        .update(workspaceMembers)
        .set({ role: body.role })
        .where(eq(workspaceMembers.id, body.memberId))
        .returning();

      return updated;
    },

    /**
     * Hands the workspace to another admin/member and demotes the current
     * owner to admin. The workspace owner drives billing and account deletion,
     * so both records and the cached domain plan move in one statement.
     */
    transferOwnership: async (
      workspaceId: string,
      input: TransferWorkspaceOwnershipInput,
      headers: Headers,
    ) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      await requireWorkspaceOwner(
        workspaceId,
        session.user.id,
        "transfer this workspace",
      );

      const body = transferWorkspaceOwnershipSchema.parse(input);
      const workspace = await requireWorkspace(workspaceId);
      if (workspace.ownerId !== session.user.id) throw ownerMismatch();

      const [target] = await db
        .select()
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.id, body.memberId),
          ),
        )
        .limit(1);

      if (!target) throw memberNotFound();
      if (target.userId === session.user.id) throw cannotTransferToSelf();
      if (target.role !== "admin" && target.role !== "member") {
        throw transferTargetNotEligible();
      }

      const plan = await resolveUserPlan(db, target.userId);

      // neon-http has no interactive transactions. One data-modifying CTE keeps
      // the two memberships, the workspace owner, and cached domain plans in a
      // single atomic statement; the guard rolls everything back if any
      // precondition stopped matching between the reads above and this write.
      try {
        await db.execute(sql`
          with target as (
            update workspace_members
            set role = 'owner'
            where workspace_id = ${workspaceId}
              and id = ${target.id}
              and role in ('admin', 'member')
              and exists (
                select 1
                from workspace_members owner_member
                where owner_member.workspace_id = ${workspaceId}
                  and owner_member.user_id = ${session.user.id}
                  and owner_member.role = 'owner'
              )
              and exists (
                select 1
                from workspaces
                where workspaces.id = ${workspaceId}
                  and workspaces.owner_id = ${session.user.id}
              )
            returning user_id
          ),
          actor as (
            update workspace_members
            set role = 'admin'
            where workspace_id = ${workspaceId}
              and user_id = ${session.user.id}
              and role = 'owner'
              and exists (select 1 from target)
            returning id
          ),
          workspace as (
            update workspaces
            set owner_id = (select user_id from target), updated_at = now()
            where id = ${workspaceId}
              and owner_id = ${session.user.id}
              and exists (select 1 from target)
              and exists (select 1 from actor)
            returning id
          ),
          domain_update as (
            update domains
            set plan = ${plan}, updated_at = now()
            where workspace_id = ${workspaceId}
              and exists (select 1 from workspace)
            returning id
          )
          select 1 / case
            when (select count(*) from target) = 1
              and (select count(*) from actor) = 1
              and (select count(*) from workspace) = 1
            then 1
            else 0
          end
        `);
      } catch (error) {
        // A retried request can commit and then lose the response. Treat the
        // already-completed state as success instead of reporting a failure.
        const [[currentWorkspace], [currentTarget], [currentActor]] =
          await Promise.all([
            db
              .select()
              .from(workspaces)
              .where(eq(workspaces.id, workspaceId))
              .limit(1),
            db
              .select()
              .from(workspaceMembers)
              .where(
                and(
                  eq(workspaceMembers.workspaceId, workspaceId),
                  eq(workspaceMembers.id, target.id),
                ),
              )
              .limit(1),
            db
              .select()
              .from(workspaceMembers)
              .where(
                and(
                  eq(workspaceMembers.workspaceId, workspaceId),
                  eq(workspaceMembers.userId, session.user.id),
                ),
              )
              .limit(1),
          ]);

        if (
          currentWorkspace?.ownerId === target.userId &&
          currentTarget?.role === "owner" &&
          currentActor?.role === "admin"
        ) {
          return { workspaceId, ownerId: target.userId };
        }

        throw error;
      }

      return { workspaceId, ownerId: target.userId };
    },

    /** Removes a member from a workspace. */
    removeMember: async (
      workspaceId: string,
      memberId: string,
      headers: Headers,
    ) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      const actor = await requireWorkspaceAdmin(workspaceId, session.user.id);

      const [member] = await db
        .select()
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.id, memberId),
          ),
        )
        .limit(1);

      if (!member) throw memberNotFound();
      if (member.role === "owner") throw cannotRemoveOwner();
      // Only the owner removes an admin; anyone may remove themselves is not
      // offered here — leaving is a separate, deliberate action.
      if (member.role === "admin" && actor.role !== "owner") {
        throw ownerRequired("remove another admin");
      }

      // Team access is nested inside workspace access. Remove the person from
      // every team here, and hand any team they owned to the workspace owner
      // so the team cannot be left with an owner who has no access.
      const workspace = await requireWorkspace(workspaceId);
      const workspaceTeams = await db
        .select({ id: teams.id })
        .from(teams)
        .where(eq(teams.workspaceId, workspaceId));

      if (workspaceTeams.length > 0) {
        const ownedTeams = await db
          .select({ id: teams.id })
          .from(teams)
          .where(
            and(
              eq(teams.workspaceId, workspaceId),
              eq(teams.ownerId, member.userId),
            ),
          );

        for (const ownedTeam of ownedTeams) {
          const [ownerMembership] = await db
            .select()
            .from(teamMembers)
            .where(
              and(
                eq(teamMembers.teamId, ownedTeam.id),
                eq(teamMembers.userId, workspace.ownerId),
              ),
            )
            .limit(1);

          if (ownerMembership) {
            await db
              .update(teamMembers)
              .set({ role: "owner" })
              .where(eq(teamMembers.id, ownerMembership.id));
          } else {
            await db.insert(teamMembers).values({
              teamId: ownedTeam.id,
              userId: workspace.ownerId,
              role: "owner",
            });
          }

          // Move ownership after the workspace owner has team access, so a
          // failed insert cannot leave the team owned by a non-member.
          await db
            .update(teams)
            .set({ ownerId: workspace.ownerId, updatedAt: new Date() })
            .where(eq(teams.id, ownedTeam.id));
        }

        await db
          .delete(teamMembers)
          .where(
            and(
              eq(teamMembers.userId, member.userId),
              inArray(
                teamMembers.teamId,
                workspaceTeams.map((team) => team.id),
              ),
            ),
          );
      }

      // Domains belong to the workspace, not to the person who created them.
      // Removing a member leaves every domain in place; `domains.ownerId`
      // stays as the creator for audit and no longer decides access.
      await db
        .delete(workspaceMembers)
        .where(eq(workspaceMembers.id, memberId));
    },

    /** Revokes a pending invite. */
    revokeInvite: async (
      workspaceId: string,
      inviteId: string,
      headers: Headers,
    ) => {
      const session = await getSession(headers);
      if (!session) throw unauthorized();
      await requireWorkspaceAdmin(workspaceId, session.user.id);

      await db
        .delete(workspaceInvites)
        .where(
          and(
            eq(workspaceInvites.workspaceId, workspaceId),
            eq(workspaceInvites.id, inviteId),
          ),
        );
    },

    /** Gets the workspace that owns a domain. */
    getWorkspaceForDomain: async (domainId: string) => {
      const [domain] = await db
        .select({ workspaceId: domains.workspaceId })
        .from(domains)
        .where(eq(domains.id, domainId))
        .limit(1);

      if (!domain) return null;

      const [workspace] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, domain.workspaceId))
        .limit(1);

      return workspace ?? null;
    },

    /** Counts members in a workspace. */
    countMembers: async (workspaceId: string) => {
      const [row] = await db
        .select({ count: count() })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.workspaceId, workspaceId));

      return row?.count ?? 0;
    },
  };
}

export type WorkspaceService = ReturnType<typeof createWorkspaceService>;
