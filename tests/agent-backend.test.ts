import { describe, expect, test } from "bun:test";
import { resolveAgentBaseUrl } from "../src/config.js";

const FALLBACK = "http://127.0.0.1:49374";

describe("agent backend base URL", () => {
  test("opencode uses OPENCODE_BASE_URL", () => {
    expect(resolveAgentBaseUrl({ AGENT_BACKEND: "opencode", OPENCODE_BASE_URL: "http://127.0.0.1:1111" })).toBe("http://127.0.0.1:1111");
    expect(resolveAgentBaseUrl({})).toBe(FALLBACK);
  });

  test("kilo prefers KILO_BASE_URL and falls back to the OpenCode one", () => {
    expect(resolveAgentBaseUrl({ AGENT_BACKEND: "kilo", KILO_BASE_URL: "http://127.0.0.1:2222", OPENCODE_BASE_URL: "http://127.0.0.1:1111" })).toBe("http://127.0.0.1:2222");
    expect(resolveAgentBaseUrl({ AGENT_BACKEND: "kilo", OPENCODE_BASE_URL: "http://127.0.0.1:1111" })).toBe("http://127.0.0.1:1111");
  });

  test("opencodex prefers OPENCODEX_BASE_URL and falls back to the OpenCode one", () => {
    expect(resolveAgentBaseUrl({ AGENT_BACKEND: "opencodex", OPENCODEX_BASE_URL: "http://127.0.0.1:3333", OPENCODE_BASE_URL: "http://127.0.0.1:1111" })).toBe("http://127.0.0.1:3333");
    expect(resolveAgentBaseUrl({ AGENT_BACKEND: "opencodex", OPENCODE_BASE_URL: "http://127.0.0.1:1111" })).toBe("http://127.0.0.1:1111");
  });
});
