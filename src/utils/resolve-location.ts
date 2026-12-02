import { Effect } from "effect";
import { type AppError, notFoundError } from "../errors.js";
import type { PreferredLocationStore } from "./shopping-store.js";
import { storage } from "./result.js";

export type ResolvedLocation = { locationId: string; locationName?: string };

/** The requested store, or the shopper's preferred store when none is given. */
export function resolveLocation(
  preferredLocation: PreferredLocationStore,
  locationId?: string,
): Effect.Effect<ResolvedLocation, AppError> {
  if (locationId) {
    return Effect.succeed({ locationId });
  }

  return preferredLocation.get().pipe(
    storage("fetch preferred location"),
    Effect.flatMap((location) =>
      location
        ? Effect.succeed({ locationId: location.locationId, locationName: location.locationName })
        : Effect.fail(
            notFoundError(
              "No location specified and no preferred store set. Please provide a locationId or set your preferred store using set_preferred_store.",
            ),
          ),
    ),
  );
}
