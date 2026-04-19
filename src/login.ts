/**
 * Interactive QR-code login flow for the terminal.
 *
 * Prints the QR URL, polls `loginPoll` until the user scans and confirms,
 * optionally persists the resulting credentials, and returns them.
 */

import { ILinkClient } from "./client.js";
import { TokenStore } from "./token-store.js";

export interface LoginOptions {
  /** iLink API base URL */
  baseUrl: string;
  /** Polling interval in ms. Default: 3000. */
  pollIntervalMs?: number;
  /** Max time to wait for scan, in ms. Default: 120000. */
  timeoutMs?: number;
  /** Writer for terminal output. Default: `process.stdout.write`. */
  write?: (msg: string) => void;
  /**
   * Optional store to persist the token + baseUrl after a successful login.
   * Pass `null` to skip persistence and only return the token.
   */
  tokenStore?: TokenStore | null;
}

export interface LoginResult {
  token: string;
  /** Base URL issued by the server; must be used together with `token`. */
  baseUrl?: string;
  nickname?: string;
}

export async function runILinkLogin(options: LoginOptions): Promise<LoginResult> {
  const pollInterval = options.pollIntervalMs ?? 3_000;
  const timeout = options.timeoutMs ?? 120_000;
  const write = options.write ?? ((msg: string) => process.stdout.write(msg));
  const tokenStore =
    options.tokenStore === undefined ? new TokenStore() : options.tokenStore;

  const client = new ILinkClient({ baseUrl: options.baseUrl, token: "" });

  write("[ilink-login] 正在获取登录二维码…\n");
  const startResult = await client.loginStart();

  if (startResult.qrCodeUrl) {
    write("\n[ilink-login] 请用微信扫描以下链接中的二维码完成登录：\n");
    write(`  ${startResult.qrCodeUrl}\n\n`);
  } else {
    write("[ilink-login] 未返回二维码 URL，请检查 iLink 服务配置。\n");
  }

  // Fast path: server already returned a token + nickname (e.g. remembered session).
  if (startResult.token && startResult.nickname) {
    write(`[ilink-login] 已登录：${startResult.nickname}\n`);
    const bu = client.getBaseUrl();
    persistIfNeeded(tokenStore, startResult.token, bu, write);
    return {
      token: startResult.token,
      baseUrl: bu,
      nickname: startResult.nickname,
    };
  }

  if (startResult.token) {
    client.setToken(startResult.token);
  }

  write("[ilink-login] 等待扫码中…\n");
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    await sleep(pollInterval);

    const pollResult = await client.loginPoll();
    if (pollResult) {
      const token = pollResult.token;
      const nickname = pollResult.nickname;
      write(
        `[ilink-login] 扫码成功！${nickname ? `欢迎：${nickname}` : ""}\n`,
      );
      const bu = client.getBaseUrl();
      persistIfNeeded(tokenStore, token, bu, write);
      return { token, baseUrl: bu, nickname };
    }
  }

  throw new Error(
    `iLink 扫码超时（${Math.round(timeout / 1000)} 秒内未完成扫码）`,
  );
}

function persistIfNeeded(
  store: TokenStore | null,
  token: string,
  baseUrl: string,
  write: (msg: string) => void,
): void {
  if (!store) return;
  store.save(token, baseUrl);
  write(`[ilink-login] Token 已保存至 ${store.getFilePath()}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
