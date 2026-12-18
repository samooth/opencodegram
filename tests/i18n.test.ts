import { describe, expect, test } from "bun:test";
import { detectLocale, t } from "../src/i18n.js";

describe("i18n", () => {
  test("detects Spanish and English from Telegram language_code", () => {
    expect(detectLocale("en")).toBe("en");
    expect(detectLocale("en-US")).toBe("en");
    expect(detectLocale("es-AR")).toBe("es");
    expect(detectLocale("fr")).toBeUndefined();
    expect(detectLocale(undefined)).toBeUndefined();
  });

  test("uses the explicit locale without touching a process-wide language", () => {
    expect(t("noSession", "en")).toBe("No active session.");
    expect(t("noSession", "es")).toBe("No hay sesión activa.");
    expect(t("noSession")).toBe("No hay sesión activa.");
  });
});
