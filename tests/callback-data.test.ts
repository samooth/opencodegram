import { describe, expect, test } from "bun:test";
import { fitCallbackValue, resolveCallbackValue, byteLength } from "../src/callback-data.js";

describe("callback payloads within Telegram's 64-byte limit", () => {
  test("short ASCII values are returned unchanged", () => {
    expect(fitCallbackValue("repo:", "my-project")).toBe("repo:my-project");
  });

  test("counts UTF-8 bytes, not JS characters", () => {
    const value = "🔥".repeat(20); // 4 bytes per emoji
    expect(byteLength(value)).toBe(80);
    expect(fitCallbackValue("repo:", value.slice(0, 15))).toBe(`repo:${value.slice(0, 15)}`); // 5 + 60 bytes
    const out = fitCallbackValue("repo:", value);
    expect(byteLength(out)).toBeLessThanOrEqual(64);
  });

  test("values that do not fit get a short opaque ref which roundtrips", () => {
    const value = `nested/repo-name-${"x".repeat(100)}`;
    const out = fitCallbackValue("repo:", value);
    expect(out.startsWith("repo:~")).toBe(true);
    expect(byteLength(out)).toBeLessThanOrEqual(64);
    expect(resolveCallbackValue("repo:", out.slice("repo:".length))).toBe(value);
  });

  test("prefix overhead counts toward the 64-byte budget", () => {
    const value = "y".repeat(64); // would fit alone, not after `repo:`
    const out = fitCallbackValue("repo:", value);
    expect(byteLength(out)).toBeLessThanOrEqual(64);
    expect(resolveCallbackValue("repo:", out.slice("repo:".length))).toBe(value);
  });

  test("already short values are returned unchanged", () => {
    expect(resolveCallbackValue("repo:", "my-project")).toBe("my-project");
    expect(resolveCallbackValue("repo:", "~nonexistent-token")).toBe("~nonexistent-token");
  });
});
