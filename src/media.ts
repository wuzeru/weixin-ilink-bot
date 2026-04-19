/**
 * Download + decrypt WeChat iLink CDN media.
 *
 * Inbound images / files carry a `url` (CDN) and an `aesKey`. The ciphertext
 * retrieved from `url` is AES-128-ECB (PKCS#7) encrypted with the supplied key.
 * This module handles only the protocol-level decode/decrypt; consumers decide
 * where to persist the resulting bytes.
 */

import { createDecipheriv } from "node:crypto";
import type { ILinkMediaItem } from "./client.js";

export const DEFAULT_MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;

/**
 * Decode the AES key as transmitted by WeChat. The raw field has been observed
 * in three shapes in the wild:
 *   1. Plain hex-encoded 32 chars (→ 16 bytes)
 *   2. Base64 encoding of 16 raw bytes
 *   3. Base64 encoding of a hex-string (double-encoded)
 */
export function decodeWeChatAesKey(raw: string): Buffer | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^[0-9a-fA-F]{32}$/.test(s)) {
    return Buffer.from(s, "hex");
  }
  try {
    const b = Buffer.from(s, "base64");
    if (b.length === 16) return b;
    const asUtf8 = b.toString("utf8").trim();
    if (/^[0-9a-fA-F]{32}$/.test(asUtf8)) {
      return Buffer.from(asUtf8, "hex");
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function decryptAes128EcbPkcs7(cipher: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) {
    throw new Error(`AES-128 key must be 16 bytes, got ${key.length}`);
  }
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(cipher), decipher.final()]);
}

export interface FetchMediaOptions {
  /** HTTP timeout in ms. Default: 60_000. */
  timeoutMs?: number;
  /** Reject downloads exceeding this size. Default: 80 MiB. */
  maxBytes?: number;
}

export async function fetchMediaBytes(
  url: string,
  options: FetchMediaOptions = {},
): Promise<Buffer> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;

  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`CDN HTTP ${res.status} ${res.statusText}`);
  }
  const len = res.headers.get("content-length");
  if (len && Number(len) > maxBytes) {
    throw new Error(`CDN file too large (${len} bytes)`);
  }
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.length > maxBytes) {
    throw new Error(`CDN file too large (${buf.length} bytes)`);
  }
  return buf;
}

/**
 * Download and decrypt a single media item, returning the plaintext buffer.
 * Throws on network/decrypt errors; consumers can decide how to handle them.
 */
export async function downloadAndDecryptMedia(
  item: ILinkMediaItem,
  options: FetchMediaOptions = {},
): Promise<Buffer> {
  const key = decodeWeChatAesKey(item.aesKey);
  if (!key) {
    throw new Error("Unable to decode WeChat AES key");
  }
  const enc = await fetchMediaBytes(item.url, options);
  return decryptAes128EcbPkcs7(enc, key);
}
