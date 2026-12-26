import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { esc } from "./util.js";
import { logger } from "./logger.js";
import { jsonRead, jsonWrite } from "./db.js";
import { t, type Locale } from "./i18n.js";

export type DiffStyle = "simple" | "unified";
/** Where the session card lives and whether its previous messages are preserved. */
export type CardBehavior = "fixed" | "refloat" | "refloat_keep";
/** High-level layout: unified dashboard+conversation (2 messages) or flexible. */
export type DisplayMode = "unified" | "flexible";
/** How long final answers are delivered. */
export type LongAnswerDelivery = "card" | "message" | "auto";
/** Card visual theme (auto uses neutral glyphs that work in both themes). */
export type CardTheme = "auto" | "light" | "dark";
/** Card verbosity mapped from OpenCode 2.3.0 session.verbosity. */
export type CardVerbosity = "low" | "medium" | "high";
/** Named style bundles that can be applied from /settings and persisted per chat. */
export type CardPreset = "minimal" | "balanced" | "verbose" | "terminal";

export const CARD_PRESETS: CardPreset[] = ["minimal", "balanced", "verbose", "terminal"];

const PRESET_LABELS_I18N: Record<CardPreset, { es: string; en: string }> = {
  minimal: { es: "Minimal", en: "Minimal" },
  balanced: { es: "Balanceado", en: "Balanced" },
  verbose: { es: "Detallado", en: "Verbose" },
  terminal: { es: "Terminal", en: "Terminal" },
};

export function presetLabel(preset: CardPreset, loc: Locale = "es"): string {
  return (PRESET_LABELS_I18N[preset] ?? PRESET_LABELS_I18N.balanced)[loc];
}

const CUSTOM_LABEL_I18N = { es: "Personalizado", en: "Custom" } as const;

const PRESET_DESCRIPTIONS_I18N: Record<CardPreset, { es: string; en: string }> = {
  minimal: { es: "Stats y shell colapsados; respuesta completa.", en: "Collapsed stats and shell; full answer only." },
  balanced: { es: "Stats y timeline compacto; pensamiento y shell al pulsar.", en: "Stats and compact timeline; tap thoughts and shell for detail." },
  verbose: { es: "Todo abierto y agrupado por tipo, sin recortes.", en: "Everything open, grouped by type, no caps." },
  terminal: { es: "Log plano completo con actividad antes de la respuesta.", en: "Full flat log with activity before the answer." },
};

export function presetDescription(preset: CardPreset, loc: Locale = "es"): string {
  return (PRESET_DESCRIPTIONS_I18N[preset] ?? PRESET_DESCRIPTIONS_I18N.balanced)[loc];
}

/** Overlay applied on top of the current settings when a preset is selected. */
export const PRESET_SETTINGS: Record<CardPreset, Partial<ChatSettings>> = {
  minimal: {
    compactCard: true,
    sectionsExpanded: false,
    // The answer is the only essential content: keep it in the card (the
    // transcript page is trimmed hard in compact mode).
    showFinalInCard: true,
    cardVerbosity: "low",
    showThinking: false,
    showTools: false,
    // Same detailed Shell block as Verbose; collapsed by default (shellExpanded
    // stays false), so commands appear only when the link is pressed.
    showShell: true,
    showCot: false,
    // Keep only the collapsed preview of the last thought; the full reasoning
    // stays hidden. compactFinal trims the finished card to the answer.
    showLatestThought: true,
    showLatestTool: false,
    showPartialText: true,
    showResourceUsage: false,
    showSessionNameInStatus: false,
    thinkingExpanded: false,
    toolsExpanded: false,
    compactFinal: true,
  },
  balanced: {
    compactCard: true,
    showFinalInCard: true,
    cardVerbosity: "medium",
    showThinking: true,
    showTools: true,
    showCot: true,
    showLatestThought: true,
    showLatestTool: true,
    showPartialText: true,
    showResourceUsage: true,
    showSessionNameInStatus: true,
    thinkingExpanded: false,
    toolsExpanded: false,
    compactFinal: false,
  },
  verbose: {
    compactCard: false,
    showFinalInCard: true,
    cardVerbosity: "high",
    showThinking: true,
    showTools: true,
    showCot: true,
    showLatestThought: true,
    showLatestTool: true,
    showPartialText: true,
    showResourceUsage: true,
    showSessionNameInStatus: true,
    showToolInput: true,
    thinkingExpanded: true,
    toolsExpanded: true,
    shellExpanded: true,
    compactFinal: false,
  },
  terminal: {
    compactCard: true,
    showFinalInCard: true,
    cardVerbosity: "medium",
    diffStyle: "unified",
    showShell: true,
    shellExpanded: true,
    showToolInput: true,
    showTokenSpeed: true,
    showThinking: false,
    showPartialText: true,
    showCot: false,
    cardTheme: "dark",
    thinkingExpanded: false,
    toolsExpanded: true,
  },
};

/**
 * Every key managed by a style preset. Applying a preset resets these to the
 * defaults first so a previous preset can never leak flags (e.g. Terminal's
 * diffStyle/cardTheme/tool-input) into Minimal.
 */
export const PRESET_STYLE_KEYS = [...new Set(Object.values(PRESET_SETTINGS).flatMap((preset) => Object.keys(preset)))] as Array<keyof ChatSettings>;

/** Whether every style key matches the bundle of `preset` (non-style keys are ignored). */
export function settingsMatchPreset(settings: ChatSettings, preset: CardPreset): boolean {
  const overlay = PRESET_SETTINGS[preset];
  for (const key of PRESET_STYLE_KEYS) {
    const expected = (overlay[key] ?? DEFAULT_SETTINGS[key]) as unknown;
    if ((settings[key] as unknown) !== expected) return false;
  }
  return true;
}

/** Preset whose bundle exactly matches the current settings, or undefined when customized. */
export function activeStylePreset(settings: ChatSettings): CardPreset | undefined {
  return CARD_PRESETS.find((preset) => settingsMatchPreset(settings, preset));
}

export type CollapseFlags = {
  activityExpanded: boolean;
  reasoningCollapsed: boolean;
  thoughtsCollapsed: boolean;
  shellCollapsed: boolean;
  reasoningDoneCollapsed: boolean;
  thoughtsDoneCollapsed: boolean;
  shellDoneCollapsed: boolean;
};

/**
 * Collapse state derived from the user's settings at the start of a turn:
 * thinkingExpanded -> reasoning, toolsExpanded -> activity detail,
 * shellExpanded -> shell section; thoughts follow showThinking.
 * Per-session overrides (manual toggles remembered for that session) win over
 * the chat-wide defaults without changing them for other sessions.
 */
export function collapseFlagsFor(settings: ChatSettings, overrides?: Partial<CollapseFlags>): CollapseFlags {
  const flags: CollapseFlags = {
    activityExpanded: settings.toolsExpanded,
    reasoningCollapsed: !settings.thinkingExpanded,
    thoughtsCollapsed: !settings.showThinking,
    shellCollapsed: !settings.shellExpanded,
    reasoningDoneCollapsed: !settings.thinkingExpanded,
    thoughtsDoneCollapsed: !settings.showThinking,
    shellDoneCollapsed: !settings.shellExpanded,
  };
  if (!overrides) return flags;
  for (const key of Object.keys(flags) as Array<keyof CollapseFlags>) {
    const value = overrides[key];
    if (typeof value === "boolean") flags[key] = value;
  }
  return flags;
}

/** Capture the current collapse flags of a session (for per-session persistence). */
export function collapseFlagsOf(s: Partial<CollapseFlags>): CollapseFlags {
  return {
    activityExpanded: s.activityExpanded === true,
    reasoningCollapsed: s.reasoningCollapsed === true,
    thoughtsCollapsed: s.thoughtsCollapsed === true,
    shellCollapsed: s.shellCollapsed === true,
    reasoningDoneCollapsed: s.reasoningDoneCollapsed === true,
    thoughtsDoneCollapsed: s.thoughtsDoneCollapsed === true,
    shellDoneCollapsed: s.shellDoneCollapsed === true,
  };
}

/** Whether the final answer should also be delivered as its own Telegram message. */
export function wantsSeparateAnswer(st: {
  showFinalInCard: boolean;
  longAnswerDelivery: string;
  longAnswerThreshold: number;
  displayMode: string;
}, text: string): boolean {
  const answerInCard = st.showFinalInCard && text.length <= 2400;
  if (answerInCard) return false;
  if (st.longAnswerDelivery === "message") return true;
  return st.longAnswerDelivery === "auto"
    && st.displayMode !== "unified"
    && text.length > st.longAnswerThreshold;
}

export type ChatSettings = {
  showThinking: boolean;
  showTools: boolean;
  thinkingExpanded: boolean;
  toolsExpanded: boolean;
  showPartialText: boolean;
  partialTextLines: number;
  autoArtifacts: boolean;
  voiceTranscription: boolean;
  compactFinal: boolean;
  showShell: boolean;
  shellExpanded: boolean;
  previewLines: number;
  diffStyle: DiffStyle;
  showResourceUsage: boolean;
  resourceHistory: number;
  showLatestThought: boolean;
  showLatestTool: boolean;
  showTokenSpeed: boolean;
  showCot: boolean;
  showToolInput: boolean;
  autoTopicTitle: boolean;
  sessionNameInMessages: boolean;
  showSessionNameInStatus: boolean;
  /** Where the session card lives: edited in place, or re-sent at the bottom on each turn. */
  cardBehavior: CardBehavior;
  /** Unified = pinned dashboard + one conversation message; flexible = current behavior. */
  displayMode: DisplayMode;
  /** Deliver long final answers in-card, as a separate message, or automatically by threshold. */
  longAnswerDelivery: LongAnswerDelivery;
  /** Character threshold used when longAnswerDelivery is "auto". */
  longAnswerThreshold: number;
  cardTheme: CardTheme;
  cardVerbosity: CardVerbosity;
  /** Persistent style bundle selected in /settings. */
  cardPreset: CardPreset;
  /** P1.1: keep the default card short, with ≤3 keyboard rows. */
  compactCard: boolean;
  /** Show the final answer directly in the finished card by default. */
  showFinalInCard: boolean;
  /** P2: react with 🎉 when a turn finishes successfully. */
  celebrateOnDone: boolean;
  /** Render all collapsible card sections expanded by default. */
  sectionsExpanded: boolean;
  /** Publish prompts typed in OpenCode's TUI to the Telegram route. */
  showTuiPrompts: boolean;
  /** UI language for this chat (es|en). */
  locale: "es" | "en";
  /** P2: onboarding step already shown to this chat. */
  onboardingStep: number;
};

export const DEFAULT_SETTINGS: ChatSettings = {
  showThinking: true,
  showTools: true,
  thinkingExpanded: false,
  toolsExpanded: false,
  showPartialText: true,
  partialTextLines: 500,
  autoArtifacts: true,
  voiceTranscription: true,
  compactFinal: false,
  showShell: true,
  shellExpanded: false,
  previewLines: 40,
  diffStyle: "simple",
  showResourceUsage: true,
  resourceHistory: 12,
  showLatestThought: true,
  showLatestTool: true,
  showTokenSpeed: true,
  showCot: true,
  showToolInput: true,
  autoTopicTitle: true,
  sessionNameInMessages: true,
  showSessionNameInStatus: true,
  // New card per turn (previous one kept as history): the card always lands
  // below the latest prompt instead of being edited forever in place.
  cardBehavior: "refloat_keep",
  displayMode: "flexible",
  longAnswerDelivery: "auto",
  longAnswerThreshold: 1800,
  cardTheme: "auto",
  cardVerbosity: "medium",
  cardPreset: "balanced",
  compactCard: true,
  showFinalInCard: true,
  celebrateOnDone: false,
  sectionsExpanded: true,
  locale: "es",
  showTuiPrompts: true,
  onboardingStep: 0,
};

export const SETTINGS_KEYS = Object.keys(DEFAULT_SETTINGS) as Array<keyof ChatSettings>;

export class SettingsStore {
  private readonly file: string;
  private readonly settings = new Map<number, Partial<ChatSettings>>();

  constructor(dataDir = join(process.cwd(), "data")) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, "settings.json");
    this.load();
  }

  get(chatId: number): ChatSettings {
    const merged = { ...DEFAULT_SETTINGS, ...(this.settings.get(chatId) ?? {}) };
    if (merged.cardBehavior !== "fixed" && merged.cardBehavior !== "refloat" && merged.cardBehavior !== "refloat_keep") {
      merged.cardBehavior = DEFAULT_SETTINGS.cardBehavior;
    }
    if (merged.displayMode !== "unified" && merged.displayMode !== "flexible") {
      merged.displayMode = DEFAULT_SETTINGS.displayMode;
    }
    if (merged.longAnswerDelivery !== "card" && merged.longAnswerDelivery !== "message" && merged.longAnswerDelivery !== "auto") {
      merged.longAnswerDelivery = DEFAULT_SETTINGS.longAnswerDelivery;
    }
    if (merged.cardTheme !== "auto" && merged.cardTheme !== "light" && merged.cardTheme !== "dark") {
      merged.cardTheme = DEFAULT_SETTINGS.cardTheme;
    }
    if (merged.cardVerbosity !== "low" && merged.cardVerbosity !== "medium" && merged.cardVerbosity !== "high") {
      merged.cardVerbosity = DEFAULT_SETTINGS.cardVerbosity;
    }
    if (!CARD_PRESETS.includes(merged.cardPreset)) merged.cardPreset = DEFAULT_SETTINGS.cardPreset;
    if (!Number.isFinite(merged.onboardingStep) || merged.onboardingStep < 0) merged.onboardingStep = 0;
    if (typeof merged.longAnswerThreshold !== "number" || !Number.isFinite(merged.longAnswerThreshold) || merged.longAnswerThreshold < 200) {
      merged.longAnswerThreshold = DEFAULT_SETTINGS.longAnswerThreshold;
    }
    return merged;
  }

  /** Whether this chat has an explicitly stored value for the key (raw override). */
  has(chatId: number, key: keyof ChatSettings): boolean {
    const raw = this.settings.get(chatId);
    return !!raw && Object.prototype.hasOwnProperty.call(raw, key);
  }

  set(chatId: number, key: keyof ChatSettings, value: ChatSettings[keyof ChatSettings]): ChatSettings {
    const current = this.settings.get(chatId) ?? {};
    (current as Record<string, unknown>)[key] = value;
    this.settings.set(chatId, current);
    this.save();
    return this.get(chatId);
  }

  toggle(chatId: number, key: keyof ChatSettings): ChatSettings {
    const current = this.get(chatId);
    const value = current[key];
    if (typeof value === "boolean") return this.set(chatId, key, !value);
    return current;
  }

  /** Apply a style bundle and persist it for this chat. */
  applyPreset(chatId: number, preset: CardPreset): ChatSettings {
    const selected = CARD_PRESETS.includes(preset) ? preset : DEFAULT_SETTINGS.cardPreset;
    const current = this.settings.get(chatId) ?? {};
    const reset: Partial<ChatSettings> = {};
    for (const key of PRESET_STYLE_KEYS) {
      (reset as Record<string, unknown>)[key] = DEFAULT_SETTINGS[key];
    }
    this.settings.set(chatId, { ...current, ...reset, ...PRESET_SETTINGS[selected], cardPreset: selected });
    this.save();
    return this.get(chatId);
  }

  private save(): void {
    try {
      const obj: Record<string, Partial<ChatSettings>> = {};
      for (const [chatId, settings] of this.settings) obj[String(chatId)] = settings;
      jsonWrite(this.file, obj);
    } catch (err) {
      // Settings are a convenience; never break the bot, but do not hide the
      // failure: a full disk would silently lose every toggle.
      logger.error("settings", "save failed", err);
    }
  }

  private load(): void {
    const parsed = jsonRead<Record<string, Partial<ChatSettings>>>(this.file, "settings");
    if (!parsed) return;
    for (const [chatId, settings] of Object.entries(parsed)) {
      const id = Number(chatId);
      if (!Number.isFinite(id)) continue;
      this.settings.set(id, settings ?? {});
    }
  }
}

export type SettingsCategory = "card" | "content" | "resources";

const SECTION_KEYS: Record<SettingsCategory, Array<keyof ChatSettings>> = {
  card: [
    "cardBehavior", "cardTheme", "cardVerbosity", "diffStyle", "longAnswerDelivery",
    "longAnswerThreshold", "compactCard", "showFinalInCard", "compactFinal",
    "sectionsExpanded", "celebrateOnDone",
  ],
  content: [
    "showThinking", "showTools", "thinkingExpanded", "toolsExpanded", "showPartialText",
    "showCot", "showShell", "shellExpanded", "showLatestThought", "showLatestTool",
    "showToolInput", "showTokenSpeed",
  ],
  resources: [
    "showResourceUsage", "resourceHistory", "previewLines", "partialTextLines",
    "autoArtifacts", "voiceTranscription", "autoTopicTitle", "sessionNameInMessages",
    "showSessionNameInStatus", "showTuiPrompts",
  ],
};

/** Section that owns a setting key (root-only keys return undefined). */
export function settingCategory(key: keyof ChatSettings): SettingsCategory | undefined {
  for (const category of Object.keys(SECTION_KEYS) as SettingsCategory[]) {
    if (SECTION_KEYS[category].includes(key)) return category;
  }
  return undefined;
}

/** Ordered values for settings rendered as cycle buttons. */
export const SETTING_CYCLES: Partial<Record<keyof ChatSettings, Array<string | number>>> = {
  cardBehavior: ["refloat_keep", "fixed", "refloat"],
  cardTheme: ["auto", "light", "dark"],
  cardVerbosity: ["low", "medium", "high"],
  diffStyle: ["simple", "unified"],
  longAnswerDelivery: ["auto", "card", "message"],
  longAnswerThreshold: [800, 1800, 4000],
  previewLines: [20, 40, 80, 160],
  resourceHistory: [6, 12, 24],
  partialTextLines: [200, 500, 1000, 2000],
};

export function nextCycleValue(key: keyof ChatSettings, current: unknown): string | number | undefined {
  const values = SETTING_CYCLES[key];
  if (!values?.length) return undefined;
  const index = values.indexOf(current as string | number);
  return values[(index + 1) % values.length];
}

const LABELS_ES: Record<keyof ChatSettings, string> = {
  showThinking: "🧠 Razonamiento",
  showTools: "🔧 Herramientas",
  thinkingExpanded: "🧠 Razonamiento expandido",
  toolsExpanded: "🔧 Herramientas expandidas",
  showPartialText: "📝 Texto parcial",
  partialTextLines: "📏 Caracteres de texto parcial",
  autoArtifacts: "📎 Artefactos automáticos",
  voiceTranscription: "🎤 Transcripción de voz",
  compactFinal: "📦 Respuesta compacta",
  showShell: "🖥 Shell",
  shellExpanded: "🖥 Shell expandido",
  previewLines: "📏 Líneas de preview",
  diffStyle: "🧾 Estilo de diff",
  showResourceUsage: "📊 Uso de recursos",
  resourceHistory: "📈 Tamaño del historial",
  showLatestThought: "💭 Último pensamiento",
  showLatestTool: "🔧 Última herramienta",
  showTokenSpeed: "⚡ Velocidad de tokens",
  showCot: "🧾 COT (al terminar)",
  showToolInput: "⌨️ Entrada de herramientas",
  autoTopicTitle: "🏷 Título automático del tema",
  sessionNameInMessages: "📌 Nombre de sesión en mensajes",
  showSessionNameInStatus: "📌 Nombre de sesión en el card",
  cardBehavior: "📍 Ubicación tarjeta",
  displayMode: "🧩 Modo",
  longAnswerDelivery: "📤 Respuesta larga",
  longAnswerThreshold: "📏 Umbral respuesta",
  cardTheme: "🎨 Tema del card",
  cardVerbosity: "📊 Verbosidad",
  cardPreset: "🎛 Estilo",
  compactCard: "📏 Card compacto",
  showFinalInCard: "💬 Respuesta en el card",
  celebrateOnDone: "🎉 Celebración",
  sectionsExpanded: "📂 Secciones expandidas",
  locale: "🌐 Idioma",
  showTuiPrompts: "⌨️ Prompts desde TUI",
  onboardingStep: "🎓 Onboarding",
};

const LABELS_EN: Record<keyof ChatSettings, string> = {
  showThinking: "🧠 Reasoning",
  showTools: "🔧 Tools",
  thinkingExpanded: "🧠 Expanded reasoning",
  toolsExpanded: "🔧 Expanded tools",
  showPartialText: "📝 Partial text",
  partialTextLines: "📏 Partial text length",
  autoArtifacts: "📎 Auto artifacts",
  voiceTranscription: "🎤 Voice transcription",
  compactFinal: "📦 Compact answer",
  showShell: "🖥 Shell",
  shellExpanded: "🖥 Expanded shell",
  previewLines: "📏 Preview lines",
  diffStyle: "🧾 Diff style",
  showResourceUsage: "📊 Resource usage",
  resourceHistory: "📈 History size",
  showLatestThought: "💭 Latest thought",
  showLatestTool: "🔧 Latest tool",
  showTokenSpeed: "⚡ Token speed",
  showCot: "🧾 COT (when done)",
  showToolInput: "⌨️ Tool input",
  autoTopicTitle: "🏷 Auto topic title",
  sessionNameInMessages: "📌 Session name in messages",
  showSessionNameInStatus: "📌 Session name in card",
  cardBehavior: "📍 Card placement",
  displayMode: "🧩 Mode",
  longAnswerDelivery: "📤 Long answer",
  longAnswerThreshold: "📏 Answer threshold",
  cardTheme: "🎨 Card theme",
  cardVerbosity: "📊 Verbosity",
  cardPreset: "🎛 Style",
  compactCard: "📏 Compact card",
  showFinalInCard: "💬 Answer in card",
  celebrateOnDone: "🎉 Celebration",
  sectionsExpanded: "📂 Sections expanded",
  locale: "🌐 Language",
  showTuiPrompts: "⌨️ TUI prompts",
  onboardingStep: "🎓 Onboarding",
};

export function labelFor(key: keyof ChatSettings, loc: Locale = "es"): string {
  return (loc === "en" ? LABELS_EN : LABELS_ES)[key] ?? String(key);
}

const VALUE_LABELS: Record<string, { es: string; en: string }> = {
  auto: { es: "auto", en: "auto" },
  light: { es: "claro", en: "light" },
  dark: { es: "oscuro", en: "dark" },
  simple: { es: "simple", en: "simple" },
  unified: { es: "unificado", en: "unified" },
  low: { es: "baja", en: "low" },
  medium: { es: "media", en: "medium" },
  high: { es: "alta", en: "high" },
  fixed: { es: "fija", en: "fixed" },
  refloat: { es: "reapertura", en: "refloat" },
  refloat_keep: { es: "reapertura (conservar)", en: "refloat (keep)" },
  card: { es: "tarjeta", en: "card" },
  message: { es: "mensaje", en: "message" },
  flexible: { es: "flexible", en: "flexible" },
};

export function valueLabel(value: string | number | boolean, loc: Locale = "es"): string {
  if (typeof value === "boolean") return value ? (loc === "en" ? "yes" : "sí") : "no";
  const entry = VALUE_LABELS[String(value)];
  return entry ? entry[loc] : String(value);
}

type SettingsButton = { text: string; callback_data: string };

export function settingsKeyboard(settings: ChatSettings, category?: SettingsCategory): Array<Array<SettingsButton>> {
  const loc: Locale = settings.locale === "en" ? "en" : "es";
  const keyboard: Array<Array<SettingsButton>> = [];

  if (!category) {
    // Root: back, style presets, display mode, section entries and language.
    keyboard.push([{ text: t("back", loc), callback_data: "settings:back" }]);
    const activePreset = activeStylePreset(settings);
    for (let i = 0; i < CARD_PRESETS.length; i += 2) {
      keyboard.push(CARD_PRESETS.slice(i, i + 2).map((preset) => ({
        text: `${activePreset === preset ? "✅ " : ""}${presetLabel(preset, loc)}`,
        callback_data: `preset:${preset}`,
      })));
    }
    keyboard.push([
      {
        text: settings.displayMode === "unified" ? t("settingsDisplayUnified", loc) : t("settingsDisplayFlexible", loc),
        callback_data: `set:displayMode:${settings.displayMode === "unified" ? "flexible" : "unified"}`,
      },
    ]);
    keyboard.push([
      { text: t("settingsMenuCard", loc), callback_data: "settings:cat:card" },
      { text: t("settingsMenuContent", loc), callback_data: "settings:cat:content" },
    ]);
    keyboard.push([
      { text: t("settingsMenuResources", loc), callback_data: "settings:cat:resources" },
      { text: `🌐 ${settings.locale === "en" ? "English" : "Español"}`, callback_data: `set:locale:${settings.locale === "en" ? "es" : "en"}` },
    ]);
    return keyboard;
  }

  const cat = category;
  const bool = (key: keyof ChatSettings): SettingsButton => {
    const value = !!settings[key];
    return {
      text: `${value ? "✅" : "❌"} ${labelFor(key, loc)}`,
      callback_data: `set:${cat}:${key}:${value ? "false" : "true"}`,
    };
  };
  const cycle = (key: keyof ChatSettings): SettingsButton => {
    const value = settings[key] as string | number;
    return {
      text: `${labelFor(key, loc)}: ${valueLabel(value, loc)}`,
      callback_data: `cycle:${cat}:${key}`,
    };
  };

  if (cat === "card") {
    keyboard.push([cycle("cardBehavior")]);
    keyboard.push([cycle("cardTheme"), cycle("cardVerbosity")]);
    keyboard.push([cycle("diffStyle"), cycle("longAnswerDelivery")]);
    keyboard.push([cycle("longAnswerThreshold"), bool("compactCard")]);
    keyboard.push([bool("showFinalInCard"), bool("compactFinal")]);
    keyboard.push([bool("sectionsExpanded"), bool("celebrateOnDone")]);
  } else if (cat === "content") {
    keyboard.push([bool("showThinking"), bool("showTools")]);
    keyboard.push([bool("thinkingExpanded"), bool("toolsExpanded")]);
    keyboard.push([bool("showPartialText"), bool("showCot")]);
    keyboard.push([bool("showShell"), bool("shellExpanded")]);
    keyboard.push([bool("showLatestThought"), bool("showLatestTool")]);
    keyboard.push([bool("showToolInput"), bool("showTokenSpeed")]);
  } else {
    keyboard.push([bool("showResourceUsage"), cycle("resourceHistory")]);
    keyboard.push([cycle("previewLines"), cycle("partialTextLines")]);
    keyboard.push([bool("autoArtifacts"), bool("voiceTranscription")]);
    keyboard.push([bool("autoTopicTitle"), bool("sessionNameInMessages")]);
    keyboard.push([bool("showSessionNameInStatus"), bool("showTuiPrompts")]);
  }
  keyboard.push([{ text: t("settingsHome", loc), callback_data: "settings:home" }]);
  return keyboard;
}

/** Compact settings view: buttons plus one short line about the active style. */
export function renderSettingsPanel(chatId: number, settings: ChatSettings, category?: SettingsCategory): string {
  const loc: Locale = settings.locale === "en" ? "en" : "es";
  const profile = valueLabel(settings.displayMode === "unified" ? "unified" : "flexible", loc);
  const preset = activeStylePreset(settings);
  const presetText = preset ? presetLabel(preset, loc) : CUSTOM_LABEL_I18N[loc];
  const base = t("settingsTitle", loc);
  const section = category === "card"
    ? t("settingsSectionCard", loc)
    : category === "content"
      ? t("settingsSectionContent", loc)
      : category === "resources"
        ? t("settingsSectionResources", loc)
        : "";
  const heading = section ? `${base} › ${section}` : base;
  const description = preset
    ? `\n<i>${esc(presetDescription(preset, loc))}</i>`
    : `\n<i>${esc(loc === "en" ? "Tweaked from a preset." : "Ajustado respecto a un estilo.")}</i>`;
  return `⚙️ <b>${esc(heading)}</b> · <code>${chatId}</code>\n<i>${esc(profile)} · ${esc(presetText)}</i>${description}\n<i>${esc(t("settingsHint", loc))}</i>`;
}

export function isSettingsKey(value: string): value is keyof ChatSettings {
  return (SETTINGS_KEYS as string[]).includes(value);
}
