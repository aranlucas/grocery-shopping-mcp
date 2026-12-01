import { CoercedNumber, strictStruct } from "../utils/schema.js";
import { registerEffectAppTool } from "../utils/effect-mcp.js";
import type { McpRegistration } from "../utils/effect-mcp.js";
import { Schema, Effect, Result } from "effect";

import type { PreferredLocation } from "../domain/shopping.js";
import type { KrogerClients } from "../services/kroger/client.js";
import type { components as LocationComponents, operations } from "../services/kroger/location.js";
import type { LocationData } from "../app-results.js";
import type { PreferredLocationStore } from "../utils/shopping-store.js";

import { appResult } from "../app-results.js";
import { notFoundError, validationError } from "../errors.js";
import {
  formatPreferredLocationCompact,
  formatStoreDetailMarkdown,
  formatStoreListMarkdown,
} from "../utils/format-response.js";
import { fromApiResponse, safeStorage } from "../utils/result.js";
import { toMcpError } from "../utils/mcp-result.js";
import { APP_VIEW_URI } from "../utils/view-resource.js";
import { storeIdSchema } from "../domain/shopping-schemas.js";

type Location = LocationComponents["schemas"]["locations.location"];

/** Location fields rendered by the store list and detail views. */
function compactLocation(location: Location): LocationData {
  return {
    locationId: location.locationId,
    name: location.name,
    chain: location.chain,
    address: location.address
      ? {
          addressLine1: location.address.addressLine1,
          city: location.address.city,
          state: location.address.state,
          zipCode: location.address.zipCode,
        }
      : undefined,
    phone: location.phone,
    departments: location.departments?.map((department) => ({
      name: department.name,
    })),
  };
}

export type LocationToolDependencies = {
  locationClient: KrogerClients["locationClient"];
  preferredLocation: PreferredLocationStore;
};

export function registerLocationTools(
  server: McpRegistration,
  { locationClient, preferredLocation: preferredLocationStore }: LocationToolDependencies,
): void {
  registerEffectAppTool(
    server,
    "search_stores",
    {
      title: "Search Stores",
      description:
        "Finds Kroger-family stores (Kroger, QFC, Fred Meyer, Ralphs, …) near a zip code, returning each store's storeId, address, and phone. Pass storeId instead to get one store's hours and departments.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: strictStruct({
        zipCode: Schema.optional(Schema.Trim.check(Schema.isBetweenLength(5, 5))).pipe(
          Schema.annotateEncoded({
            description: "5-digit zip code to search near. Ask the user if you don't know it.",
          }),
        ),
        storeId: Schema.optional(storeIdSchema).pipe(
          Schema.annotateEncoded({
            description: "8-character storeId to look up one store's hours and departments",
          }),
        ),
        limit: CoercedNumber.check(Schema.isInt())
          .check(Schema.isGreaterThanOrEqualTo(1))
          .check(Schema.isLessThanOrEqualTo(20))
          .pipe(Schema.withDecodingDefaultType(Effect.sync(() => 5))),
        chain: Schema.optional(Schema.String).pipe(
          Schema.annotateEncoded({
            description:
              "Only return one banner, e.g. 'QFC' or 'KROGER'. Omit to search every banner.",
          }),
        ),
      }).check(
        Schema.makeFilter(
          (input) =>
            Boolean(input.zipCode ?? input.storeId) ||
            'Pass zipCode (5 digits) to search, or storeId for one store. Example: {"zipCode":"98105"}',
        ),
      ),
    },
    (input) =>
      Effect.gen(function* () {
        const { storeId, zipCode, limit, chain } = input;

        if (storeId) {
          return yield* Effect.promise(() => getStoreDetails(storeId));
        }

        if (!zipCode || !/^\d{5}$/.test(zipCode)) {
          return yield* Effect.fail(
            validationError('zipCode must be 5 digits. Example: {"zipCode":"98105"}'),
          );
        }

        const queryParams: operations["SearchLocations"]["parameters"]["query"] = {
          "filter.limit": limit,
          "filter.zipCode.near": zipCode,
        };

        if (chain) {
          queryParams["filter.chain"] = chain;
        }

        const result = yield* Effect.promise(() =>
          fromApiResponse(
            () =>
              locationClient.GET("/v1/locations", {
                params: { query: queryParams },
              }),
            "search locations",
          ).then(Result.map((data) => data?.data ?? [])),
        );

        if (Result.isFailure(result)) {
          return yield* Effect.fail(result.failure);
        }

        const stores = result.success;

        return {
          content: [{ type: "text" as const, text: formatStoreListMarkdown(stores) }],
          ...appResult("search_stores", {
            stores: stores.map(compactLocation),
          }),
        };
      }),
  );

  async function getStoreDetails(storeId: string) {
    const result = await fromApiResponse(
      () =>
        locationClient.GET("/v1/locations/{locationId}", {
          params: { path: { locationId: storeId } },
        }),
      "get location details",
    ).then(
      Result.flatMap((data) => {
        const location = data?.data;

        if (!location) {
          return Result.fail(notFoundError(`No information found for location ID: ${storeId}`));
        }

        return Result.succeed(location);
      }),
    );

    if (Result.isFailure(result)) {
      return toMcpError(result.failure);
    }

    const location = result.success;

    return {
      content: [
        {
          type: "text" as const,
          text: formatStoreDetailMarkdown(location),
        },
      ],
      ...appResult("get_store", { store: compactLocation(location) }),
    };
  }

  registerEffectAppTool(
    server,
    "set_preferred_store",
    {
      title: "Set Preferred Store",
      description:
        "Validates a Kroger/QFC store by its storeId and saves it as the user's preferred store for future product searches, weekly deals, and cart operations. Use the 8-character storeId from search_stores output.",
      _meta: { ui: { resourceUri: APP_VIEW_URI } },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: Schema.Struct({
        storeId: storeIdSchema.pipe(
          Schema.annotateEncoded({ description: "8-character storeId from search_stores" }),
        ),
      }),
    },
    ({ storeId }) =>
      Effect.gen(function* () {
        const result = yield* Effect.promise(() =>
          fromApiResponse(
            () =>
              locationClient.GET("/v1/locations/{locationId}", {
                params: { path: { locationId: storeId } },
              }),
            "get location details",
          ).then((response) => {
            if (Result.isFailure(response)) {
              return Result.fail(response.failure);
            }

            const data = response.success;

            const location = data?.data;

            if (!location) {
              return Result.fail(notFoundError(`No information found for location ID: ${storeId}`));
            }

            const preferredLocation: PreferredLocation = {
              locationId: location.locationId ?? "",
              locationName: location.name ?? "",
              address:
                `${location.address?.addressLine1 ?? ""}, ${location.address?.city ?? ""}, ${location.address?.state ?? ""} ${location.address?.zipCode ?? ""}`.trim(),
              chain: location.chain ?? "",
              setAt: new Date().toISOString(),
            };

            return safeStorage(
              () => preferredLocationStore.set(preferredLocation),
              "save preferred location",
            ).then(
              Result.map(() =>
                Object.assign(
                  {
                    content: [
                      {
                        type: "text" as const,
                        text: `Preferred location set successfully:\n\n${formatPreferredLocationCompact(preferredLocation)}`,
                      },
                    ],
                  },
                  appResult("set_preferred_store", {
                    store: preferredLocation,
                    actionDetail: `Preferred store set to ${preferredLocation.locationName}`,
                  }),
                ),
              ),
            );
          }),
        );

        return Result.isSuccess(result) ? result.success : toMcpError(result.failure);
      }),
  );
}
