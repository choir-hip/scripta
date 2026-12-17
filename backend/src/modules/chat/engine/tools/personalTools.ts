import { GOOGLE_DRIVE_TOOL_PREFIX } from "../../../../lib/integrations/googleDrive";
import { isGoogleWorkspaceTool } from "../../../../lib/integrations/googleWorkspace";
import { DELIVER_TO_THREAD_TOOL_NAME } from "./deliverThreadTools";
import { CHOIR_WRITE_TOOL_NAME, COMPUTER_TOOLS } from "./toolSchemas";

const COMPUTER_TOOL_NAMES = new Set(COMPUTER_TOOLS.map((tool) => tool.function.name));

/**
 * Tools that act as the sender's own accounts: their MCP connectors, Google
 * Drive, Gmail and Calendar, the computer their helper app connects, and
 * thread delivery through the sender's own agent grants.
 * The names match how the dispatcher routes a call (toolDispatcher.ts), so a
 * call the dispatcher would send to one of these is one this says yes to.
 *
 * A turn other people can see, or one a guest sends into someone else's
 * thread, neither offers nor runs any of them (streaming.ts): the transcript
 * would show the sender's private data or act as the sender for another
 * person's audience.
 */
export function isPersonalTool(name: string): boolean {
  return (
    name === DELIVER_TO_THREAD_TOOL_NAME ||
    name.startsWith("mcp_") ||
    name.startsWith(GOOGLE_DRIVE_TOOL_PREFIX) ||
    isGoogleWorkspaceTool(name) ||
    COMPUTER_TOOL_NAMES.has(name) ||
    name === CHOIR_WRITE_TOOL_NAME
  );
}
