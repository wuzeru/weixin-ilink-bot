/**
 * iLink Bot API client — HTTP/JSON aligned with WeChat's official ClawBot / iLink protocol.
 *
 * Default base URL: `https://ilinkai.weixin.qq.com`
 * Path prefix:      `/ilink/bot/*`
 *
 * After QR-code confirmation the server may return a new `baseurl` that **must**
 * be used for subsequent `getupdates` / `sendmessage`; keeping the default host
 * after a successful login can silently break message polling.
 */

import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";

/** Official iLink API base URL. */
export const DEFAULT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";

/** Channel version required by the protocol. Other values may cause odd errors. */
const CHANNEL_VERSION = "1.0.0";

/**
 * Normalize a user-supplied base URL. Historical docs mentioned `api.ilink.bot`
 * which typically fails DNS; we force it back to the canonical host.
 */
export function normalizeILinkBaseUrl(input: string): string {
  const trimmed = input.trim().replace(/\/$/, "");
  const base = trimmed || DEFAULT_ILINK_BASE_URL;
  try {
    const href =
      base.startsWith("http://") || base.startsWith("https://")
        ? base
        : `https://${base}`;
    const parsed = new URL(href);
    if (parsed.hostname === "api.ilink.bot") {
      return DEFAULT_ILINK_BASE_URL;
    }
  } catch {
    /* return as-is for non-URL inputs */
  }
  return base;
}

/** Unfold undici/Node fetch failure causes (ENOTFOUND, proxy, TLS, …). */
export function explainFetchError(url: string, err: unknown): string {
  if (!(err instanceof Error)) {
    return `${String(err)} — ${url}`;
  }
  const bits: string[] = [err.message];
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) {
    bits.push(`${cause.name}: ${cause.message}`);
  } else if (
    cause != null &&
    typeof cause === "object" &&
    "code" in cause &&
    (cause as { code?: unknown }).code != null
  ) {
    bits.push(`code=${String((cause as { code: unknown }).code)}`);
  } else if (cause != null) {
    bits.push(String(cause));
  }
  return `${bits.join(" · ")} — ${url}`;
}

export class ILinkSessionExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ILinkSessionExpiredError";
  }
}

// ── Types ───────────────────────────────────────────────────────────────────

export interface ILinkConfig {
  /** iLink API base URL */
  baseUrl: string;
  /** bot_token (Bearer), obtained after QR-code confirmation. */
  token: string;
  /**
   * Called with raw message JSON when it cannot be mapped to an
   * `ILinkIncomingMessage`. Useful for debugging unknown protocol shapes.
   */
  onUnmappedMessage?: (raw: unknown) => void;
}

export interface ILinkLoginResult {
  token: string;
  qrCodeUrl?: string;
  nickname?: string;
}

/** Inbound image/file (CDN + AES), produced by `mapWeixinMessage`. */
export interface ILinkMediaItem {
  kind: "file" | "image";
  fileName: string;
  url: string;
  aesKey: string;
}

export interface ILinkIncomingMessage {
  msgId: string;
  from: string;
  to: string;
  type: "text" | "image" | "file" | string;
  content?: string;
  /** CDN media references that must be downloaded + AES-decrypted. */
  mediaItems?: ILinkMediaItem[];
  contextToken: string;
  timestamp: number;
  raw?: unknown;
}

export interface ILinkSyncResult {
  messages: ILinkIncomingMessage[];
  nextKey: string;
}

export interface ILinkSendOptions {
  to: string;
  content: string;
  contextToken: string;
}

export interface ILinkSendFileOptions {
  to: string;
  contextToken: string;
  /** Absolute path of the local file to upload. */
  filePath: string;
  fileName: string;
}

// ── Client ──────────────────────────────────────────────────────────────────

export class ILinkClient {
  private baseUrl: string;
  private token: string;
  private onUnmappedMessage?: (raw: unknown) => void;
  /** qrcode returned by `get_bot_qrcode`, used to poll `get_qrcode_status`. */
  private pendingQrcode: string | null = null;

  constructor(config: ILinkConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, "");
    this.token = config.token;
    this.onUnmappedMessage = config.onUnmappedMessage;
  }

  setToken(token: string): void {
    this.token = token;
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url.replace(/\/$/, "");
  }

  /** Current API base URL (may be overwritten by server-issued `baseurl` after login). */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  private randomXWechatUin(): string {
    const n = crypto.randomBytes(4).readUInt32BE(0);
    return Buffer.from(String(n), "utf8").toString("base64");
  }

  private postHeaders(token: string): Record<string, string> {
    return {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      Authorization: `Bearer ${token}`,
      "X-WECHAT-UIN": this.randomXWechatUin(),
    };
  }

  private async safeFetch(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (err) {
      throw new Error(`iLink network error: ${explainFetchError(url, err)}`);
    }
  }

  private async parsePostJson(
    res: Response,
    method: string,
  ): Promise<Record<string, unknown>> {
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `iLink ${method} HTTP ${res.status} ${res.statusText} – ${text.slice(0, 200)}`,
      );
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`iLink ${method}: invalid JSON`);
    }
    if (body.errcode === -14) {
      throw new ILinkSessionExpiredError(
        `iLink ${method}: session expired (errcode -14) – ${String(body.errmsg ?? "")}`,
      );
    }
    if (body.ret !== undefined && body.ret !== 0) {
      throw new Error(
        `iLink ${method} failed: ret=${String(body.ret)} errcode=${String(body.errcode)} – ${text.slice(0, 200)}`,
      );
    }
    return body;
  }

  // ── Login (GET, no bot_token needed) ─────────────────────────────────────

  /** GET /ilink/bot/get_bot_qrcode?bot_type=3 */
  async loginStart(): Promise<ILinkLoginResult> {
    const url = `${this.baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`;
    const res = await this.safeFetch(url);
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `iLink loginStart HTTP ${res.status} – ${text.slice(0, 200)}`,
      );
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error("iLink loginStart: invalid JSON");
    }
    if (body.ret !== 0) {
      throw new Error(
        `iLink loginStart failed: ret=${String(body.ret)} – ${text.slice(0, 200)}`,
      );
    }
    const qrcode = String(body.qrcode ?? "");
    const qrUrl = body.qrcode_img_content as string | undefined;
    this.pendingQrcode = qrcode || null;
    return {
      token: "",
      qrCodeUrl: qrUrl,
    };
  }

  /**
   * Poll QR-code scan status. The server may hold the connection for tens of
   * seconds. Returns one of: wait / scaned / confirmed / expired.
   */
  async loginPoll(): Promise<ILinkLoginResult | null> {
    if (!this.pendingQrcode) {
      throw new Error("loginPoll: call loginStart first");
    }
    const q = encodeURIComponent(this.pendingQrcode);
    const url = `${this.baseUrl}/ilink/bot/get_qrcode_status?qrcode=${q}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45_000);
    let res: Response;
    try {
      res = await this.safeFetch(url, {
        method: "GET",
        headers: { "iLink-App-ClientVersion": "1" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `iLink loginPoll HTTP ${res.status} – ${text.slice(0, 200)}`,
      );
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error("iLink loginPoll: invalid JSON");
    }
    if (body.ret !== 0) {
      throw new Error(
        `iLink loginPoll failed: ret=${String(body.ret)} – ${text.slice(0, 200)}`,
      );
    }

    const status = String(body.status ?? "");
    if (status === "wait" || status === "scaned") {
      return null;
    }
    if (status === "expired") {
      this.pendingQrcode = null;
      throw new Error("iLink QR code expired — run login again");
    }
    if (status === "confirmed") {
      const botToken = String(body.bot_token ?? "");
      if (!botToken) {
        throw new Error("iLink loginPoll: confirmed but missing bot_token");
      }
      const baseurl = body.baseurl;
      if (typeof baseurl === "string" && baseurl.trim()) {
        this.baseUrl = baseurl.replace(/\/$/, "");
      }
      this.token = botToken;
      this.pendingQrcode = null;
      const nick =
        (body.ilink_user_id as string) || (body.ilink_bot_id as string);
      return {
        token: botToken,
        nickname: nick || undefined,
      };
    }
    return null;
  }

  // ── Sync (POST /ilink/bot/getupdates) ────────────────────────────────────

  async sync(
    syncKey: string = "",
    timeoutMs: number = 35_000,
  ): Promise<ILinkSyncResult> {
    const url = `${this.baseUrl}/ilink/bot/getupdates`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs + 10_000);

    try {
      const res = await this.safeFetch(url, {
        method: "POST",
        headers: this.postHeaders(this.token),
        body: JSON.stringify({
          get_updates_buf: syncKey,
          base_info: { channel_version: CHANNEL_VERSION },
        }),
        signal: controller.signal,
      });
      const body = await this.parsePostJson(res, "getupdates");
      const rawMsgs = (body.msgs ??
        body.messages ??
        (body as { Msgs?: unknown }).Msgs ??
        []) as Record<string, unknown>[];
      const messages: ILinkIncomingMessage[] = [];
      for (const m of rawMsgs) {
        const mapped = mapWeixinMessage(m as Record<string, unknown>);
        if (mapped) messages.push(mapped);
        else if (this.onUnmappedMessage) {
          this.onUnmappedMessage(m);
        }
      }
      const nextBuf = String(
        body.get_updates_buf ?? body.next_key ?? syncKey ?? "",
      );
      return { messages, nextKey: nextBuf };
    } finally {
      clearTimeout(timer);
    }
  }

  // ── Send (POST /ilink/bot/sendmessage) ───────────────────────────────────

  async sendText(opts: ILinkSendOptions): Promise<void> {
    const clientId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const res = await this.safeFetch(`${this.baseUrl}/ilink/bot/sendmessage`, {
      method: "POST",
      headers: this.postHeaders(this.token),
      body: JSON.stringify({
        msg: {
          from_user_id: "",
          to_user_id: opts.to,
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          context_token: opts.contextToken,
          item_list: [
            { type: 1, text_item: { text: opts.content } },
          ],
        },
        base_info: { channel_version: CHANNEL_VERSION },
      }),
    });
    await this.parsePostJson(res, "sendmessage");
  }

  // ── Upload (POST /ilink/bot/upload) ──────────────────────────────────────

  /**
   * Upload a local file; returns an iLink `media_id` to pass to `sendFile`.
   * Uses multipart/form-data.
   */
  async uploadFile(filePath: string, fileName: string): Promise<string> {
    const fileBuffer = await fs.promises.readFile(filePath);
    const boundary = `----FormBoundary${crypto.randomBytes(8).toString("hex")}`;
    const safeFileName = sanitizeMultipartFileName(fileName);

    const headerPart = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${safeFileName}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
    );
    const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`);
    const body = Buffer.concat([headerPart, fileBuffer, footerPart]);

    const headers: Record<string, string> = {
      ...this.postHeaders(this.token),
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
    };

    const res = await this.safeFetch(`${this.baseUrl}/ilink/bot/upload`, {
      method: "POST",
      headers,
      body,
    });

    const responseBody = await this.parsePostJson(res, "upload");
    const mediaId = String(responseBody.media_id ?? responseBody.mediaId ?? "");
    if (!mediaId) {
      throw new Error(
        `iLink upload: response missing media_id — ${JSON.stringify(responseBody).slice(0, 200)}`,
      );
    }
    return mediaId;
  }

  /**
   * Send a file message to a WeChat user.
   * Uploads the file first, then sends a `type=4` file message.
   */
  async sendFile(opts: ILinkSendFileOptions): Promise<void> {
    const mediaId = await this.uploadFile(opts.filePath, opts.fileName);
    const clientId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const fileSize = (await fs.promises.stat(opts.filePath)).size;
    const ext = path.extname(opts.fileName).replace(".", "").toLowerCase();

    const res = await this.safeFetch(`${this.baseUrl}/ilink/bot/sendmessage`, {
      method: "POST",
      headers: this.postHeaders(this.token),
      body: JSON.stringify({
        msg: {
          from_user_id: "",
          to_user_id: opts.to,
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          context_token: opts.contextToken,
          item_list: [
            {
              type: 4,
              file_item: {
                file_name: opts.fileName,
                file_size: fileSize,
                file_ext: ext,
                media_id: mediaId,
              },
            },
          ],
        },
        base_info: { channel_version: CHANNEL_VERSION },
      }),
    });
    await this.parsePostJson(res, "sendmessage(file)");
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Strip CRLF/quotes from multipart Content-Disposition filename; fall back to
 * a safe default that preserves the extension when the input is pathological.
 */
function sanitizeMultipartFileName(fileName: string): string {
  const sanitized = fileName
    .replace(/[\x00-\x1f\x7f"\\;\r\n<>/:*?|]/g, "_")
    .trim();
  if (/[\p{L}\p{N}]/u.test(sanitized)) return sanitized;

  const ext = path.extname(fileName).replace(/[^a-zA-Z0-9.]/g, "");
  if (ext && ext !== ".") return `file${ext}`;
  return "file.bin";
}

function pickNum(m: Record<string, unknown>, ...keys: string[]): number {
  for (const k of keys) {
    const v = m[k];
    if (v !== undefined && v !== null && v !== "") {
      const n = Number(v);
      if (!Number.isNaN(n)) return n;
    }
  }
  return NaN;
}

function pickStr(m: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = m[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return "";
}

function pickStrFrom(
  obj: Record<string, unknown> | undefined,
  ...keys: string[]
): string {
  if (!obj) return "";
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return "";
}

/** Parse CDN + AES from file/image/video sub-object (snake_case / camelCase tolerant). */
function buildMediaFromPayload(
  payload: Record<string, unknown>,
  kind: "file" | "image",
  defaultName: string,
): ILinkMediaItem | null {
  const name = pickStrFrom(payload, "file_name", "fileName") || defaultName;
  const media = (payload.media ?? payload.cdn_media ?? payload.cdnMedia) as
    | Record<string, unknown>
    | undefined;
  const url = pickStrFrom(
    media ?? {},
    "url",
    "full_url",
    "fullUrl",
    "download_url",
    "downloadUrl",
    "cdn_url",
  );
  const aesKey =
    pickStrFrom(payload, "aes_key", "aeskey", "aesKey") ||
    pickStrFrom(media ?? {}, "aes_key", "aeskey", "aesKey");
  if (!url || !aesKey) return null;
  return { kind, fileName: name, url, aesKey };
}

/** Extract image/file CDN reference from an item; tolerates missing `type`. */
function extractMediaFromItem(
  it: Record<string, unknown>,
): ILinkMediaItem | null {
  const filePayload = (it.file_item ?? it.fileItem) as
    | Record<string, unknown>
    | undefined;
  if (filePayload && typeof filePayload === "object") {
    const got = buildMediaFromPayload(filePayload, "file", "file.bin");
    if (got) return got;
  }
  const imgPayload = (it.image_item ?? it.imageItem) as
    | Record<string, unknown>
    | undefined;
  if (imgPayload && typeof imgPayload === "object") {
    const got = buildMediaFromPayload(imgPayload, "image", "image.jpg");
    if (got) return got;
  }
  const vidPayload = (it.video_item ?? it.videoItem) as
    | Record<string, unknown>
    | undefined;
  if (vidPayload && typeof vidPayload === "object") {
    const got = buildMediaFromPayload(vidPayload, "file", "video.mp4");
    if (got) return got;
  }

  const voicePayload = (it.voice_item ?? it.voiceItem) as
    | Record<string, unknown>
    | undefined;
  if (voicePayload && typeof voicePayload === "object") {
    const media = voicePayload.media as Record<string, unknown> | undefined;
    if (media && typeof media === "object") {
      const got = buildMediaFromPayload(media, "file", "voice.voice");
      if (got) return got;
    }
  }

  const typ = pickNum(it, "type", "Type");
  if (typ === 2) {
    const ii = (it.image_item ?? it.imageItem) as
      | Record<string, unknown>
      | undefined;
    const payload = (ii ?? it) as Record<string, unknown>;
    return buildMediaFromPayload(payload, "image", "image.jpg");
  }
  if (typ === 4) {
    const fi = (it.file_item ?? it.fileItem) as
      | Record<string, unknown>
      | undefined;
    if (!fi) return null;
    return buildMediaFromPayload(fi, "file", "file.bin");
  }
  if (typ === 3) {
    const nested =
      (it.file_item ?? it.fileItem ?? it.video_item ?? it.videoItem) as
        | Record<string, unknown>
        | undefined;
    if (nested && typeof nested === "object") {
      const got = buildMediaFromPayload(nested, "file", "media.bin");
      if (got) return got;
    }
    const imgOnly = (it.image_item ?? it.imageItem) as
      | Record<string, unknown>
      | undefined;
    if (imgOnly && typeof imgOnly === "object") {
      const got = buildMediaFromPayload(imgOnly, "image", "image.jpg");
      if (got) return got;
    }
  }
  return null;
}

/** User-side message (message_type === 1) with text and/or media items. */
export function mapWeixinMessage(
  m: Record<string, unknown>,
): ILinkIncomingMessage | null {
  const mt = pickNum(m, "message_type", "messageType");
  // Some `getupdates` payloads omit message_type — treat NaN as "user message".
  if (Number.isFinite(mt) && mt !== 1) return null;

  const items = (m.item_list ?? m.itemList ?? []) as Record<string, unknown>[];
  const parts: string[] = [];
  const mediaItems: ILinkMediaItem[] = [];
  for (const it of items) {
    const typ = pickNum(it, "type", "Type");
    const ti = (it.text_item ?? it.textItem) as
      | Record<string, unknown>
      | undefined;
    const hasTextItem = ti && typeof ti.text === "string" && ti.text.length > 0;
    if (typ === 1 || (Number.isNaN(typ) && hasTextItem)) {
      const text = hasTextItem ? String(ti!.text) : "";
      if (text) parts.push(text);
    }

    const vi = (it.voice_item ?? it.voiceItem) as
      | Record<string, unknown>
      | undefined;
    const hasVoiceText =
      vi && typeof vi.text === "string" && (vi.text as string).length > 0;
    if (typ === 3 && hasVoiceText) {
      const voiceText = String(vi!.text);
      if (voiceText) parts.push(voiceText);
    }

    const media = extractMediaFromItem(it);
    if (media) mediaItems.push(media);
  }
  const content = parts.join("\n");
  if (!content && mediaItems.length === 0) return null;

  const midStr = pickStr(m, "message_id", "messageId");
  const midNum = pickNum(m, "message_id", "messageId");
  const msgId = midStr || (Number.isFinite(midNum) ? String(midNum) : "");

  let msgType: ILinkIncomingMessage["type"] = "text";
  if (!content && mediaItems.length > 0) {
    msgType = mediaItems[0]!.kind === "image" ? "image" : "file";
  } else if (content && mediaItems.length > 0) {
    msgType = "text";
  }

  return {
    msgId,
    from: pickStr(m, "from_user_id", "fromUserId"),
    to: pickStr(m, "to_user_id", "toUserId"),
    type: msgType,
    content: content || undefined,
    mediaItems: mediaItems.length > 0 ? mediaItems : undefined,
    contextToken: pickStr(m, "context_token", "contextToken"),
    timestamp: pickNum(m, "create_time_ms", "createTimeMs", "timestamp") || 0,
    raw: m,
  };
}
