import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { toOpenCodeAttachmentUri } from "../src/opencode.js";

const TEST_ROOT = "/tmp/opencode";
let root: string;

beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-attachment-inline-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("OpenCode attachments", () => {
  test("file:// attachments are read in the bot and sent inline as base64 data URIs", async () => {
    const dir = join(root, "with spaces");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "health.json");
    writeFileSync(file, '{"ok":true}\n');

    const uri = await toOpenCodeAttachmentUri(pathToFileURL(file).href, "health.json");

    expect(uri.startsWith("data:application/json;base64,")).toBe(true);
    const [, payload = ""] = uri.split(",", 2);
    expect(Buffer.from(payload, "base64").toString("utf8")).toBe('{"ok":true}\n');
  });

  test("OpenCodeBridge.prompt uses inline conversion and does not require a session-directory copy", async () => {
    const { OpenCodeBridge } = await import("../src/opencode.js");
    const file = join(root, "health.json");
    writeFileSync(file, '{"ok":true}');

    let captured: { sessionID?: string; text?: string; files?: Array<{ uri: string; name?: string; source?: { type: string } }> } | undefined;
    const oc = new OpenCodeBridge("http://127.0.0.1:1");
    (oc as unknown as { client: unknown }).client = {
      session: {
        prompt: async (input: typeof captured) => { captured = input; return {}; },
      },
    };

    await oc.prompt("ses_test", "analyze", [{ uri: pathToFileURL(file).href, name: "health.json" }]);

    expect(captured?.sessionID).toBe("ses_test");
    expect(captured?.files?.[0]?.uri.startsWith("data:application/json;base64,")).toBe(true);
    expect(captured?.files?.[0]?.source).toEqual({ type: "inline" });
  });

  test("data, http and https attachments are passed through unchanged", async () => {
    await expect(toOpenCodeAttachmentUri("data:application/json;base64,e30=")).resolves.toBe("data:application/json;base64,e30=");
    await expect(toOpenCodeAttachmentUri("http://example.com/a.json")).resolves.toBe("http://example.com/a.json");
    await expect(toOpenCodeAttachmentUri("https://example.com/a.json")).resolves.toBe("https://example.com/a.json");
  });

  test("unsupported URI schemes are rejected instead of leaking bot-local paths", async () => {
    await expect(toOpenCodeAttachmentUri("file://relative/path.json")).rejects.toThrow();
    await expect(toOpenCodeAttachmentUri("not-a-file")).rejects.toThrow(/URI/i);
  });
});
