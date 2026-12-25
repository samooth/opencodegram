import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SettingsStore, DEFAULT_SETTINGS, CARD_PRESETS, settingsKeyboard, renderSettingsPanel, SETTINGS_KEYS, activeStylePreset, collapseFlagsFor, collapseFlagsOf, presetDescription, PRESET_STYLE_KEYS, settingCategory } from "../src/settings.js";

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
    expect(store.toggle(100, "toolsExpanded").toolsExpanded).toBe(true);
    expect(store.toggle(100, "toolsExpanded").toolsExpanded).toBe(false);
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

  test("tracks whether a key was explicitly stored for a chat", () => {
    const store = new SettingsStore(dataDir);
    expect(store.has(100, "locale")).toBe(false);
    store.set(100, "locale", "en");
    expect(store.has(100, "locale")).toBe(true);
    expect(store.has(200, "locale")).toBe(false);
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

  test("switching presets leaves no residue from the previous style", async () => {
    const { PRESET_SETTINGS } = await import("../src/settings.js");
    const styleKeys = [...new Set(Object.values(PRESET_SETTINGS).flatMap((p) => Object.keys(p)))] as Array<keyof typeof DEFAULT_SETTINGS>;
    const freshDir = mkdtempSync(join(TEST_ROOT, "ocg-settings-fresh-"));
    try {
      const store = new SettingsStore(dataDir);
      store.set(100, "locale", "en");
      store.set(100, "celebrateOnDone", true);
      store.set(100, "previewLines", 80);

      store.applyPreset(100, "terminal");
      const minimal = store.applyPreset(100, "minimal");
      const freshMinimal = new SettingsStore(freshDir).applyPreset(200, "minimal");
      for (const key of styleKeys) expect(minimal[key]).toEqual(freshMinimal[key]);

      const terminal = store.applyPreset(100, "terminal");
      const freshTerminal = new SettingsStore(join(freshDir, "t")).applyPreset(200, "terminal");
      for (const key of styleKeys) expect(terminal[key]).toEqual(freshTerminal[key]);

      expect(minimal.cardTheme).toBe("auto");
      expect(minimal.diffStyle).toBe("simple");
      expect(terminal.locale).toBe("en");
      expect(terminal.celebrateOnDone).toBe(true);
      expect(terminal.previewLines).toBe(80);
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  });

  test("settings keyboard exposes every user-facing setting through sections", () => {
    const seen = new Set<string>();
    const visit = (kb: Array<Array<{ text: string; callback_data: string }>>) => {
      for (const row of kb) {
        for (const button of row) {
          expect(button.text.length).toBeGreaterThan(0);
          expect(Buffer.byteLength(button.callback_data, "utf8")).toBeLessThanOrEqual(64);
          const setMatch = button.callback_data.match(/^set:(?:(?:card|content|resources):)?([A-Za-z]+):/);
          const cycleMatch = button.callback_data.match(/^cycle:(?:(?:card|content|resources):)?([A-Za-z]+)$/);
          if (setMatch) seen.add(setMatch[1]);
          else if (cycleMatch) seen.add(cycleMatch[1]);
          else if (button.callback_data.startsWith("preset:")) seen.add("cardPreset");
        }
      }
    };
    const root = settingsKeyboard(DEFAULT_SETTINGS);
    visit(root);
    const rootData = root.flat().map((b) => b.callback_data);
    expect(rootData).toContain("settings:cat:card");
    expect(rootData).toContain("settings:cat:content");
    expect(rootData).toContain("settings:cat:resources");
    for (const cat of ["card", "content", "resources"] as const) visit(settingsKeyboard(DEFAULT_SETTINGS, cat));
    const expected = SETTINGS_KEYS.filter((key) => key !== "onboardingStep");
    expect(expected.filter((key) => !seen.has(key))).toEqual([]);
  });

  test("settings panel and keyboard follow the chat's own locale", () => {
    const es = { ...DEFAULT_SETTINGS, locale: "es" as const };
    const en = { ...DEFAULT_SETTINGS, locale: "en" as const };
    expect(renderSettingsPanel(1, es)).toContain("Ajustes");
    expect(renderSettingsPanel(1, es)).toContain("Toca un botón");
    expect(renderSettingsPanel(2, en)).toContain("Settings");
    expect(renderSettingsPanel(2, en)).toContain("Tap a button");

    const esRoot = settingsKeyboard(es).flat().map((b) => b.text).join(" | ");
    const enRoot = settingsKeyboard(en).flat().map((b) => b.text).join(" | ");
    expect(esRoot).toContain("Tarjeta");
    expect(enRoot).toContain("Card");

    const esCard = settingsKeyboard(es, "card").flat().map((b) => b.text).join(" | ");
    const enCard = settingsKeyboard(en, "card").flat().map((b) => b.text).join(" | ");
    expect(esCard).toContain("Tema del card");
    expect(enCard).toContain("Card theme");
  });

  test("presets are recognized from the settings and turn into Personalizado when tweaked", () => {
    const store = new SettingsStore(dataDir);
    expect(activeStylePreset(DEFAULT_SETTINGS)).toBe("balanced");
    for (const preset of CARD_PRESETS) {
      const applied = store.applyPreset(100 + CARD_PRESETS.indexOf(preset), preset);
      expect(activeStylePreset(applied)).toBe(preset);
    }
    // A style key diverging from the bundle means a custom profile...
    const tweaked = store.set(100, "cardTheme", "dark");
    expect(activeStylePreset(tweaked)).toBeUndefined();
    expect(renderSettingsPanel(100, tweaked)).toContain("Personalizado");
    // ...but a key the presets do not manage keeps the preset intact.
    const stillBalanced = store.set(101, "previewLines", 80);
    expect(activeStylePreset(stillBalanced)).toBe("balanced");
    expect(renderSettingsPanel(101, stillBalanced)).toContain("Balanceado");
  });

  test("every preset has a short description in both locales", () => {
    for (const preset of CARD_PRESETS) {
      expect(presetDescription(preset, "es").length).toBeGreaterThan(0);
      expect(presetDescription(preset, "en").length).toBeGreaterThan(0);
    }
  });

  test("every preset style key is reachable from the settings panel", () => {
    for (const key of PRESET_STYLE_KEYS) expect(settingCategory(key)).toBeDefined();
  });

  test("collapse flags follow their own settings", () => {
    const flags = collapseFlagsFor({
      ...DEFAULT_SETTINGS,
      thinkingExpanded: true,
      toolsExpanded: false,
      shellExpanded: true,
      showThinking: false,
    });
    expect(flags.reasoningCollapsed).toBe(false);
    expect(flags.reasoningDoneCollapsed).toBe(false);
    expect(flags.thoughtsCollapsed).toBe(true);
    expect(flags.thoughtsDoneCollapsed).toBe(true);
    expect(flags.activityExpanded).toBe(false);
    expect(flags.shellCollapsed).toBe(false);
    expect(flags.shellDoneCollapsed).toBe(false);
  });

  test("per-session collapse overrides win over the chat defaults", () => {
    const base = {
      ...DEFAULT_SETTINGS,
      thinkingExpanded: false,
      toolsExpanded: true,
      shellExpanded: false,
      showThinking: true,
    };
    const flags = collapseFlagsFor(base, { reasoningCollapsed: false, activityExpanded: false, shellDoneCollapsed: false });
    expect(flags.reasoningCollapsed).toBe(false);
    expect(flags.reasoningDoneCollapsed).toBe(true);
    expect(flags.activityExpanded).toBe(false);
    expect(flags.shellDoneCollapsed).toBe(false);
    expect(flags.shellCollapsed).toBe(true);
    expect(flags.thoughtsCollapsed).toBe(false);
  });

  test("collapseFlagsOf captures the session's current flags", () => {
    expect(collapseFlagsOf({ reasoningCollapsed: false, shellCollapsed: true, activityExpanded: true })).toEqual({
      activityExpanded: true,
      reasoningCollapsed: false,
      thoughtsCollapsed: false,
      shellCollapsed: true,
      reasoningDoneCollapsed: false,
      thoughtsDoneCollapsed: false,
      shellDoneCollapsed: false,
    });
  });

  test("terminal expands the shell while minimal hides it", () => {
    const store = new SettingsStore(dataDir);
    const terminal = store.applyPreset(1, "terminal");
    expect(collapseFlagsFor(terminal).shellCollapsed).toBe(false);
    expect(terminal.showThinking).toBe(false);
    const minimal = store.applyPreset(2, "minimal");
    expect(minimal.showShell).toBe(false);
    expect(minimal.showLatestThought).toBe(true);
  });
});
