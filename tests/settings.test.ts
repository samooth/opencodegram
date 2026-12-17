import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SettingsStore, DEFAULT_SETTINGS, CARD_PRESETS } from "../src/settings.js";

const TEST_ROOT = "/tmp/opencode";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(TEST_ROOT, "ocg-settings-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("SettingsStore", () => {
  test("returns defaults for an unknown chat", () => {
    const store = new SettingsStore(dataDir);
    expect(store.get(100)).toEqual(DEFAULT_SETTINGS);
  });

  test("sets and reads a value", () => {
    const store = new SettingsStore(dataDir);
    const settings = store.set(100, "showThinking", false);
    expect(settings.showThinking).toBe(false);
    expect(store.get(100).showThinking).toBe(false);
  });

  test("toggles a value", () => {
    const store = new SettingsStore(dataDir);
    expect(store.toggle(100, "toolsExpanded").toolsExpanded).toBe(false);
    expect(store.toggle(100, "toolsExpanded").toolsExpanded).toBe(true);
  });

  test("persists and reloads settings", () => {
    const store = new SettingsStore(dataDir);
    store.set(100, "compactFinal", true);
    store.set(100, "voiceTranscription", false);

    const reloaded = new SettingsStore(dataDir);
    expect(reloaded.get(100).compactFinal).toBe(true);
    expect(reloaded.get(100).voiceTranscription).toBe(false);
    expect(reloaded.get(100).showThinking).toBe(true);
  });

  test("keeps chats isolated", () => {
    const store = new SettingsStore(dataDir);
    store.set(100, "showTools", false);
    expect(store.get(200).showTools).toBe(true);
  });

  test("supports cardBehavior including preserve mode", () => {
    const store = new SettingsStore(dataDir);
    expect(store.get(100).cardBehavior).toBe("refloat_keep");
    expect(store.set(100, "cardBehavior", "refloat").cardBehavior).toBe("refloat");
    expect(store.set(100, "cardBehavior", "refloat_keep").cardBehavior).toBe("refloat_keep");
    const reloaded = new SettingsStore(dataDir);
    expect(reloaded.get(100).cardBehavior).toBe("refloat_keep");
  });

  test("normalizes unknown cardBehavior to the default", () => {
    const store = new SettingsStore(dataDir);
    (store as any).settings.set(100, { cardBehavior: "bogus" });
    expect(store.get(100).cardBehavior).toBe("refloat_keep");
  });

  test("style presets are persisted per chat and normalize unknown names", () => {
    const store = new SettingsStore(dataDir);
    expect(store.get(100).cardPreset).toBe("balanced");
    const minimal = store.applyPreset(100, "minimal");
    expect(minimal.cardPreset).toBe("minimal");
    expect(minimal.showThinking).toBe(false);
    expect(minimal.cardVerbosity).toBe("low");
    expect(minimal.sectionsExpanded).toBe(false);
    expect(store.get(200).cardPreset).toBe("balanced");
    const reloaded = new SettingsStore(dataDir);
    expect(reloaded.get(100).cardPreset).toBe("minimal");
    expect(reloaded.get(100).showTools).toBe(false);
    expect(reloaded.applyPreset(100, "bogus" as never).cardPreset).toBe("balanced");
  });

  test("presets override the relevant flags without touching unrelated ones", () => {
    const store = new SettingsStore(dataDir);
    store.set(100, "previewLines", 80);
    const terminal = store.applyPreset(100, "terminal");
    expect(terminal.cardPreset).toBe("terminal");
    expect(terminal.diffStyle).toBe("unified");
    expect(terminal.shellExpanded).toBe(true);
    expect(terminal.previewLines).toBe(80);
    expect(CARD_PRESETS).toContain("verbose");
  });
});
