import type { PreferredLocation } from "@/domain/shopping.js";
import { strictFake } from "@test/strict-fake.js";
import { describe, expect, it, vi } from "vitest";
import { Result, Schema } from "effect";

import type { Props } from "@/utils/request-identity.js";

import { AppErrorException, apiError, authError } from "@/errors.js";
import { KrogerTokenExpiredError } from "@/services/kroger/client.js";
import type { PreferredLocationStore } from "@/utils/shopping-store.js";
import { fromApiResponse, safeStorage } from "@/utils/result.js";
import { parseAuthenticatedProps } from "@/utils/request-identity.js";
import { safeJsonParse, safeJsonParseWithSchema } from "@/utils/json.js";
import { safeResolveLocationId } from "@/utils/resolve-location.js";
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

// --- fromApiResponse ---

describe("fromApiResponse", () => {
  it("keeps synchronous adapter throws out of the model-facing message", async () => {
    const cause = new Error("adapter failed before fetch");

    const result = await fromApiResponse(() => {
      throw cause;
    }, "read product");

    const error = Result.getOrThrow(Result.flip(result));
    expect(error).toMatchObject({ type: "NETWORK_ERROR", cause });
    expect(error.message).toContain("read product");
    expect(error.message).not.toContain("adapter failed");
  });

  it("preserves typed adapter errors for synchronous and asynchronous failures", async () => {
    const failure = authError("Reconnect the grocery account.");

    const sync = await fromApiResponse(() => {
      throw new AppErrorException(failure);
    }, "read product");

    const async = await fromApiResponse(
      () => Promise.reject(new AppErrorException(failure)),
      "read product",
    );

    expect(Result.getOrThrow(Result.flip(sync))).toBe(failure);
    expect(Result.getOrThrow(Result.flip(async))).toBe(failure);
  });

  it("returns Ok when data present", async () => {
    const result = await fromApiResponse(
      Promise.resolve({
        data: { items: [1, 2, 3] },
        error: undefined,
        response: new Response(null, { status: 200 }),
      }),
      "test api",
    );

    expect(Result.isSuccess(result)).toBe(true);
    expect(Result.getOrThrow(result)).toEqual({ items: [1, 2, 3] });
  });

  it("returns Ok with undefined data for 204 No Content", async () => {
    const result = await fromApiResponse(
      Promise.resolve({
        data: undefined,
        error: undefined,
        response: new Response(null, { status: 204 }),
      }),
      "test api",
    );

    expect(Result.isSuccess(result)).toBe(true);
    expect(Result.getOrThrow(result)).toBeUndefined();
  });

  it("returns Err when error present", async () => {
    const result = await fromApiResponse(
      Promise.resolve({
        data: undefined,
        error: { message: "bad request" },
        response: new Response(null, { status: 400 }),
      }),
      "test api",
    );

    expect(Result.isFailure(result)).toBe(true);
    const error = Result.getOrThrow(Result.flip(result));
    expect(error.type).toBe("API_ERROR");
    expect(error.message).toContain("test api");
    expect(error.type === "API_ERROR" && error.status).toBe(400);
  });

  it("returns Err when response is not ok", async () => {
    const result = await fromApiResponse(
      Promise.resolve({
        data: undefined,
        error: undefined,
        response: new Response(null, { status: 500 }),
      }),
      "test api",
    );

    expect(Result.isFailure(result)).toBe(true);
    const error = Result.getOrThrow(Result.flip(result));
    expect(error.type).toBe("API_ERROR");
    expect(error.type === "API_ERROR" && error.status).toBe(500);
  });

  it("keeps a rejected request's raw text out of the model-facing message", async () => {
    const result = await fromApiResponse(Promise.reject("socket hang up at 10.0.0.4"), "test api");

    const error = Result.getOrThrow(Result.flip(result));
    expect(error).toMatchObject({ type: "NETWORK_ERROR", cause: "socket hang up at 10.0.0.4" });
    expect(error.message).toContain("test api");
    expect(error.message).not.toContain("10.0.0.4");
  });

  it("preserves Kroger expired-token rejections as auth errors", async () => {
    const result = await fromApiResponse(
      Promise.reject(new KrogerTokenExpiredError("Kroger access token has expired. Reconnect.")),
      "search products",
    );

    expect(Result.isFailure(result)).toBe(true);
    const error = Result.getOrThrow(Result.flip(result));
    expect(error.type).toBe("AUTH_ERROR");
    expect(error.message).toBe("Kroger access token has expired. Reconnect.");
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

// --- safeResolveLocationId ---

function makeMockUserStorage(preferredLocation: PreferredLocation | null = null) {
  return {
    preferredLocation: {
      get: vi.fn<PreferredLocationStore["get"]>().mockResolvedValue(preferredLocation),
      set: vi.fn<PreferredLocationStore["set"]>(async () => {}),
      delete: vi.fn<PreferredLocationStore["delete"]>(async () => {}),
    },
  };
}

describe("safeResolveLocationId", () => {
  const mockStorage = makeMockUserStorage;

  it("returns Ok with provided locationId without touching storage", async () => {
    const storage = mockStorage();

    const result = await safeResolveLocationId(storage.preferredLocation, "70500847");

    expect(Result.isSuccess(result)).toBe(true);
    expect(Result.getOrThrow(result)).toEqual({ locationId: "70500847" });
  });

  it("falls back to preferred location from storage when no locationId provided", async () => {
    const storage = mockStorage({
      locationId: "70500847",
      locationName: "QFC #815",
      address: "",
      chain: "QFC",
      setAt: "2026-01-01",
    });

    const result = await safeResolveLocationId(storage.preferredLocation);
    expect(Result.isSuccess(result)).toBe(true);
    expect(Result.getOrThrow(result)).toEqual({
      locationId: "70500847",
      locationName: "QFC #815",
    });
  });

  it("returns NOT_FOUND error when no location provided and no preferred location set", async () => {
    const storage = mockStorage(null);
    const result = await safeResolveLocationId(storage.preferredLocation);
    expect(Result.isFailure(result)).toBe(true);
    const error = Result.getOrThrow(Result.flip(result));
    expect(error.type).toBe("NOT_FOUND");
    expect(error.message).toContain("No location specified");
  });

  it("returns STORAGE_ERROR when storage read fails", async () => {
    const storage = {
      preferredLocation: strictFake<PreferredLocationStore>({
        get: vi.fn<PreferredLocationStore["get"]>().mockRejectedValue(new Error("KV unavailable")),
      }),
    };

    const result = await safeResolveLocationId(storage.preferredLocation);
    expect(Result.isFailure(result)).toBe(true);
    const error = Result.getOrThrow(Result.flip(result));
    expect(error.type).toBe("STORAGE_ERROR");
    expect(error.message).not.toContain("KV unavailable");
  });
});

// --- safeStorage ---

describe("safeStorage", () => {
  it("captures a synchronous throw", async () => {
    const result = await safeStorage(() => {
      throw new Error("sync failure");
    }, "read");

    expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
      type: "STORAGE_ERROR",
      message: "Could not read. Retry shortly.",
    });
  });

  it("preserves typed adapter failures", async () => {
    const failure = authError("Reconnect the MCP server.");

    const result = await safeStorage(() => {
      throw new AppErrorException(failure);
    }, "read");

    expect(Result.getOrThrow(Result.flip(result))).toBe(failure);
    expect(toMcpError(Result.getOrThrow(Result.flip(result)))).toMatchObject({
      structuredContent: {
        error: { code: "AUTH_ERROR", recovery: "reconnect" },
      },
    });
  });
  it("returns Ok with value on success", async () => {
    const result = await safeStorage(() => Promise.resolve([1, 2, 3]), "test");
    expect(Result.isSuccess(result)).toBe(true);
    expect(Result.getOrThrow(result)).toEqual([1, 2, 3]);
  });

  it("names the operation and keeps the raw failure as a server-side cause", async () => {
    const cause = new Error("D1_ERROR: no such table: pantry_items");

    const result = await safeStorage(() => Promise.reject(cause), "save pantry");

    const error = Result.getOrThrow(Result.flip(result));
    expect(error).toMatchObject({ type: "STORAGE_ERROR", cause });
    expect(error.message).toContain("save pantry");
    expect(error.message).not.toContain("pantry_items");
  });
});
