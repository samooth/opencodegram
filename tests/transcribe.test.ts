import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Config } from "../src/config.js";
import {
  buildArgs,
  clearTranscriptCache,
  commandExists,
  isTranscriptionEnabled,
  loadTranscriptionConfig,
  transcriptionAvailable,
  transcribeFile,
  transcribeFileStreaming,
} from "../src/transcribe.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;

beforeEach(() => {
  clearTranscriptCache();
  root = mkdtempSync(join(TEST_ROOT, "ocg-transcribe-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    TELEGRAM_BOT_TOKEN: "test-token",
    OPENCODE_BASE_URL: "http://127.0.0.1:49374",
    LOG_LEVEL: "info",
    VOICE_TRANSCRIPTION_TIMEOUT_MS: 5000,
    VOICE_ATTACH_AUDIO: false,
    ...overrides,
  } as Config;
}

describe("transcription config", () => {
  test("parses JSON args and exposes the configuration", () => {
    const config = makeConfig({
      VOICE_TRANSCRIBER: "whisper-cli",
      VOICE_TRANSCRIBER_ARGS: '["-f","{input}","-otxt","-of","{output}"]',
      VOICE_TRANSCRIPTION_LANGUAGE: "es",
    });
    const parsed = loadTranscriptionConfig(config);
    expect(parsed.transcriber).toBe("whisper-cli");
    expect(parsed.args).toEqual(["-f", "{input}", "-otxt", "-of", "{output}"]);
    expect(parsed.language).toBe("es");
    expect(isTranscriptionEnabled(config)).toBe(true);
  });

  test("ignores invalid JSON args", () => {
    const config = makeConfig({
      VOICE_TRANSCRIBER: "whisper-cli",
      VOICE_TRANSCRIBER_ARGS: "{not json",
    });
    expect(loadTranscriptionConfig(config).args).toBeUndefined();
  });
});

describe("buildArgs", () => {
  test("replaces placeholders", () => {
    const config = loadTranscriptionConfig(
      makeConfig({
        VOICE_TRANSCRIBER: "demo",
        VOICE_TRANSCRIBER_ARGS: '["run","{input}","--out","{output}.txt","--lang","{language}"]',
        VOICE_TRANSCRIPTION_LANGUAGE: "es",
      }),
    );
    expect(buildArgs(config, "demo", "/tmp/in.ogg", "/tmp/out")).toEqual([
      "run",
      "/tmp/in.ogg",
      "--out",
      "/tmp/out.txt",
      "--lang",
      "es",
    ]);
  });

  test("uses whisper-cli defaults", () => {
    const config = loadTranscriptionConfig(makeConfig({ VOICE_TRANSCRIBER: "whisper-cli" }));
    expect(buildArgs(config, "whisper-cli", "/tmp/in.wav", "/tmp/out")).toEqual([
      "-f",
      "/tmp/in.wav",
      "-otxt",
      "-of",
      "/tmp/out",
    ]);
  });
});

describe("commandExists", () => {
  test("finds an executable in PATH", async () => {
    expect(await commandExists("sh")).toBe(true);
    expect(await commandExists("definitely-not-a-real-command")).toBe(false);
  });
});

describe("transcribeFile", () => {
  test("reads a transcript written by the configured command", async () => {
    const input = join(root, "voice.ogg");
    writeFileSync(input, Buffer.from([1, 2, 3]));
    const config = makeConfig({
      VOICE_TRANSCRIBER: "sh",
      VOICE_TRANSCRIBER_ARGS: '["-c","printf hello-transcript > {output}.txt"]',
    });
    const transcript = await transcribeFile(input, config);
    expect(transcript).toBe("hello-transcript");
  });

  test("falls back to stdout when no output file is produced", async () => {
    const input = join(root, "voice.ogg");
    writeFileSync(input, Buffer.from([1, 2, 3]));
    const config = makeConfig({
      VOICE_TRANSCRIBER: "printf",
      VOICE_TRANSCRIBER_ARGS: '["hello-stdout"]',
    });
    const transcript = await transcribeFile(input, config);
    expect(transcript).toBe("hello-stdout");
  });

  test("throws when the transcriber is missing", async () => {
    const input = join(root, "voice.ogg");
    writeFileSync(input, Buffer.from([1, 2, 3]));
    const config = makeConfig({ VOICE_TRANSCRIBER: "definitely-not-a-real-command" });
    await expect(transcribeFile(input, config)).rejects.toThrow("Transcriber not found");
  });

  test("reports availability", async () => {
    const availableConfig = makeConfig({ VOICE_TRANSCRIBER: "sh" });
    const missingConfig = makeConfig({ VOICE_TRANSCRIBER: "definitely-not-a-real-command" });
    expect(await transcriptionAvailable(availableConfig)).toBe(true);
    expect(await transcriptionAvailable(missingConfig)).toBe(false);
  });
});

describe("transcript cache", () => {
  test("runs the transcriber once for the same audio content", async () => {
    const input = join(root, "voice.ogg");
    writeFileSync(input, Buffer.from([9, 9, 9]));
    const marker = join(root, "runs.txt");
    const config = makeConfig({
      VOICE_TRANSCRIBER: "sh",
      VOICE_TRANSCRIBER_ARGS: `["-c","echo run >> ${marker}; printf cached-transcript > {output}.txt"]`,
    });
    expect(await transcribeFile(input, config)).toBe("cached-transcript");
    expect(await transcribeFile(input, config)).toBe("cached-transcript");
    expect(readFileSync(marker, "utf8").trim().split("\n").length).toBe(1);
  });

  test("does not reuse a transcript for different audio content", async () => {
    const marker = join(root, "runs.txt");
    const config = makeConfig({
      VOICE_TRANSCRIBER: "sh",
      VOICE_TRANSCRIBER_ARGS: `["-c","echo run >> ${marker}; printf t > {output}.txt"]`,
    });
    const first = join(root, "a.ogg");
    const second = join(root, "b.ogg");
    writeFileSync(first, Buffer.from([1]));
    writeFileSync(second, Buffer.from([2]));
    await transcribeFile(first, config);
    await transcribeFile(second, config);
    expect(readFileSync(marker, "utf8").trim().split("\n").length).toBe(2);
  });

  test("reuses a daemon stream transcript without calling the daemon again", async () => {
    const input = join(root, "voice.ogg");
    writeFileSync(input, Buffer.from([7, 7, 7]));
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: hola\n\n");
      res.end("data: hola mundo\n\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const config = makeConfig({
      WHISPER_DAEMON_URL: `http://127.0.0.1:${port}`,
      VOICE_TRANSCRIBER: "sh",
    });
    const partials: string[] = [];
    try {
      expect(await transcribeFileStreaming(input, config, (p) => { partials.push(p); })).toBe("hola mundo");
      expect(await transcribeFileStreaming(input, config, (p) => { partials.push(p); })).toBe("hola mundo");
    } finally {
      server.close();
    }
    expect(hits).toBe(1);
    expect(partials.at(-1)).toBe("hola mundo");
  });
});
