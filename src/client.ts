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
import * as crypto from "crypto";

/** Official iLink API base URL. */
export const DEFAULT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";

/**
 * Channel version sent in `base_info`. The official protocol docs mandate
 * `"2.0.0"`, but most community SDKs use `"1.0.0"` for text / long-poll and
 * that works in practice. Media (file/voice/video) paths, however, require
 * `"2.0.0"` — with `"1.0.0"` the CDN upload succeeds but the WeChat client
 * silently drops the attachment. We keep both constants and route per-call.
 */
const CHANNEL_VERSION = "1.0.0";
const MEDIA_CHANNEL_VERSION = "2.0.0";

/** novac2c CDN base URL. Media uploads/downloads go here, NOT through ilinkai.weixin.qq.com. */
const DEFAULT_ILINK_CDN_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const CDN_UPLOAD_MAX_RETRIES = 3;

/** `getuploadurl` media_type enum. */
enum UploadMediaType {
  IMAGE = 1,
  VIDEO = 2,
  FILE = 3,
  VOICE = 4,
}

/** AES-128-ECB + PKCS7. Output length = ceil((plaintext+1) / 16) * 16. */
function aesEcbPkcs7Encrypt(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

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

  // ── Upload (getuploadurl → CDN upload) ───────────────────────────────────

  /**
   * Request CDN upload params: POST /ilink/bot/getuploadurl
   * The returned `upload_param` is an opaque encrypted blob that must be
   * appended to the CDN `/upload?encrypted_query_param=...&filekey=...` URL.
   */
  private async getUploadUrl(params: {
    filekey: string;
    mediaType: UploadMediaType;
    toUserId: string;
    rawsize: number;
    rawfilemd5: string;
    filesize: number;
    aeskeyHex: string;
  }): Promise<string> {
    const res = await this.safeFetch(`${this.baseUrl}/ilink/bot/getuploadurl`, {
      method: "POST",
      headers: this.postHeaders(this.token),
      body: JSON.stringify({
        filekey: params.filekey,
        media_type: params.mediaType,
        to_user_id: params.toUserId,
        rawsize: params.rawsize,
        rawfilemd5: params.rawfilemd5,
        filesize: params.filesize,
        aeskey: params.aeskeyHex,
        no_need_thumb: true,
        base_info: { channel_version: MEDIA_CHANNEL_VERSION },
      }),
    });
    const body = await this.parsePostJson(res, "getuploadurl");
    const uploadParam = String(body.upload_param ?? "");
    if (!uploadParam) {
      throw new Error(
        `iLink getuploadurl: response missing upload_param — ${JSON.stringify(body).slice(0, 200)}`,
      );
    }
    return uploadParam;
  }

  /**
   * Upload AES-128-ECB(PKCS7) ciphertext to the CDN; returns the
   * `x-encrypted-param` header (used as the download query param).
   * Retries up to 3× with backoff on 5xx / network errors; 4xx fails fast.
   */
  private async uploadToCdn(
    ciphertext: Buffer,
    uploadParam: string,
    filekey: string,
  ): Promise<string> {
    const url =
      `${DEFAULT_ILINK_CDN_URL}/upload?` +
      `encrypted_query_param=${encodeURIComponent(uploadParam)}` +
      `&filekey=${encodeURIComponent(filekey)}`;

    let lastErr: unknown;
    for (let attempt = 1; attempt <= CDN_UPLOAD_MAX_RETRIES; attempt++) {
      try {
        const res = await this.safeFetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: ciphertext,
        });
        if (res.status >= 400 && res.status < 500) {
          const text = await res.text().catch(() => "");
          throw new Error(
            `CDN upload HTTP ${res.status} — ${text.slice(0, 200)}`,
          );
        }
        if (res.status !== 200) {
          throw new Error(`CDN upload HTTP ${res.status}`);
        }
        const downloadParam = res.headers.get("x-encrypted-param");
        if (!downloadParam) {
          throw new Error("CDN upload: response missing x-encrypted-param header");
        }
        return downloadParam;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("HTTP 4")) throw err;
        if (attempt < CDN_UPLOAD_MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, 1_000 * attempt));
        }
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new Error("CDN upload failed after retries");
  }

  /**
   * Send a file message to a WeChat user. Three stages:
   *
   *   1. Hash + random 16-byte AES key; AES-128-ECB(PKCS7) encrypt file bytes.
   *   2. POST /ilink/bot/getuploadurl → upload_param.
   *   3. POST upload_param + ciphertext to novac2c CDN → download_param.
   *   4. POST /ilink/bot/sendmessage with
   *      `file_item.media.{encrypt_query_param, aes_key, encrypt_type:1}`.
   *
   * IMPORTANT: for file/voice/video the `aes_key` must be
   * `base64(<16-byte hex string>)` — NOT `base64(<raw 16 bytes>)` (that form is
   * image-only). Using the wrong encoding causes the WeChat client to silently
   * drop the attachment while the API responds 200.
   */
  async sendFile(opts: ILinkSendFileOptions): Promise<void> {
    const fileBuffer = await fs.promises.readFile(opts.filePath);
    const rawsize = fileBuffer.length;
    if (rawsize === 0) {
      throw new Error(`sendFile: empty file — ${opts.filePath}`);
    }

    const rawfilemd5 = crypto.createHash("md5").update(fileBuffer).digest("hex");
    const filekey = crypto.randomBytes(16).toString("hex");
    const aesKey = crypto.randomBytes(16);
    const aesKeyHex = aesKey.toString("hex");
    const ciphertext = aesEcbPkcs7Encrypt(fileBuffer, aesKey);
    const filesize = ciphertext.length;

    const uploadParam = await this.getUploadUrl({
      filekey,
      mediaType: UploadMediaType.FILE,
      toUserId: opts.to,
      rawsize,
      rawfilemd5,
      filesize,
      aeskeyHex: aesKeyHex,
    });

    const downloadParam = await this.uploadToCdn(ciphertext, uploadParam, filekey);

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
            {
              type: 4,
              file_item: {
                media: {
                  encrypt_query_param: downloadParam,
                  aes_key: Buffer.from(aesKeyHex, "utf8").toString("base64"),
                  encrypt_type: 1,
                },
                file_name: opts.fileName,
                md5: rawfilemd5,
                len: String(rawsize),
              },
            },
          ],
        },
        base_info: { channel_version: MEDIA_CHANNEL_VERSION },
      }),
    });
    await this.parsePostJson(res, "sendmessage(file)");
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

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
