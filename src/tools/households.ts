import { Effect, Schema, SchemaTransformation } from "effect";

import { type Household, type HouseholdInvite, INVITE_CODE_LENGTH } from "../domain/household.js";
import type { HouseholdStore } from "../utils/d1-household-storage.js";
import { registerEffectAppTool, type McpRegistration } from "../utils/effect-mcp.js";
import { getProps } from "../utils/request-identity.js";
import { storage } from "../utils/result.js";
import { CoercedNumber } from "../utils/schema.js";

const householdIdSchema = Schema.Trim.check(Schema.isMinLength(1));

const nameSchema = Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(120));

const yourNameSchema = Schema.optional(
  Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(60)),
).pipe(Schema.annotateEncoded({ description: "What other members see you as" }));

/** Codes are often retyped, so case, spaces and dashes do not matter. */
const inviteCodeSchema = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.isBetweenLength(INVITE_CODE_LENGTH, INVITE_CODE_LENGTH, {
        message: `An invite code has ${INVITE_CODE_LENGTH} letters and digits.`,
      }),
    ),
    SchemaTransformation.transform({
      decode: (code) => code.replaceAll(/[\s-]/gu, "").toUpperCase(),
      encode: (code) => code,
    }),
  ),
);

const wholeNumber = (max: number) =>
  CoercedNumber.check(Schema.isInt()).check(Schema.isBetween({ minimum: 1, maximum: max }));

const householdChangeSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("create"), name: nameSchema, yourName: yourNameSchema }),
  Schema.Struct({ type: Schema.Literal("join"), code: inviteCodeSchema, yourName: yourNameSchema }),
  Schema.Struct({
    type: Schema.Literal("invite"),
    householdId: householdIdSchema,
    maxUses: wholeNumber(100).pipe(Schema.withDecodingDefaultType(Effect.succeed(10))),
    expiresInDays: wholeNumber(30).pipe(Schema.withDecodingDefaultType(Effect.succeed(7))),
  }),
  Schema.Struct({
    type: Schema.Literal("revoke_invite"),
    householdId: householdIdSchema,
    code: inviteCodeSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("update"),
    householdId: householdIdSchema,
    name: Schema.optional(nameSchema),
    yourName: yourNameSchema,
  }).check(
    Schema.makeFilter(
      (change) => Boolean(change.name ?? change.yourName) || "Pass name, yourName or both.",
    ),
  ),
  Schema.Struct({
    type: Schema.Literal("remove_member"),
    householdId: householdIdSchema,
    memberId: Schema.Trim.check(Schema.isMinLength(1)),
  }),
  Schema.Struct({ type: Schema.Literal("leave"), householdId: householdIdSchema }),
]);

export const manageHouseholdInputSchema = Schema.Struct({ change: householdChangeSchema });

type HouseholdChange = (typeof householdChangeSchema)["Type"];

type HouseholdOutcome = {
  /** Null after leaving. */
  household: Household | null;
  invite?: HouseholdInvite;
  actionDetail: string;
};

function describe(household: Household): string {
  const members = household.members.map(
    (member) =>
      `${member.name ?? "unnamed"}${member.isYou ? " (you)" : ""}, ${member.role}, memberId=${member.id}`,
  );

  const invites = household.invites.map(
    (invite) =>
      `Invite ${invite.code}: used ${invite.usedCount} of ${invite.maxUses}, expires ${invite.expiresAt}`,
  );

  return [
    `"${household.name}" (householdId=${household.id}), you are ${household.role === "owner" ? "an owner" : "a member"}`,
    ...[...members, ...invites].map((line) => `  - ${line}`),
  ].join("\n");
}

function applyChange(households: HouseholdStore, change: HouseholdChange) {
  return Effect.gen(function* () {
    switch (change.type) {
      case "create": {
        const household = yield* households.create(change);

        return { household, actionDetail: `Created household "${household.name}".` };
      }

      case "join": {
        const household = yield* households.join(change.code, change.yourName);

        return { household, actionDetail: `You are in household "${household.name}".` };
      }

      case "invite": {
        const { household, invite } = yield* households.invite(change.householdId, change);

        return {
          household,
          invite,
          actionDetail: `Invite code ${invite.code} works for ${invite.maxUses} people until ${invite.expiresAt}. Anyone with it can join.`,
        };
      }

      case "revoke_invite":
        return {
          household: yield* households.revokeInvite(change.householdId, change.code),
          actionDetail: `Invite ${change.code} no longer works.`,
        };
      case "update":
        return {
          household: yield* households.update(change.householdId, change),
          actionDetail: "Saved.",
        };
      case "remove_member":
        return {
          household: yield* households.removeMember(change.householdId, change.memberId),
          actionDetail:
            "Removed that member. They can no longer open anything shared here, and every invite code was cancelled.",
        };
      case "leave": {
        const left = yield* households.leave(change.householdId);

        return {
          household: null,
          actionDetail: `You left "${left.name}" and can no longer open what is shared there.`,
        };
      }
    }
  }).pipe(Effect.map((outcome): HouseholdOutcome => outcome));
}

const getHouseholdsInputSchema = Schema.Struct({});

export function registerHouseholdTools(server: McpRegistration, households: HouseholdStore): void {
  registerEffectAppTool(
    server,
    "get_households",
    {
      title: "Get Households",
      description:
        "Lists the households the shopper shares groceries with: members, the shopper's role, and, for owners, working invite codes. Use a `householdId` to share lists and recipes.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: getHouseholdsInputSchema,
    },
    () =>
      Effect.gen(function* () {
        yield* getProps;
        const joined = yield* households.list().pipe(storage("read households"));

        return {
          content: [
            {
              type: "text" as const,
              text:
                joined.length > 0
                  ? joined.map(describe).join("\n")
                  : "Not in a household yet. Create one, or join with an invite code, using manage_household.",
            },
          ],
          structuredContent: { households: joined },
        };
      }),
  );

  registerEffectAppTool(
    server,
    "manage_household",
    {
      title: "Manage Household",
      description:
        "Creates a household or changes one: join with a code, invite people, revoke_invite, update names, remove_member, or leave. Only owners invite, revoke, rename and remove. Removing someone ends their access at once and cancels every invite code. Invite, remove or leave only when the shopper asks.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: manageHouseholdInputSchema,
    },
    ({ change }) =>
      Effect.gen(function* () {
        yield* getProps;
        const outcome = yield* applyChange(households, change).pipe(storage("change household"));

        return {
          content: [
            {
              type: "text" as const,
              text: outcome.household
                ? `${outcome.actionDetail}\n${describe(outcome.household)}`
                : outcome.actionDetail,
            },
          ],
          structuredContent: outcome,
        };
      }),
  );
}
