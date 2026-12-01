import { Effect } from "effect";
import { Shopper, getProps } from "@/utils/request-identity.js";
import { expect, it } from "vitest";

it("validates the real request context and preserves the numeric contract", async () => {
  await Promise.all(
    [Date.now() + 1000, Number.NaN, Infinity, -Infinity].map(async (tokenExpiresAt) => {
      const props = {
        id: "user-123",
        accessToken: "synthetic",
        tokenExpiresAt,
      };

      await expect(
        Effect.runPromise(getProps.pipe(Effect.provideService(Shopper, props))),
      ).resolves.toEqual(props);
    }),
  );
});
