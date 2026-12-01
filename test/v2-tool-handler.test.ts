import { describe, expect, it, vi } from "vitest";
import { Effect, Schema, SchemaTransformation } from "effect";
import { CoercedNumber } from "@/utils/schema.js";
import {
  wrapV2ToolHandler,
  wrapRawV2ToolHandler,
  type RawToolHandler,
} from "@test/v2-tool-handler.js";

describe("tool test input boundary", () => {
  const config = {
    inputSchema: Schema.Struct({
      quantity: CoercedNumber.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)).pipe(
        Schema.withDecodingDefaultType(Effect.succeed(1)),
      ),
      code: Schema.Trim.pipe(
        Schema.decodeTo(
          Schema.String,
          SchemaTransformation.transform({
            decode: (code) => code.toUpperCase(),
            encode: (code) => code,
          }),
        ),
      ),
    }).check(Schema.makeFilter((input) => input.code !== "FORBIDDEN" || "Forbidden code")),
  };

  it("applies defaults, coercions and transformations before invoking the callback", async () => {
    const handler = vi.fn<RawToolHandler>(async (_args) => ({
      content: [{ type: "text", text: "ok" }],
    }));

    const call = wrapV2ToolHandler(handler, config);
    await call({ code: " milk " });
    expect(handler.mock.calls[0]?.[0]).toEqual({ quantity: 1, code: "MILK" });
    await call({ code: "eggs", quantity: "2" });
    expect(handler.mock.calls[1]?.[0]).toEqual({ quantity: 2, code: "EGGS" });
  });

  it("rejects invalid input before any callback side effect", async () => {
    const handler = vi.fn<RawToolHandler>(async (_args) => ({
      content: [],
    }));

    const call = wrapV2ToolHandler(handler, config);
    await expect(call({ code: "FORBIDDEN" })).rejects.toThrow("Forbidden code");
    await expect(call({ code: "milk", quantity: 0 })).rejects.toThrow("greater than or equal to 1");
    expect(handler).not.toHaveBeenCalled();
  });

  it("makes raw callback testing an explicit separate choice", async () => {
    const handler = vi.fn<RawToolHandler>(async (_args) => ({
      content: [],
    }));

    await wrapRawV2ToolHandler(handler)({ quantity: "unparsed" });
    expect(handler.mock.calls[0]?.[0]).toEqual({ quantity: "unparsed" });
  });
});
