import { Result } from "effect";
import { type AppError, notFoundError } from "../errors.js";
import type { PreferredLocationStore } from "./shopping-store.js";
import { safeStorage } from "./result.js";

export type ResolvedLocation = { locationId: string; locationName?: string };

export function safeResolveLocationId(
  preferredLocation: PreferredLocationStore,
  locationId?: string,
): Promise<Result.Result<ResolvedLocation, AppError>> {
  if (locationId) {
    return Promise.resolve(Result.succeed({ locationId }));
  }

  return safeStorage(() => preferredLocation.get(), "fetch preferred location").then(
    Result.flatMap((location) => {
      if (!location) {
        return Result.fail(
          notFoundError(
            "No location specified and no preferred store set. Please provide a locationId or set your preferred store using set_preferred_store.",
          ),
        );
      }

      return Result.succeed({
        locationId: location.locationId,
        locationName: location.locationName,
      });
    }),
  );
}
