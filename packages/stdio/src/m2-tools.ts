import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { pairM2, readM2Status, type M2Options } from "./m2-direct.js";

const host = z.string().optional()
  .describe("The laser's IPv4 address on the local network. Omit to use XTOOL_M2_HOST or the last laser paired.");

async function run(task: () => Promise<Record<string, unknown>>) {
  try {
    const data = await task();
    return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
  }
}

export function registerM2Tools(server: McpServer, options: M2Options = {}): void {
  server.registerTool("m2_pair", {
    description: "Pair this server with an xTool M2 over the network, without xTool Studio. Someone must press the button on the laser while this runs, so tell the user to stand by it and wait until they are ready before calling. Call only when the laser is idle. Pairing is needed once per laser. This server uses it only to read status.",
    inputSchema: {
      host,
      waitSeconds: z.number().int().min(10).max(300).default(50).describe("How long to wait for the button press."),
      forget: z.boolean().default(false).describe("Discard the saved pairing for this laser first.")
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, args => run(() => pairM2(args, options)));

  server.registerTool("m2_status", {
    description: "Read a paired xTool M2's status over the network, without xTool Studio: mode, running job, lid, fitted head, head temperature, and usage totals. Values are the laser's own. It cannot move the head, fire the laser, start a job, or change a setting.",
    inputSchema: { host },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, args => run(() => readM2Status(args, options)));
}
