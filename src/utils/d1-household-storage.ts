import { and, asc, eq, exists, gt, inArray, lt, lte, ne, notExists, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  batchStatement,
  d1Query,
  type BatchQuery,
  type ShoppingDatabase,
} from "../db/effect-d1.js";
import {
  householdInvites,
  householdMembers,
  households,
  recipes,
  shoppingLists,
} from "../db/schema.js";
import { newInviteCode, type Household } from "../domain/household.js";
import { noHousehold } from "./household-access.js";
import { forbiddenError, notFoundError, validationError } from "../errors.js";

type NewHousehold = { name: string; yourName?: string };

type InviteLimits = { maxUses: number; expiresInDays: number };

const DAY_MS = 86_400_000;

const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;

/** Households, members and invites as one signed-in shopper may see and change them. */
export function createD1HouseholdStore(db: ShoppingDatabase, userId: string) {
  const mine = (householdId: string) =>
    and(eq(householdMembers.householdId, householdId), eq(householdMembers.userId, userId));

  const isOwner = (householdId: string) =>
    exists(
      db
        .select({ present: sql`1` })
        .from(householdMembers)
        .where(and(mine(householdId), eq(householdMembers.role, "owner"))),
    );

  const batch = (queries: BatchQuery[]) =>
    db.$client.batch(queries.map((query) => batchStatement(db, query)));

  const read = (householdId?: string) =>
    Effect.gen(function* () {
      const joined = yield* db
        .select({
          id: households.id,
          name: households.name,
          createdAt: households.createdAt,
          role: householdMembers.role,
        })
        .from(householdMembers)
        .innerJoin(households, eq(households.id, householdMembers.householdId))
        .where(
          and(
            eq(householdMembers.userId, userId),
            householdId === undefined ? undefined : eq(households.id, householdId),
          ),
        )
        .orderBy(asc(households.createdAt), asc(households.id))
        .all();

      const ids = joined.map(({ id }) => id);
      const owned = joined.filter(({ role }) => role === "owner").map(({ id }) => id);

      const [members, invites] = yield* Effect.all([
        ids.length > 0
          ? db
              .select()
              .from(householdMembers)
              .where(inArray(householdMembers.householdId, ids))
              .orderBy(asc(householdMembers.joinedAt), asc(householdMembers.memberId))
              .all()
          : Effect.succeed([]),
        owned.length > 0
          ? db
              .select()
              .from(householdInvites)
              .where(
                and(
                  inArray(householdInvites.householdId, owned),
                  gt(householdInvites.expiresAt, new Date().toISOString()),
                  lt(householdInvites.usedCount, householdInvites.maxUses),
                ),
              )
              .orderBy(asc(householdInvites.createdAt), asc(householdInvites.code))
              .all()
          : Effect.succeed([]),
      ]);

      return joined.map(({ id, name, role, createdAt }): Household => ({
        id,
        name,
        role,
        createdAt,
        members: members
          .filter((member) => member.householdId === id)
          .map((member) => ({
            id: member.memberId,
            name: member.name,
            role: member.role,
            joinedAt: member.joinedAt,
            isYou: member.userId === userId,
          })),
        invites: invites
          .filter((invite) => invite.householdId === id)
          .map(({ householdId: _householdId, ...invite }) => invite),
      }));
    });

  const get = (householdId: string) =>
    Effect.gen(function* () {
      const [household] = yield* read(householdId);

      return household ?? (yield* Effect.fail(noHousehold(householdId)));
    });

  /** The reason an owner's write matched nothing, for a caller who may not be one. */
  const requireOwner = (householdId: string) =>
    Effect.gen(function* () {
      const household = yield* get(householdId);

      if (household.role !== "owner") {
        return yield* Effect.fail(
          forbiddenError(`Only an owner of "${household.name}" can do that. Ask them to do it.`),
        );
      }

      return household;
    });

  const create = (input: NewHousehold) =>
    Effect.gen(function* () {
      const id = newId("hh");
      const createdAt = new Date().toISOString();

      yield* batch([
        db.insert(households).values({ id, name: input.name, createdAt }),
        db.insert(householdMembers).values({
          householdId: id,
          userId,
          memberId: newId("member"),
          name: input.yourName ?? null,
          role: "owner",
          joinedAt: createdAt,
        }),
      ]);

      return yield* get(id);
    });

  const update = (householdId: string, input: Partial<NewHousehold>) =>
    Effect.gen(function* () {
      yield* input.name === undefined ? get(householdId) : requireOwner(householdId);
      const writes: BatchQuery[] = [];

      if (input.name !== undefined) {
        writes.push(
          db
            .update(households)
            .set({ name: input.name })
            .where(and(eq(households.id, householdId), isOwner(householdId))),
        );
      }

      if (input.yourName !== undefined) {
        writes.push(
          db.update(householdMembers).set({ name: input.yourName }).where(mine(householdId)),
        );
      }

      yield* batch(writes);

      return yield* get(householdId);
    });

  const invite = (householdId: string, input: InviteLimits) =>
    Effect.gen(function* () {
      yield* requireOwner(householdId);
      const code = newInviteCode();
      const now = Date.now();
      const createdAt = new Date(now).toISOString();
      const expiresAt = new Date(now + input.expiresInDays * DAY_MS).toISOString();

      yield* batch([
        db
          .delete(householdInvites)
          .where(
            and(
              eq(householdInvites.householdId, householdId),
              or(
                lte(householdInvites.expiresAt, createdAt),
                sql`${householdInvites.usedCount} >= ${householdInvites.maxUses}`,
              ),
            ),
          ),
        db.insert(householdInvites).select(
          db
            .select({
              code: sql<string>`${code}`.as("code"),
              householdId: householdMembers.householdId,
              createdAt: sql<string>`${createdAt}`.as("created_at"),
              expiresAt: sql<string>`${expiresAt}`.as("expires_at"),
              maxUses: sql<number>`${input.maxUses}`.as("max_uses"),
              usedCount: sql<number>`0`.as("used_count"),
            })
            .from(householdMembers)
            .where(and(mine(householdId), eq(householdMembers.role, "owner"))),
        ),
      ]);

      const household = yield* requireOwner(householdId);
      const created = household.invites.find((candidate) => candidate.code === code);

      return created
        ? { household, invite: created }
        : yield* Effect.fail(noHousehold(householdId));
    });

  const revokeInvite = (householdId: string, code: string) =>
    Effect.gen(function* () {
      yield* requireOwner(householdId);

      const revoked = yield* db
        .delete(householdInvites)
        .where(
          and(
            eq(householdInvites.code, code),
            eq(householdInvites.householdId, householdId),
            isOwner(householdId),
          ),
        )
        .returning({ code: householdInvites.code })
        .get();

      if (!revoked) {
        return yield* Effect.fail(
          notFoundError(`No invite ${code} for this household. It may have expired already.`),
        );
      }

      return yield* get(householdId);
    });

  const join = (code: string, yourName?: string) =>
    Effect.gen(function* () {
      const memberId = newId("member");
      const now = new Date().toISOString();

      // The new member ID exists only if this insert used the invite, so the
      // count rises once per person even when several join at the same moment.
      yield* batch([
        db
          .insert(householdMembers)
          .select(
            db
              .select({
                householdId: householdInvites.householdId,
                userId: sql<string>`${userId}`.as("user_id"),
                memberId: sql<string>`${memberId}`.as("member_id"),
                name: sql<string | null>`${yourName ?? null}`.as("name"),
                role: sql<"member">`'member'`.as("role"),
                joinedAt: sql<string>`${now}`.as("joined_at"),
              })
              .from(householdInvites)
              .where(
                and(
                  eq(householdInvites.code, code),
                  gt(householdInvites.expiresAt, now),
                  lt(householdInvites.usedCount, householdInvites.maxUses),
                ),
              ),
          )
          .onConflictDoNothing(),
        db
          .update(householdInvites)
          .set({ usedCount: sql`${householdInvites.usedCount} + 1` })
          .where(
            and(
              eq(householdInvites.code, code),
              exists(
                db
                  .select({ present: sql`1` })
                  .from(householdMembers)
                  .where(eq(householdMembers.memberId, memberId)),
              ),
            ),
          ),
      ]);

      const used = yield* db
        .select()
        .from(householdInvites)
        .where(eq(householdInvites.code, code))
        .get();

      const [household] = used ? yield* read(used.householdId) : [];

      if (household) {
        return household;
      }

      return yield* Effect.fail(
        used === undefined
          ? notFoundError("No household has that invite code. Check it, or ask for a new one.")
          : validationError(
              used.expiresAt <= now
                ? "That invite has expired. Ask the household owner for a new one."
                : "That invite has been used up. Ask the household owner for a new one.",
            ),
      );
    });

  const others = (householdId: string) =>
    exists(
      db
        .select({ present: sql`1` })
        .from(sql`${householdMembers} AS other`)
        .where(sql`other.household_id = ${householdId} AND other.user_id <> ${userId}`),
    );

  const holdsNothing = (householdId: string) =>
    and(
      ...[shoppingLists, recipes].map((table) =>
        notExists(
          db
            .select({ present: sql`1` })
            .from(table)
            .where(eq(table.householdId, householdId)),
        ),
      ),
    );

  const leave = (householdId: string) =>
    Effect.gen(function* () {
      const household = yield* get(householdId);

      const [left] = yield* batch([
        db
          .delete(householdMembers)
          .where(and(mine(householdId), or(others(householdId), holdsNothing(householdId))))
          .returning({ id: householdMembers.memberId }),
        // A household always has an owner: the longest-standing member takes over.
        db
          .update(householdMembers)
          .set({ role: "owner" })
          .where(
            sql`${householdMembers.memberId} = (
              SELECT heir.member_id FROM ${householdMembers} AS heir
              WHERE heir.household_id = ${householdId}
              ORDER BY heir.joined_at, heir.member_id LIMIT 1
            ) AND NOT EXISTS (
              SELECT 1 FROM ${householdMembers} AS current_owner
              WHERE current_owner.household_id = ${householdId} AND current_owner.role = 'owner'
            )`,
          ),
        db.delete(households).where(
          and(
            eq(households.id, householdId),
            notExists(
              db
                .select({ present: sql`1` })
                .from(householdMembers)
                .where(eq(householdMembers.householdId, householdId)),
            ),
          ),
        ),
      ]);

      if (left.length === 0) {
        return yield* Effect.fail(
          validationError(
            `You are the last member of "${household.name}" and it still has shared lists or recipes, which nobody could open once you leave. Make them personal, archived ones included, or delete the lists. Then leave.`,
          ),
        );
      }

      return household;
    });

  const removeMember = (householdId: string, memberId: string) =>
    Effect.gen(function* () {
      const household = yield* requireOwner(householdId);
      const member = household.members.find(({ id }) => id === memberId);

      if (!member) {
        return yield* Effect.fail(
          notFoundError(`No member ${memberId} in "${household.name}". Call get_households.`),
        );
      }

      if (member.isYou) {
        return yield* Effect.fail(
          validationError("You cannot remove yourself. Use the leave change instead."),
        );
      }

      // Whoever was removed may still know a working code, so every code stops too.
      yield* batch([
        db
          .delete(householdInvites)
          .where(and(eq(householdInvites.householdId, householdId), isOwner(householdId))),
        db.delete(householdMembers).where(
          and(
            eq(householdMembers.householdId, householdId),
            eq(householdMembers.memberId, memberId),
            ne(householdMembers.userId, userId),
            sql`EXISTS (
                SELECT 1 FROM ${householdMembers} AS actor
                WHERE actor.household_id = ${householdId} AND actor.user_id = ${userId}
                  AND actor.role = 'owner'
              )`,
          ),
        ),
      ]);

      return yield* get(householdId);
    });

  return {
    list: () => d1Query(read()),
    create: (input: NewHousehold) => d1Query(create(input)),
    update: (id: string, input: Partial<NewHousehold>) => d1Query(update(id, input)),
    invite: (id: string, input: InviteLimits) => d1Query(invite(id, input)),
    revokeInvite: (id: string, code: string) => d1Query(revokeInvite(id, code)),
    join: (code: string, yourName?: string) => d1Query(join(code, yourName)),
    leave: (id: string) => d1Query(leave(id)),
    removeMember: (id: string, memberId: string) => d1Query(removeMember(id, memberId)),
  };
}

export type HouseholdStore = ReturnType<typeof createD1HouseholdStore>;
