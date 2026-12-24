import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import type { ShoppingDatabase } from "../db/effect-d1.js";
import { householdMembers } from "../db/schema.js";
import { notFoundError } from "../errors.js";

/** Says the same whether the household is missing or the shopper is not in it. */
export const noHousehold = (id: string) =>
  notFoundError(`No household ${id}. Call get_households for the ones you are in.`);

type SharedTable = {
  id: AnySQLiteColumn;
  userId: AnySQLiteColumn;
  householdId: AnySQLiteColumn;
};

/**
 * Who may touch a record that is personal or belongs to a household. Every
 * read and write puts these conditions in its own SQL statement, so a removed
 * member loses access with the next statement, including to records they made.
 */
export function householdAccess(db: ShoppingDatabase, userId: string) {
  const memberships = (role?: "owner") =>
    db
      .select({ id: householdMembers.householdId })
      .from(householdMembers)
      .where(
        and(
          eq(householdMembers.userId, userId),
          role ? eq(householdMembers.role, role) : undefined,
        ),
      );

  const personal = (table: SharedTable) => and(isNull(table.householdId), eq(table.userId, userId));

  return {
    /** Personal records of this shopper, and every record of their households. */
    canUse: (table: SharedTable) => or(personal(table), inArray(table.householdId, memberships())),

    /** Taking a record away from a household is for its creator or the household's owner. */
    canTakeAway: (table: SharedTable) =>
      or(
        personal(table),
        inArray(table.householdId, memberships("owner")),
        and(eq(table.userId, userId), inArray(table.householdId, memberships())),
      ),

    /** Selects one row when this shopper is in the household, none otherwise. */
    membership: (householdId: string) =>
      and(eq(householdMembers.householdId, householdId), eq(householdMembers.userId, userId)),

    /** True for a personal target, or a household this shopper is in. */
    canMoveTo: (householdId: string | null) =>
      householdId === null ? undefined : sql`${householdId} IN ${memberships()}`,
  };
}
