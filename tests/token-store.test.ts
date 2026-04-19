import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { TokenStore } from "../src/token-store.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "weixin-ilink-test-"));
}

describe("TokenStore persistence", () => {
  let baseDir: string;
  let storeDir: string;
  let store: TokenStore;

  beforeEach(() => {
    baseDir = makeTempDir();
    storeDir = path.join(baseDir, ".weixin-ilink-bot");
    store = new TokenStore({ dir: storeDir });
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("returns null when no token file exists", () => {
    expect(store.loadToken()).toBeNull();
  });

  it("round-trips save → load", () => {
    store.save("my-secret-token");
    expect(store.loadToken()).toBe("my-secret-token");
  });

  it("trims whitespace on load", () => {
    store.save("  tok-with-spaces  ");
    expect(store.loadToken()).toBe("tok-with-spaces");
  });

  it("returns null for empty persisted token", () => {
    store.save("");
    expect(store.loadToken()).toBeNull();
  });

  it("clear removes the file", () => {
    store.save("tok");
    expect(store.loadToken()).toBe("tok");
    store.clear();
    expect(store.loadToken()).toBeNull();
  });

  it("writes with restricted permissions (0o600)", () => {
    store.save("tok");
    const stat = fs.statSync(store.getFilePath());
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it("creates dir with 0o700 permissions", () => {
    store.save("tok");
    const stat = fs.statSync(storeDir);
    expect(stat.mode & 0o777).toBe(0o700);
  });

  it("getFilePath returns expected path", () => {
    expect(store.getFilePath()).toBe(path.join(storeDir, "token"));
  });

  it("clear is idempotent", () => {
    store.clear();
    store.clear();
    expect(store.loadToken()).toBeNull();
  });

  it("supports custom file name", () => {
    const customStore = new TokenStore({ dir: storeDir, fileName: "creds.json" });
    customStore.save("x");
    expect(customStore.getFilePath()).toBe(path.join(storeDir, "creds.json"));
    expect(customStore.loadToken()).toBe("x");
  });
});

describe("TokenStore.resolve (file → env → null)", () => {
  const origEnv = process.env.ILINK_TOKEN;
  let baseDir: string;
  let store: TokenStore;

  beforeEach(() => {
    baseDir = makeTempDir();
    store = new TokenStore({ dir: path.join(baseDir, ".weixin-ilink-bot") });
    delete process.env.ILINK_TOKEN;
  });

  afterEach(() => {
    if (origEnv === undefined) {
      delete process.env.ILINK_TOKEN;
    } else {
      process.env.ILINK_TOKEN = origEnv;
    }
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("returns null when no file and no env", () => {
    expect(store.resolve()).toBeNull();
  });

  it("returns persisted token when file exists", () => {
    store.save("persisted-tok");
    expect(store.resolve()?.token).toBe("persisted-tok");
  });

  it("falls back to ILINK_TOKEN env when no file", () => {
    process.env.ILINK_TOKEN = "env-tok";
    expect(store.resolve()?.token).toBe("env-tok");
  });

  it("prefers persisted token over env var", () => {
    store.save("persisted-tok");
    process.env.ILINK_TOKEN = "env-tok";
    expect(store.resolve()?.token).toBe("persisted-tok");
  });

  it("trims env var value", () => {
    process.env.ILINK_TOKEN = "  trimmed  ";
    expect(store.resolve()?.token).toBe("trimmed");
  });

  it("returns null for empty env", () => {
    process.env.ILINK_TOKEN = "";
    expect(store.resolve()).toBeNull();
  });

  it("returns null for whitespace-only env", () => {
    process.env.ILINK_TOKEN = "   ";
    expect(store.resolve()).toBeNull();
  });

  it("disables env fallback when envVar is null", () => {
    process.env.ILINK_TOKEN = "env-tok";
    const noEnvStore = new TokenStore({
      dir: path.join(baseDir, ".weixin-ilink-bot"),
      envVar: null,
    });
    expect(noEnvStore.resolve()).toBeNull();
  });

  it("supports custom env var name", () => {
    process.env.MY_CUSTOM_TOKEN = "custom-env-tok";
    try {
      const customStore = new TokenStore({
        dir: path.join(baseDir, ".weixin-ilink-bot"),
        envVar: "MY_CUSTOM_TOKEN",
      });
      expect(customStore.resolve()?.token).toBe("custom-env-tok");
    } finally {
      delete process.env.MY_CUSTOM_TOKEN;
    }
  });
});

describe("TokenStore JSON persistence (token + baseUrl)", () => {
  let baseDir: string;
  let store: TokenStore;

  beforeEach(() => {
    baseDir = makeTempDir();
    store = new TokenStore({ dir: path.join(baseDir, ".weixin-ilink-bot") });
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("loads token and baseUrl from JSON file", () => {
    store.save("tok-1", "https://example-ilink.qq.com");
    const c = store.resolve();
    expect(c?.token).toBe("tok-1");
    expect(c?.baseUrl).toBe("https://example-ilink.qq.com");
    expect(store.loadToken()).toBe("tok-1");
  });

  it("still reads legacy plain-text token files", () => {
    fs.mkdirSync(path.join(baseDir, ".weixin-ilink-bot"), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(store.getFilePath(), "legacy-token\n", {
      encoding: "utf-8",
      mode: 0o600,
    });
    expect(store.loadToken()).toBe("legacy-token");
    expect(store.resolve()?.baseUrl).toBeUndefined();
  });
});
