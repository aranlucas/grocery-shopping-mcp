import type { PreferredLocation } from "@/domain/shopping.js";
import { fromPromises } from "@test/promise-ports.js";
import { strictFake } from "@test/strict-fake.js";
import { describe, expect, it, vi } from "vitest";
import { Effect, Result, Schema } from "effect";

import type { Props } from "@/utils/request-identity.js";

import { apiError, authError } from "@/errors.js";
import type { PreferredLocationStore } from "@/utils/shopping-store.js";
import type { PromisePort } from "@test/promise-ports.js";
import { tryStorage } from "@/utils/result.js";
import { parseAuthenticatedProps } from "@/utils/request-identity.js";
import { safeJsonParse, safeJsonParseWithSchema } from "@/utils/json.js";
import { resolveLocation } from "@/utils/resolve-location.js";
import { toMcpError } from "@/utils/mcp-result.js";

type AuthTestState = { context: unknown };

const authMock: AuthTestState = { context: undefined };

describe("toMcpError", () => {
  it("converts AppError to MCP error response", () => {
    const result = toMcpError(authError("not authenticated"));
    expect(result).toMatchObject({
      content: [{ type: "text", text: "not authenticated" }],
      isError: true,
    });
  });

  it("shows a client error's provider reason without the raw payload", () => {
    const result = toMcpError(
      apiError(
        "Failed to add items to cart",
        { errors: { reason: "Invalid UPC 123", code: "CART-2216", timestamp: 1 } },
        400,
      ),
    );

    expect(result.content[0]?.text).toBe("Failed to add items to cart: Invalid UPC 123");
  });

  it("hides upstream detail for server errors", () => {
    const result = toMcpError(
      apiError("Failed to search products", { errors: { reason: "db pool exhausted" } }, 503),
    );

    expect(result.content[0]?.text).toBe("Failed to search products");
  });
});

// --- safeJsonParse ---

describe("safeJsonParse", () => {
  it("returns parsed JSON", () => {
    const result = safeJsonParse('{"name":"milk","quantity":2}');

    expect(Result.isSuccess(result)).toBe(true);
    expect(Result.getOrThrow(result)).toEqual({ name: "milk", quantity: 2 });
  });

  it("returns a SyntaxError for malformed JSON", () => {
    const result = safeJsonParse('{"name":');

    expect(Result.isFailure(result)).toBe(true);
    expect(Result.getOrThrow(Result.flip(result))).toBeInstanceOf(SyntaxError);
  });
});

// --- safeJsonParseWithSchema ---

describe("safeJsonParseWithSchema", () => {
  const schema = Schema.Struct({
    name: Schema.String,
    quantity: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0)),
  });

  it("returns validated data for valid JSON matching the schema", () => {
    const result = safeJsonParseWithSchema('{"name":"milk","quantity":2}', schema);

    expect(Result.isSuccess(result)).toBe(true);
    expect(Result.getOrThrow(result)).toEqual({ name: "milk", quantity: 2 });
  });

  it("returns a SyntaxError for malformed JSON", () => {
    const result = safeJsonParseWithSchema('{"name":', schema);

    expect(Result.isFailure(result)).toBe(true);
    expect(Result.getOrThrow(Result.flip(result))).toBeInstanceOf(SyntaxError);
  });

  it("returns a SchemaError for JSON that does not match the schema", () => {
    const result = safeJsonParseWithSchema('{"name":"milk","quantity":0}', schema);

    expect(Result.isFailure(result)).toBe(true);
    expect(Result.getOrThrow(Result.flip(result))).toBeInstanceOf(Schema.SchemaError);
  });
});

// --- getProps ---

describe("getProps", () => {
  it.each(["unknown", "", "  ", " unknown "])("rejects the legacy or invalid identity %j", (id) => {
    authMock.context = {
      props: { id, accessToken: "token", tokenExpiresAt: Date.now() + 1000 },
    };
    expect(() => parseAuthenticatedProps(authMock.context)).toThrow(
      "outside an authenticated MCP request",
    );
  });
  it("returns the props when the request is authenticated", () => {
    const props: Props = {
      id: "user-123",
      accessToken: "token",
      tokenExpiresAt: Date.now() + 30 * 60 * 1000,
    };

    authMock.context = { props };
    expect(parseAuthenticatedProps(authMock.context)).toEqual(props);
  });

  it("throws when there is no auth context (cannot happen behind OAuthProvider)", () => {
    authMock.context = undefined;
    expect(() => parseAuthenticatedProps(authMock.context)).toThrow(
      "outside an authenticated MCP request",
    );
  });

  it("throws when the auth context has no props", () => {
    authMock.context = {};
    expect(() => parseAuthenticatedProps(authMock.context)).toThrow(
      "outside an authenticated MCP request",
    );
  });

  it("throws when id is a number instead of a string", () => {
    authMock.context = {
      props: {
        id: 999,
        accessToken: "token",
        tokenExpiresAt: Date.now() + 1000,
      },
    };
    expect(() => parseAuthenticatedProps(authMock.context)).toThrow(
      "outside an authenticated MCP request",
    );
  });

  it("throws when tokenExpiresAt is missing", () => {
    authMock.context = {
      props: { id: "user-1", accessToken: "token" },
    };
    expect(() => parseAuthenticatedProps(authMock.context)).toThrow(
      "outside an authenticated MCP request",
    );
  });

  it("throws when tokenExpiresAt is a string instead of a number", () => {
    authMock.context = {
      props: {
        id: "user-1",
        accessToken: "token",
        tokenExpiresAt: "not-a-number",
      },
    };
    expect(() => parseAuthenticatedProps(authMock.context)).toThrow(
      "outside an authenticated MCP request",
    );
  });

  it("throws when accessToken is missing", () => {
    authMock.context = {
      props: { id: "user-1", tokenExpiresAt: Date.now() + 1000 },
    };
    expect(() => parseAuthenticatedProps(authMock.context)).toThrow(
      "outside an authenticated MCP request",
    );
  });
});

// --- resolveLocation ---

type PreferredLocationFake = PromisePort<PreferredLocationStore>;

function makeMockUserStorage(preferredLocation: PreferredLocation | null = null) {
  return {
    preferredLocation: {
      get: vi.fn<PreferredLocationFake["get"]>().mockResolvedValue(preferredLocation),
      set: vi.fn<PreferredLocationFake["set"]>(async () => {}),
      delete: vi.fn<PreferredLocationFake["delete"]>(async () => {}),
    },
  };
}

function resolve(preferredLocation: PreferredLocationFake, locationId?: string) {
  return Effect.runPromise(
    Effect.result(resolveLocation(fromPromises(preferredLocation), locationId)),
  );
}

describe("resolveLocation", () => {
  const mockStorage = makeMockUserStorage;

  it("returns Ok with provided locationId without touching storage", async () => {
    const storage = mockStorage();

    const result = await resolve(storage.preferredLocation, "70500847");

    expect(Result.isSuccess(result)).toBe(true);
    expect(Result.getOrThrow(result)).toEqual({ locationId: "70500847" });
    expect(storage.preferredLocation.get).not.toHaveBeenCalled();
  });

  it("falls back to preferred location from storage when no locationId provided", async () => {
    const storage = mockStorage({
      locationId: "70500847",
      locationName: "QFC #815",
      address: "",
      chain: "QFC",
      setAt: "2026-01-01",
    });

    const result = await resolve(storage.preferredLocation);
    expect(Result.isSuccess(result)).toBe(true);
    expect(Result.getOrThrow(result)).toEqual({
      locationId: "70500847",
      locationName: "QFC #815",
    });
  });

  it("returns NOT_FOUND error when no location provided and no preferred location set", async () => {
    const storage = mockStorage(null);
    const result = await resolve(storage.preferredLocation);
    expect(Result.isFailure(result)).toBe(true);
    const error = Result.getOrThrow(Result.flip(result));
    expect(error._tag).toBe("NotFoundError");
    expect(error.message).toContain("No location specified");
  });

  it("returns STORAGE_ERROR when storage read fails", async () => {
    const preferredLocation = strictFake<PreferredLocationFake>({
      get: vi.fn<PreferredLocationFake["get"]>().mockRejectedValue(new Error("KV unavailable")),
    });

    const result = await resolve(preferredLocation);
    expect(Result.isFailure(result)).toBe(true);
    const error = Result.getOrThrow(Result.flip(result));
    expect(error._tag).toBe("StorageError");
    expect(error.message).not.toContain("KV unavailable");
  });
});

// --- tryStorage ---

function settle<A>(operation: string, run: () => PromiseLike<A>) {
  return Effect.runPromise(Effect.result(tryStorage(operation, run)));
}

describe("tryStorage", () => {
  it("captures a synchronous throw", async () => {
    const result = await settle("read", () => {
      throw new Error("sync failure");
    });

    expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
      _tag: "StorageError",
      message: "Could not read. Retry shortly.",
    });
  });

  it("preserves typed adapter failures", async () => {
    const failure = authError("Reconnect the MCP server.");

    const result = await settle("read", () => {
      throw failure;
    });

    expect(Result.getOrThrow(Result.flip(result))).toBe(failure);
    expect(toMcpError(Result.getOrThrow(Result.flip(result)))).toMatchObject({
      structuredContent: {
        error: { code: "AUTH_ERROR", recovery: "reconnect" },
      },
    });
  });

  it("names the operation and keeps the raw failure as a server-side cause", async () => {
    const cause = new Error("D1_ERROR: no such table: pantry_items");

    const result = await settle("save pantry", () => Promise.reject(cause));

    const error = Result.getOrThrow(Result.flip(result));
    expect(error).toMatchObject({ _tag: "StorageError", cause });
    expect(error.message).toContain("save pantry");
    expect(error.message).not.toContain("pantry_items");
  });
});
