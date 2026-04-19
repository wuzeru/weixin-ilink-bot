/**
 * iLink credential persistence (token + optional baseUrl).
 *
 * After QR-code confirmation the server may return a new `baseurl`; subsequent
 * `getupdates` / `sendmessage` calls **must** use it. Storing only the token
 * and always connecting to the default host can cause "login succeeds but no
 * messages arrive".
 *
 * File format:
 *   - Modern: `{"token":"...","baseUrl":"https://..."}` (single-line JSON)
 *   - Legacy: plain-text token (still read transparently)
 */

import * as fs from "fs";
import * as path from "path";
import * as os from "os";

export interface PersistedCredentials {
  token: string;
  baseUrl?: string;
}

export interface TokenStoreOptions {
  /** Directory that holds the credential file. Default: `~/.weixin-ilink-bot`. */
  dir?: string;
  /** File name inside `dir`. Default: `token`. */
  fileName?: string;
  /**
   * Environment variable to consult as a fallback when no file exists.
   * Default: `ILINK_TOKEN`. Pass `null` to disable env fallback entirely.
   */
  envVar?: string | null;
}

const DEFAULT_DIR_NAME = ".weixin-ilink-bot";
const DEFAULT_FILE_NAME = "token";
const DEFAULT_ENV_VAR = "ILINK_TOKEN";

export class TokenStore {
  private readonly dir: string;
  private readonly fileName: string;
  private readonly envVar: string | null;

  constructor(options: TokenStoreOptions = {}) {
    this.dir = options.dir ?? path.join(os.homedir(), DEFAULT_DIR_NAME);
    this.fileName = options.fileName ?? DEFAULT_FILE_NAME;
    this.envVar = options.envVar === undefined ? DEFAULT_ENV_VAR : options.envVar;
  }

  getFilePath(): string {
    return path.join(this.dir, this.fileName);
  }

  /** Read credentials from disk only (no env fallback). */
  loadFromFile(): PersistedCredentials | null {
    try {
      const file = this.getFilePath();
      if (!fs.existsSync(file)) return null;
      const raw = fs.readFileSync(file, "utf-8");
      return parsePersistedFile(raw);
    } catch {
      return null;
    }
  }

  loadToken(): string | null {
    return this.loadFromFile()?.token ?? null;
  }

  /** Save token and (optionally) the server-issued baseUrl. */
  save(token: string, baseUrl?: string): void {
    if (!fs.existsSync(this.dir)) {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } else {
      try {
        fs.chmodSync(this.dir, 0o700);
      } catch {
        /* best effort */
      }
    }
    const file = this.getFilePath();
    const payload =
      baseUrl && baseUrl.trim()
        ? `${JSON.stringify({ token, baseUrl: baseUrl.trim().replace(/\/$/, "") })}\n`
        : token;
    fs.writeFileSync(file, payload, { encoding: "utf-8", mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  }

  clear(): void {
    try {
      const file = this.getFilePath();
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      /* best effort */
    }
  }

  /** File credentials → env fallback → null. */
  resolve(): PersistedCredentials | null {
    const fromFile = this.loadFromFile();
    if (fromFile?.token) return fromFile;
    if (this.envVar) {
      const envToken = process.env[this.envVar]?.trim();
      if (envToken) return { token: envToken };
    }
    return null;
  }
}

function parsePersistedFile(raw: string): PersistedCredentials | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const j = JSON.parse(trimmed) as {
        token?: unknown;
        baseUrl?: unknown;
      };
      if (typeof j.token !== "string" || !j.token.trim()) return null;
      const baseUrl =
        typeof j.baseUrl === "string" && j.baseUrl.trim()
          ? j.baseUrl.trim().replace(/\/$/, "")
          : undefined;
      return { token: j.token.trim(), baseUrl };
    } catch {
      return null;
    }
  }
  return { token: trimmed };
}
