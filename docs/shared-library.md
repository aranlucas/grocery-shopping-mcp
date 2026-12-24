# Households and shared lists

A shopper's lists are personal unless they are shared with a household. Everyone in the household can then open and edit them. All of this is available as MCP tools at `/mcp` with the normal sign-in; there is no separate API.

Results below are the tools' `structuredContent`. Times are ISO 8601 UTC strings. IDs never change. Clients should ignore fields they don't know: fields are added, never renamed.

## Who can do what

| Action                                                          | Personal list | Household list                           |
| --------------------------------------------------------------- | ------------- | ---------------------------------------- |
| Open, edit, rename, archive, restore, copy, check, add to cart  | Its shopper   | Any member                               |
| Delete, make personal, move to another household                | Its shopper   | Its creator while a member, or any owner |
| Invite, cancel an invite, rename the household, remove a member | n/a           | Any owner                                |

- Anyone else gets `NOT_FOUND`, the same as for an ID that does not exist. A member without the right role gets `FORBIDDEN`.
- Each statement checks membership in the database, so removing a member takes effect with their next call, including for lists they made. Those lists stay in the household. Removing someone also cancels every invite code, so they cannot rejoin with an old one.
- When the last owner leaves, the longest-standing member becomes an owner. The last member can leave only once the household holds no lists, archived ones included; the household is then deleted.
- Members see each other's chosen name and `member_…` ID, never a sign-in ID or email.
- Each person's cart adds go to their own Kroger account. Two members can both add the same list; nothing warns the second one.

## `get_households`

Read-only. Input: `{}`.

```ts
{ households: Household[] }

type Household = {
  id: string; // "hh_…"
  name: string;
  role: "owner" | "member"; // yours
  createdAt: string;
  members: {
    id: string; // "member_…"
    name: string | null;
    role: "owner" | "member";
    joinedAt: string;
    isYou: boolean;
  }[];
  invites: Invite[]; // working codes; always [] unless you are an owner
};

type Invite = {
  code: string; // 8 characters
  createdAt: string;
  expiresAt: string;
  maxUses: number;
  usedCount: number;
};
```

## `manage_household`

Input: `{ change }`, where `change` is one of:

| `change`                                                    | Who    | Notes                                                                   |
| ----------------------------------------------------------- | ------ | ----------------------------------------------------------------------- |
| `{ type: "create", name, yourName? }`                       | Anyone | `name` up to 120 characters, `yourName` up to 60. You become an owner.  |
| `{ type: "join", code, yourName? }`                         | Anyone | Case, spaces and dashes don't matter. Joining twice uses the code once. |
| `{ type: "invite", householdId, maxUses?, expiresInDays? }` | Owner  | 1–100 uses, default 10. 1–30 days, default 7.                           |
| `{ type: "revoke_invite", householdId, code }`              | Owner  |                                                                         |
| `{ type: "update", householdId, name?, yourName? }`         | Member | `name` needs an owner. Pass at least one.                               |
| `{ type: "remove_member", householdId, memberId }`          | Owner  | Not yourself; use `leave`.                                              |
| `{ type: "leave", householdId }`                            | Member |                                                                         |

```ts
{
  household: Household | null; // null after leaving
  invite?: Invite; // only for type "invite"
  actionDetail: string; // one sentence to show
}
```

An unknown or cancelled code is `NOT_FOUND`. An expired or used-up one is `VALIDATION_ERROR`, with a message saying which.

## Lists

`create_shopping_list`, `get_shopping_list` with a `listId` or `name`, and `update_shopping_list` return one list:

```ts
{
  listId: string;
  name: string;
  version: number; // rises by one with every saved change
  createdAt: string;
  updatedAt: string;
  status: "active" | "archived";
  householdId: string | null; // null: personal
  items: {
    id: string;
    productName: string;
    quantity: number;
    checked: boolean;
    upc?: string;
    price?: number;
    notes?: string;
  }[];
  fulfillment?: { storeId: string; modality: "PICKUP" | "DELIVERY" };
}
```

`get_shopping_list` without either, and `delete_shopping_list`, return `{ lists }`, newest change first:

```ts
{
  id: string;
  name: string;
  itemCount: number;
  version: number;
  updatedAt: string;
  status: "active" | "archived";
  householdId: string | null;
  householdName: string | null;
}
[];
```

New inputs; everything that worked before still does:

| Tool                   | Input                            | Meaning                                                              |
| ---------------------- | -------------------------------- | -------------------------------------------------------------------- |
| `create_shopping_list` | `householdId`                    | Share the new list.                                                  |
|                        | `empty: true`                    | Start with no items, in place of `items` or `sourceListId`.          |
| `get_shopping_list`    | `includeArchived: true`          | Archived lists are left out otherwise. A `listId` opens them anyway. |
| `update_shopping_list` | `name`                           | Rename.                                                              |
|                        | `status: "active" \| "archived"` | Archive or restore.                                                  |
|                        | `householdId: string \| null`    | Share with a household, or make personal.                            |
|                        | `expectedVersion`                | The `version` on screen. See below.                                  |

`check_shopping_list` also returns `version`.

## Two people editing

Send the `version` you are showing as `expectedVersion`.

- Edits are compared item by item. If someone else changed the same item since, the edit fails with `VERSION_CONFLICT` (`recovery: "reload"`) and nothing is saved. Changes to other items are kept and yours is added to them.
- Renaming, archiving and sharing need the whole list to be unchanged since that version.
- Household lists require `expectedVersion`, except to add items or check them off, which cannot lose anyone's work. Without it the call fails with `VALIDATION_ERROR`.
- Personal lists accept edits without it, as before.

## Errors

A failed call has `isError: true` and `structuredContent.error: { code, message, recovery }`. A call whose input has the wrong shape has only text.

| `code`             | `recovery`      | When                                                            |
| ------------------ | --------------- | --------------------------------------------------------------- |
| `NOT_FOUND`        | `correct_input` | No such record, or you are not in its household                 |
| `FORBIDDEN`        | `ask_owner`     | You are a member, but this needs an owner or the list's creator |
| `VERSION_CONFLICT` | `reload`        | Someone changed it first; read it again, then retry             |
| `VALIDATION_ERROR` | `correct_input` | The message says what to change                                 |

## Rolling back

The migration adds tables and columns only. A Worker from before this feature ignores them: household lists show to their creator alone, even one who has been removed, and archived lists show as active. Nothing is lost, and rolling forward restores sharing.
