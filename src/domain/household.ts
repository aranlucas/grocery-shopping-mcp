import { Schema } from "effect";

const INVITE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export const INVITE_CODE_LENGTH = 8;

export const householdInviteSchema = Schema.Struct({
  code: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  maxUses: Schema.Finite,
  usedCount: Schema.Finite,
});

export type HouseholdInvite = (typeof householdInviteSchema)["Type"];

export const householdSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The caller's own role. */
  role: Schema.Literals(["owner", "member"]),
  createdAt: Schema.String,
  members: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.NullOr(Schema.String),
        role: Schema.Literals(["owner", "member"]),
        joinedAt: Schema.String,
        isYou: Schema.Boolean,
      }),
    ),
  ),
  /** Codes that still work. Always empty for a caller who is not an owner. */
  invites: Schema.mutable(Schema.Array(householdInviteSchema)),
});

export type Household = (typeof householdSchema)["Type"];

/** Eight characters without look-alikes such as 0 and O; 32 symbols keep every draw uniform. */
export function newInviteCode(): string {
  return Array.from(
    crypto.getRandomValues(new Uint8Array(INVITE_CODE_LENGTH)),
    (byte) => INVITE_ALPHABET[byte % INVITE_ALPHABET.length],
  ).join("");
}
