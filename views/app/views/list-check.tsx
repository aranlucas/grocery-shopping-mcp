import { type AppData, type ListCheckContent, type ShoppingAppClient } from "../../shared/types.js";

import { useCallback, useMemo, useState } from "react";
import { CircleCheckIcon } from "lucide-react";
import {
  CHECK_STATUSES,
  type CheckStatus,
  type CheckTotals,
  checkTotals,
  swapNoteText,
} from "../../../src/domain/list-check.js";
import { Alert, AlertDescription, AlertTitle } from "../../shared/ui/alert";
import { Badge } from "../../shared/ui/badge";
import { ActionButton, SectionHeader } from "../../shared/components.js";
import { useResettableState } from "../../shared/hooks.js";
import { checkShoppingList, openShoppingList, swapShoppingListItem } from "../tool-calls.js";

type CheckedItem = ListCheckContent["items"][number];

type Swap = CheckedItem["swaps"][number];

type AcceptedSwaps = Record<string, Swap>;

type SwapHandler = (item: CheckedItem, swap: Swap) => Promise<void>;

type ListCheckViewProps = {
  data: ListCheckContent;
  setData: (data: AppData | null) => void;
  app: ShoppingAppClient | null;
  canCallTools: boolean;
};

type SwapRowProps = {
  item: CheckedItem;
  swap: Swap;
  disabled: boolean;
  onSwap: SwapHandler;
};

type CheckedRowProps = {
  item: CheckedItem;
  /** The product this item had before the shopper accepted a swap. */
  swappedFrom?: string;
  modality: ListCheckContent["modality"];
  disabled: boolean;
  onSwap: SwapHandler;
};

type TotalsProps = { totals: CheckTotals; itemCount: number };

type AvailableSummaryProps = { items: CheckedItem[] };

function formatMoney(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** The item as it stands after an accepted swap; the saved price stays for the comparison. */
function withSwap(item: CheckedItem, swap: Swap | undefined): CheckedItem {
  if (!swap) {
    return item;
  }

  return {
    ...item,
    productName: swap.name,
    upc: swap.upc,
    currentPrice: swap.price,
    size: swap.size,
    unitPrice: swap.unitPrice,
    stock: swap.stock,
    status: "available",
    swaps: [],
    swapNote: undefined,
  };
}

const STATUS_TONES = {
  not_sold: "danger",
  out_of_stock: "danger",
  not_offered: "danger",
  price_up: "warning",
  unknown: "muted",
  needs_match: "warning",
  available: "success",
} as const satisfies Record<CheckStatus, string>;

function statusLabel(item: CheckedItem, modality: ListCheckContent["modality"]): string {
  switch (item.status) {
    case "not_sold":
      return "Not sold here";
    case "out_of_stock":
      return "Out of stock";
    case "not_offered":
      return modality === "PICKUP" ? "Not available for pickup" : "Not available for delivery";
    case "price_up":
      return "Price up";
    case "unknown":
      return "Unknown";
    case "needs_match":
      return "Needs Kroger match";
    case "available":
      return { high: "In stock", low: "Low stock", unreported: "Stock not reported" }[
        item.stock ?? "unreported"
      ];
  }
}

function priceText({ savedPrice, currentPrice }: CheckedItem): string {
  if (currentPrice === undefined) {
    return savedPrice === undefined
      ? "Price unavailable"
      : `Price unavailable · was ${formatMoney(savedPrice)}`;
  }

  const now = `${formatMoney(currentPrice)} each`;

  if (savedPrice === undefined) {
    return `${now} · no saved price`;
  }

  const change = currentPrice - savedPrice;

  if (Math.abs(change) < 0.005) {
    return `${now} · no change`;
  }

  return `${now} · was ${formatMoney(savedPrice)} (${change > 0 ? "+" : "−"}${formatMoney(Math.abs(change))})`;
}

function savingText(saving: number | undefined): string {
  if (saving === undefined) {
    return "No price to compare";
  }

  if (saving === 0) {
    return "Same cost";
  }

  return saving > 0 ? `Save ${formatMoney(saving)}` : `${formatMoney(-saving)} more`;
}

function SwapRow({ item, swap, disabled, onSwap }: SwapRowProps) {
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [error, setError] = useState<string | null>(null);

  const handleSwap = useCallback(async () => {
    setState("loading");
    setError(null);

    try {
      // On success the parent shows the new product and this row unmounts.
      await onSwap(item, swap);
    } catch (cause) {
      setState("error");
      setError(cause instanceof Error ? cause.message : "Could not swap that item");
    }
  }, [item, onSwap, swap]);

  return (
    <li className="py-2">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium wrap-break-word text-gray-900">{swap.name}</p>
          <p className="mbs-0.5 text-xs text-gray-500 tabular-nums">
            {[swap.size, formatMoney(swap.price), swap.unitPrice].filter(Boolean).join(" · ")}
          </p>
          <div className="mbs-1 flex flex-wrap gap-1.5">
            <Badge
              variant="outline"
              tone={swap.saving !== undefined && swap.saving > 0 ? "success" : "neutral"}
            >
              {savingText(swap.saving)}
            </Badge>
            {swap.stock !== "high" && (
              <Badge variant="outline" tone="muted">
                {swap.stock === "low" ? "Low stock" : "Stock not reported"}
              </Badge>
            )}
          </div>
        </div>
        <ActionButton
          state={state}
          onClick={handleSwap}
          disabled={disabled}
          idleLabel="Swap"
          loadingLabel="Swapping…"
          failLabel="Retry swap"
          labelContext={`${item.productName} for ${swap.name}`}
          variant="secondary"
        />
      </div>
      {error && (
        <p role="alert" className="mbs-1.5 text-sm text-red-600">
          {error}
        </p>
      )}
    </li>
  );
}

function CheckedRow({ item, swappedFrom, modality, disabled, onSwap }: CheckedRowProps) {
  return (
    <li className="py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm leading-relaxed font-medium wrap-break-word text-gray-900">
            {item.productName}
            {item.quantity !== 1 && (
              <span className="font-normal text-gray-500"> × {item.quantity}</span>
            )}
          </p>
          {item.upc && (
            <p className="mbs-0.5 text-xs text-gray-500 tabular-nums">
              {[item.size, priceText(item), item.unitPrice].filter(Boolean).join(" · ")}
            </p>
          )}
        </div>
        <Badge variant="outline" tone={swappedFrom ? "success" : STATUS_TONES[item.status]}>
          {swappedFrom ? "Swapped" : statusLabel(item, modality)}
        </Badge>
      </div>
      {swappedFrom && (
        <output className="mbs-1 block text-sm text-gray-500">Replaces {swappedFrom}.</output>
      )}
      {item.notes && (
        <p className="mbs-1 text-sm wrap-break-word text-gray-500">Your note: {item.notes}</p>
      )}
      {item.status === "unknown" && (
        <p className="mbs-1 text-sm text-gray-500">
          Kroger did not answer for this item. Check again before you add it.
        </p>
      )}
      {item.swapNote && (
        <p className="mbs-1 text-sm text-gray-500">{swapNoteText(item.swapNote, item.size)}</p>
      )}
      {item.swaps.length > 0 && (
        <ul
          aria-label={`Swaps for ${item.productName}`}
          className="mbs-2 list-none divide-y divide-border border-s-2 border-border ps-3"
        >
          {item.swaps.map((swap) => (
            <SwapRow key={swap.upc} item={item} swap={swap} disabled={disabled} onSwap={onSwap} />
          ))}
        </ul>
      )}
    </li>
  );
}

function Totals({ totals, itemCount }: TotalsProps) {
  const { saved, savedCount, current, currentCount, change, changeCount } = totals;

  const difference =
    change === 0 ? "No change" : `${change > 0 ? "+" : "−"}${formatMoney(Math.abs(change))}`;

  return (
    <div className="mbe-4">
      <dl className="flex flex-wrap gap-x-8 gap-y-2 tabular-nums">
        <div>
          <dt className="text-xs text-gray-500">Estimate now</dt>
          <dd className="text-lg font-semibold text-gray-900">
            {currentCount > 0 ? formatMoney(current) : "Unknown"}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-gray-500">When saved</dt>
          <dd className="text-lg text-gray-600">
            {savedCount > 0 ? formatMoney(saved) : "No saved prices"}
          </dd>
        </div>
        {changeCount > 0 && (
          <div>
            <dt className="text-xs text-gray-500">Difference</dt>
            <dd className="text-lg text-gray-600">{difference}</dd>
          </div>
        )}
      </dl>
      {(currentCount < itemCount || savedCount < itemCount) && (
        <p className="mbs-1 text-xs text-gray-500">
          Now covers {currentCount} of {itemCount} items; saved covers {savedCount}.
          {changeCount > 0 && " The difference uses only items with both prices."}
        </p>
      )}
    </div>
  );
}

function AvailableSummary({ items }: AvailableSummaryProps) {
  const unreported = items.filter((item) => item.stock === undefined).length;

  const uncompared = items.filter(
    (item) => item.savedPrice === undefined || item.currentPrice === undefined,
  ).length;

  return (
    <Alert role="status" className="mbe-4">
      <CircleCheckIcon />
      <AlertTitle>Everything checks out</AlertTitle>
      <AlertDescription>
        {items.length === 1 ? "The item is" : `All ${items.length} items are`} available with no
        known price rise.
        {unreported > 0 && ` Kroger did not report a stock level for ${unreported}.`}
        {uncompared > 0 && ` ${uncompared} had no price to compare.`}
      </AlertDescription>
    </Alert>
  );
}

export function ListCheckView({ data, setData, app, canCallTools }: ListCheckViewProps) {
  const { listId, modality, version } = data;

  // Each check starts clean: its items already include earlier swaps.
  const [accepted, setAccepted] = useResettableState(data, (): AcceptedSwaps => ({}));
  const [swapping, setSwapping] = useState(false);
  const [checkState, setCheckState] = useState<"idle" | "loading" | "error">("idle");
  const [openState, setOpenState] = useState<"idle" | "loading" | "error">("idle");
  const [error, setError] = useState<string | null>(null);

  // Ordered by the check's own statuses, so an accepted swap stays where it was tapped.
  const rows = useMemo(() => {
    const taken = new Set(Object.values(accepted).map((swap) => swap.upc));

    return data.items
      .toSorted((a, b) => CHECK_STATUSES.indexOf(a.status) - CHECK_STATUSES.indexOf(b.status))
      .map((original) => {
        const item = withSwap(original, accepted[original.id]);

        return {
          item: { ...item, swaps: item.swaps.filter((swap) => !taken.has(swap.upc)) },
          wasFlagged: original.status !== "available",
          swappedFrom: original.id in accepted ? original.productName : undefined,
        };
      });
  }, [accepted, data.items]);

  const items = useMemo(() => rows.map(({ item }) => item), [rows]);
  const totals = useMemo(() => checkTotals(items), [items]);
  const flaggedCount = items.filter((item) => item.status !== "available").length;

  const handleSwap = useCallback<SwapHandler>(
    async (item, swap) => {
      setSwapping(true);

      try {
        await swapShoppingListItem(app, {
          listId,
          expectedVersion: version,
          itemId: item.id,
          replacesUpc: item.upc,
          upc: swap.upc,
          productName: swap.name,
          price: swap.price,
        });
        setAccepted((current) => ({ ...current, [item.id]: swap }));
      } finally {
        setSwapping(false);
      }
    },
    [app, listId, setAccepted, version],
  );

  const handleCheck = useCallback(async () => {
    setCheckState("loading");
    setError(null);

    try {
      setData(await checkShoppingList(app, listId, modality));
      setCheckState("idle");
    } catch (cause) {
      setCheckState("error");
      setError(cause instanceof Error ? cause.message : "Could not check that list");
    }
  }, [app, listId, modality, setData]);

  const handleOpen = useCallback(async () => {
    setOpenState("loading");
    setError(null);

    try {
      setData(await openShoppingList(app, listId));
    } catch (cause) {
      setOpenState("error");
      setError(cause instanceof Error ? cause.message : "Could not open that list");
    }
  }, [app, listId, setData]);

  const headerBadge = useMemo(
    () =>
      flaggedCount > 0 ? (
        <Badge variant="secondary" tone="warning">
          {flaggedCount} to review
        </Badge>
      ) : undefined,
    [flaggedCount],
  );

  const busy = swapping || checkState === "loading" || openState === "loading";

  const renderRows = (flagged: boolean) =>
    rows.flatMap(({ item, wasFlagged, swappedFrom }) =>
      wasFlagged === flagged
        ? [
            <CheckedRow
              key={item.id}
              item={item}
              swappedFrom={swappedFrom}
              modality={modality}
              disabled={!canCallTools || busy}
              onSwap={handleSwap}
            />,
          ]
        : [],
    );

  const flaggedRows = renderRows(true);
  const availableRows = renderRows(false);

  return (
    <div className="mx-auto max-w-2xl px-4 py-5 sm:px-6">
      <SectionHeader
        title={`Check: ${data.name}`}
        badge={headerBadge}
        subtitle={`${data.storeName ?? `Store ${data.storeId}`} · ${modality === "PICKUP" ? "Pickup" : "Delivery"}`}
      />
      {flaggedCount === 0 && items.length > 0 && <AvailableSummary items={items} />}
      <Totals totals={totals} itemCount={items.length} />
      <div className="flex flex-wrap gap-2">
        <ActionButton
          state={openState}
          onClick={handleOpen}
          disabled={!canCallTools || busy}
          idleLabel="Back to list"
          loadingLabel="Opening…"
          failLabel="Retry opening list"
        />
        <ActionButton
          state={checkState}
          onClick={handleCheck}
          disabled={!canCallTools || busy}
          idleLabel="Check again"
          loadingLabel="Checking…"
          failLabel="Retry check"
          variant="secondary"
        />
      </div>
      {error && (
        <p role="alert" className="mbs-3 text-sm text-red-600">
          {error}
        </p>
      )}
      <p className="mbs-3 border-be border-border pbe-4 text-xs text-gray-500">
        Swaps change this saved list only. Nothing is added to your Kroger cart here.
      </p>
      {flaggedRows.length > 0 && (
        <section aria-label="Items to review">
          <ul className="m-0 list-none divide-y divide-border p-0">{flaggedRows}</ul>
        </section>
      )}
      {availableRows.length > 0 && (
        <section aria-label="Available items" className="border-bs border-border">
          {flaggedRows.length > 0 && (
            <h2 className="pbs-4 text-sm font-semibold text-gray-900">Available</h2>
          )}
          <ul className="m-0 list-none divide-y divide-border p-0">{availableRows}</ul>
        </section>
      )}
    </div>
  );
}
