import { describe, expect, test } from "bun:test";
import { mcpRouteKey, renderMcpList, renderedMcpDirectory } from "../src/mcp.js";

describe("MCP rendered directory", () => {
  test("buttons stay bound to the directory used when rendering, not the currently active session", async () => {
    const sourceKey = mcpRouteKey(123, 7);
    const oc = {
      client: { mcp: { list: async () => ({ data: [{ name: "files", status: "disconnected" }] }) } },
    } as any;

    await renderMcpList(oc, "/repo-original", sourceKey);

    expect(renderedMcpDirectory(123, 7, "/repo-other")).toBe("/repo-original");
    expect(renderedMcpDirectory(123, undefined, "/repo-other")).toBe("/repo-other");
  });
});
