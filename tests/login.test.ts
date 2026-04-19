import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { runILinkLogin } from "../src/login.js";
import { TokenStore } from "../src/token-store.js";
import * as clientModule from "../src/client.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "weixin-ilink-login-test-"));
}

vi.mock("../src/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof clientModule>();
  const MockILinkClient = vi.fn();
  return {
    ...actual,
    ILinkClient: MockILinkClient,
  };
});

describe("runILinkLogin", () => {
  let baseDir: string;
  let output: string[];
  const mockWrite = (msg: string) => {
    output.push(msg);
  };

  let mockLoginStart: ReturnType<typeof vi.fn>;
  let mockLoginPoll: ReturnType<typeof vi.fn>;
  let mockSetToken: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    baseDir = makeTempDir();
    output = [];

    mockLoginStart = vi.fn();
    mockLoginPoll = vi.fn();
    mockSetToken = vi.fn();

    vi.mocked(clientModule.ILinkClient).mockImplementation(function (
      this: any,
      cfg: { baseUrl: string },
    ) {
      this._cfg = cfg;
      this.loginStart = mockLoginStart;
      this.loginPoll = mockLoginPoll;
      this.setToken = mockSetToken;
      this.getBaseUrl = () =>
        this._cfg?.baseUrl ?? "https://ilinkai.weixin.qq.com";
      this.setBaseUrl = (u: string) => {
        this._cfg = { ...this._cfg, baseUrl: u };
      };
      return this;
    } as any);
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("completes login flow: start → poll → persist", async () => {
    mockLoginStart.mockResolvedValue({
      token: "start-tok",
      qrCodeUrl: "https://example.com/qr",
    });
    mockLoginPoll
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ token: "final-tok", nickname: "TestUser" });

    const store = new TokenStore({ dir: baseDir });
    const result = await runILinkLogin({
      baseUrl: "https://ilinkai.weixin.qq.com",
      pollIntervalMs: 10,
      timeoutMs: 5000,
      write: mockWrite,
      tokenStore: store,
    });

    expect(result.token).toBe("final-tok");
    expect(result.nickname).toBe("TestUser");

    expect(fs.existsSync(store.getFilePath())).toBe(true);
    const saved = JSON.parse(fs.readFileSync(store.getFilePath(), "utf-8")) as {
      token: string;
      baseUrl: string;
    };
    expect(saved.token).toBe("final-tok");
    expect(saved.baseUrl).toBe("https://ilinkai.weixin.qq.com");

    const allOutput = output.join("");
    expect(allOutput).toContain("https://example.com/qr");
    expect(allOutput).toContain("扫码成功");
    expect(allOutput).toContain("TestUser");
  });

  it("skips persistence when tokenStore is null", async () => {
    mockLoginStart.mockResolvedValue({
      token: "start-tok",
      qrCodeUrl: "https://example.com/qr",
    });
    mockLoginPoll.mockResolvedValueOnce({ token: "final-tok" });

    const result = await runILinkLogin({
      baseUrl: "https://ilinkai.weixin.qq.com",
      pollIntervalMs: 10,
      timeoutMs: 5000,
      write: mockWrite,
      tokenStore: null,
    });

    expect(result.token).toBe("final-tok");
    // Nothing should have been written inside the temp dir.
    expect(fs.readdirSync(baseDir)).toEqual([]);
  });

  it("handles immediate login (loginStart returns nickname)", async () => {
    mockLoginStart.mockResolvedValue({
      token: "immediate-tok",
      nickname: "AlreadyLoggedIn",
      qrCodeUrl: "https://example.com/qr",
    });

    const result = await runILinkLogin({
      baseUrl: "https://ilinkai.weixin.qq.com",
      write: mockWrite,
      tokenStore: null,
    });

    expect(result.token).toBe("immediate-tok");
    expect(result.nickname).toBe("AlreadyLoggedIn");
    expect(mockLoginPoll).not.toHaveBeenCalled();
  });

  it("times out when QR is not scanned", async () => {
    mockLoginStart.mockResolvedValue({
      token: "start-tok",
      qrCodeUrl: "https://example.com/qr",
    });
    mockLoginPoll.mockResolvedValue(null);

    await expect(
      runILinkLogin({
        baseUrl: "https://ilinkai.weixin.qq.com",
        pollIntervalMs: 10,
        timeoutMs: 50,
        write: mockWrite,
        tokenStore: null,
      }),
    ).rejects.toThrow(/扫码超时/);
  });

  it("propagates network errors from loginStart", async () => {
    mockLoginStart.mockRejectedValue(new Error("Network error"));

    await expect(
      runILinkLogin({
        baseUrl: "https://ilinkai.weixin.qq.com",
        write: mockWrite,
        tokenStore: null,
      }),
    ).rejects.toThrow("Network error");
  });

  it("propagates network errors from loginPoll", async () => {
    mockLoginStart.mockResolvedValue({
      token: "start-tok",
      qrCodeUrl: "https://example.com/qr",
    });
    mockLoginPoll.mockRejectedValue(new Error("Poll network error"));

    await expect(
      runILinkLogin({
        baseUrl: "https://ilinkai.weixin.qq.com",
        pollIntervalMs: 10,
        timeoutMs: 5000,
        write: mockWrite,
        tokenStore: null,
      }),
    ).rejects.toThrow("Poll network error");
  });

  it("calls setToken when loginStart returns a token", async () => {
    mockLoginStart.mockResolvedValue({
      token: "start-tok",
      qrCodeUrl: "https://example.com/qr",
    });
    mockLoginPoll.mockResolvedValueOnce({ token: "final-tok", nickname: "U" });

    await runILinkLogin({
      baseUrl: "https://ilinkai.weixin.qq.com",
      pollIntervalMs: 10,
      timeoutMs: 5000,
      write: mockWrite,
      tokenStore: null,
    });

    expect(mockSetToken).toHaveBeenCalledWith("start-tok");
  });

  it("displays message when no QR URL returned", async () => {
    mockLoginStart.mockResolvedValue({ token: "t" });
    mockLoginPoll.mockResolvedValueOnce({ token: "final-tok" });

    await runILinkLogin({
      baseUrl: "https://ilinkai.weixin.qq.com",
      pollIntervalMs: 10,
      timeoutMs: 5000,
      write: mockWrite,
      tokenStore: null,
    });

    const allOutput = output.join("");
    expect(allOutput).toContain("未返回二维码 URL");
  });
});
