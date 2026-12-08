import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CALLBACK_DISPATCH, PREFIXES } from "../src/callbacks.js";

const callbacksSrc = readFileSync(new URL("../src/callbacks.ts", import.meta.url), "utf8");
const filebrowserSrc = readFileSync(new URL("../src/filebrowser.ts", import.meta.url), "utf8");

function body(fnName: string, source = callbacksSrc): string {
  const start = source.indexOf(`async function ${fnName}(`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = source.indexOf("\nasync function ", start + 1);
  return source.slice(start, end === -1 ? undefined : end);
}

describe("orphan callbacks removed", () => {
  test("prefixed handlers without producers are not registered", () => {
    for (const prefix of ["goal:", "qswitch:", "profile:"]) {
      expect(PREFIXES).not.toContain(prefix);
      expect(Object.keys(CALLBACK_DISPATCH)).not.toContain(prefix);
    }
    expect(callbacksSrc).not.toContain("handleGoal");
    expect(callbacksSrc).not.toContain("handleQswitch");
    expect(callbacksSrc).not.toContain("handleProfile");
  });

  test("unproduced branches inside live handlers are removed", () => {
    expect(body("handleSessions")).not.toContain("sessions:filter:");
    expect(callbacksSrc).not.toContain("deleteMatch");
    expect(body("handleCycle")).not.toContain('key === "longAnswerThreshold"');
    expect(body("handleCopy")).not.toContain("prompt");
    expect(body("handlePermUI")).not.toContain('action === "refresh"');
    expect(filebrowserSrc).not.toContain('"fs:summary"');
  });
});
