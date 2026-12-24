import { Match } from "effect";
import type { App, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

import { AddToCartView } from "./app/views/add-to-cart.js";
import { KitchenEquipmentView } from "./app/views/kitchen-equipment.js";
import { ListCheckView } from "./app/views/list-check.js";
import { LocationDetailView } from "./app/views/location-detail.js";
import { LocationResultsView } from "./app/views/location-results.js";
import { OrderHistoryView } from "./app/views/order-history.js";
import { PantryView } from "./app/views/pantry.js";
import { PreferredStoreView } from "./app/views/preferred-store.js";
import { ProductDetailView } from "./app/views/product-detail.js";
import { ProductSearchView } from "./app/views/product-search.js";
import { ShoppingListView } from "./app/views/shopping-list.js";
import { ShoppingListsView } from "./app/views/shopping-lists.js";
import { WeeklyDealsView } from "./app/views/weekly-deals.js";
import { MealPlanView, MealPlansView } from "./app/views/meal-plan.js";
import { toolResultErrorMessage } from "./app/tool-calls.js";
import { useResettableState } from "./shared/hooks.js";
import {
  ErrorDisplay,
  ListSkeleton,
  Loading,
  ProductSearchSkeleton,
  WeeklyDealsSkeleton,
} from "./shared/status.js";
import { parseToolResult } from "./shared/types.js";

export function ShoppingApp() {
  const [toolResult, setToolResult] = useState<CallToolResult | null>(null);

  const [receivingInput, setReceivingInput] = useState(false);

  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>();

  const { app, error } = useApp({
    appInfo: { name: "shopping-app", version: "1.0.0" },
    capabilities: { availableDisplayModes: ["inline", "fullscreen"] },
    onAppCreated: (createdApp) => {
      createdApp.onteardown = async () => {
        return {};
      };

      createdApp.ontoolinputpartial = () => {
        setToolResult(null);
        setReceivingInput(true);
      };

      createdApp.ontoolinput = () => {
        setToolResult(null);
        setReceivingInput(false);
      };

      createdApp.ontoolresult = (result) => {
        setReceivingInput(false);
        setToolResult(result);
      };

      createdApp.ontoolcancelled = () => {
        setReceivingInput(false);
        setToolResult({
          isError: true,
          content: [
            {
              type: "text",
              text: "The request was cancelled. Ask your assistant to try again.",
            },
          ],
        });
      };

      // MCP Apps SDK uses `onerror` property assignment, not DOM EventTarget
      createdApp.onerror = console.error;
      createdApp.onhostcontextchanged = (params) => {
        setHostContext((prev) => ({ ...prev, ...params }));
      };
    },
  });

  if (app && hostContext === undefined) {
    setHostContext(app.getHostContext());
  }

  useHostStyles(app, app?.getHostContext());

  if (error) {
    return <ErrorDisplay message={error.message} />;
  }

  if (!app) {
    return <Loading />;
  }

  return (
    <ShoppingAppInner
      app={app}
      toolResult={toolResult}
      receivingInput={receivingInput}
      hostContext={hostContext}
    />
  );
}

interface ShoppingAppInnerProps {
  app: App;
  toolResult: CallToolResult | null;
  receivingInput: boolean;
  hostContext?: McpUiHostContext;
}

type ToolInputLoadingProps = { toolName?: string };

function ToolInputLoading({ toolName = "" }: ToolInputLoadingProps) {
  switch (toolName) {
    case "search_products":
      return <ProductSearchSkeleton />;
    case "get_weekly_deals":
      return <WeeklyDealsSkeleton />;
    case "check_shopping_list":
    case "create_shopping_list":
    case "get_shopping_list":
    case "update_shopping_list":
    case "shop_for_items":
    case "update_inventory":
    case "record_order":
      return <ListSkeleton />;
    case "search_stores":
      return <Loading message="Searching stores…" />;
    case "set_preferred_store":
      return <Loading message="Saving preferred store…" />;
    case "add_shopping_list_to_cart":
      return <Loading message="Adding to cart…" />;
    default:
      return <Loading message="Loading…" />;
  }
}

function ShoppingAppInner({ app, toolResult, receivingInput, hostContext }: ShoppingAppInnerProps) {
  const toolName = hostContext?.toolInfo?.tool?.name;

  const [data, setData] = useResettableState(toolResult, parseToolResult);
  const canCallTools = !!app.getHostCapabilities()?.serverTools;

  if (toolResult?.isError) {
    return (
      <ErrorDisplay
        message={toolResultErrorMessage(
          toolResult,
          "The request failed. Ask your assistant to try again.",
        )}
      />
    );
  }

  if (!data) {
    if (receivingInput) {
      return <ToolInputLoading toolName={toolName} />;
    }

    return toolResult ? (
      <ErrorDisplay message="This result has no valid shopping view. Ask your assistant for the result details." />
    ) : (
      <Loading />
    );
  }

  return Match.value(data).pipe(
    Match.discriminatorsExhaustive("view")({
      meal_plan: (result) => (
        <MealPlanView
          key={result.plan.id}
          data={result}
          setData={setData}
          app={app}
          canCallTools={canCallTools}
        />
      ),
      meal_plans: (result) => (
        <MealPlansView data={result} setData={setData} app={app} canCallTools={canCallTools} />
      ),
      search_products: (result) => (
        <ProductSearchView
          data={result}
          app={app}
          canCallTools={canCallTools}
          hostContext={hostContext}
        />
      ),
      get_product: (result) => (
        <ProductDetailView data={result} app={app} canCallTools={canCallTools} />
      ),
      search_stores: (result) => (
        <LocationResultsView
          data={result}
          setData={setData}
          app={app}
          canCallTools={canCallTools}
          hostContext={hostContext}
        />
      ),
      get_store: (result) => (
        <LocationDetailView data={result} app={app} canCallTools={canCallTools} />
      ),
      set_preferred_store: (result) => <PreferredStoreView data={result} />,
      create_shopping_list: (result) => (
        <ShoppingListView data={result} setData={setData} app={app} canCallTools={canCallTools} />
      ),
      check_shopping_list: (result) => (
        <ListCheckView data={result} setData={setData} app={app} canCallTools={canCallTools} />
      ),
      shopping_lists: (result) => (
        <ShoppingListsView data={result} setData={setData} app={app} canCallTools={canCallTools} />
      ),
      add_shopping_list_to_cart: (result) => <AddToCartView data={result} />,
      pantry: (result) => (
        <PantryView data={result} setData={setData} app={app} canCallTools={canCallTools} />
      ),
      kitchen_equipment: (result) => (
        <KitchenEquipmentView
          data={result}
          setData={setData}
          app={app}
          canCallTools={canCallTools}
        />
      ),
      get_weekly_deals: (result) => (
        <WeeklyDealsView
          data={result}
          app={app}
          canCallTools={canCallTools}
          hostContext={hostContext}
        />
      ),
      record_order: (result) => <OrderHistoryView data={result} />,
    }),
  );
}
