import { describe, expect, it } from "vitest";

import {
  ApiError,
  apiError,
  formatAppError,
  NetworkError,
  networkError,
  StorageError,
  storageError,
} from "@/errors.js";

describe("error constructors", () => {
  describe("apiError", () => {
    it("creates ApiError with object detail and status", () => {
      const e = apiError("api failed", { status: 500 }, 500);
      expect(e).toEqual(
        new ApiError({
          message: "api failed",
          detail: { status: 500 },
          status: 500,
        }),
      );
    });

    it("stores a string detail as-is", () => {
      const e = apiError("api failed", "string detail");
      expect(e.detail).toBe("string detail");
    });

    it("preserves primitive and callable stringification", () => {
      expect(apiError("failed", false).detail).toBe("false");
      expect(apiError("failed", 42n).detail).toBe("42");
      expect(apiError("failed", Symbol("cause")).detail).toBe("Symbol(cause)");

      const callable = Object.assign(() => {}, {
        [Symbol.toPrimitive]: () => "custom callable cause",
      });

      expect(apiError("failed", callable).detail).toBe("custom callable cause");
    });
  });

  describe("storageError", () => {
    it("creates StorageError with an Error cause", () => {
      const cause = new Error("kv failed");
      const e = storageError("storage issue", cause);
      expect(e).toEqual(
        new StorageError({
          message: "storage issue",
          cause,
        }),
      );
    });
  });

  describe("networkError", () => {
    it("creates NetworkError with an Error cause", () => {
      const cause = new Error("net");
      const e = networkError("timeout", cause);
      expect(e).toEqual(
        new NetworkError({
          message: "timeout",
          cause,
        }),
      );
    });
  });
});

describe("formatAppError", () => {
  it("never shows a raw upstream payload", () => {
    expect(formatAppError(apiError("api failed", { code: "ERR" }, 400))).toBe("api failed");
    expect(formatAppError(apiError("api failed", "some string", 400))).toBe("api failed");
  });

  it("shows an OAuth error description for client errors", () => {
    const e = apiError(
      "api failed",
      { error: "invalid_grant", error_description: "Code expired" },
      400,
    );

    expect(formatAppError(e)).toBe("api failed: Code expired");
  });
});
