import { Effect } from "effect";
import type { Progress, ToolContext } from "@/utils/effect-mcp.js";

type ProgressNotification = { method: "notifications/progress"; params: Progress };

export type RequestCustomization = {
  _meta?: { progressToken?: Progress["progressToken"] };
  notify?: (notification: ProgressNotification) => Promise<void>;
};

export function testToolContext(customization?: RequestCustomization): ToolContext {
  return {
    signal: new AbortController().signal,
    progressToken: customization?._meta?.progressToken,
    progress: (params) =>
      Effect.promise(async () => {
        await customization?.notify?.({ method: "notifications/progress", params });
      }),
  };
}
