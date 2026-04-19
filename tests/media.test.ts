import { describe, it, expect } from "vitest";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  decodeWeChatAesKey,
  decryptAes128EcbPkcs7,
} from "../src/media.js";

function encryptAes128EcbPkcs7(plain: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}

describe("decodeWeChatAesKey", () => {
  it("decodes a 32-char hex string", () => {
    const hex = "0123456789abcdef0123456789abcdef";
    const k = decodeWeChatAesKey(hex);
    expect(k?.length).toBe(16);
    expect(k?.toString("hex")).toBe(hex);
  });

  it("decodes a base64 string of 16 raw bytes", () => {
    const raw = randomBytes(16);
    const b64 = raw.toString("base64");
    const k = decodeWeChatAesKey(b64);
    expect(k?.equals(raw)).toBe(true);
  });

  it("decodes double-encoded base64(hex-string)", () => {
    const hex = "0123456789abcdef0123456789abcdef";
    const doubled = Buffer.from(hex, "utf8").toString("base64");
    const k = decodeWeChatAesKey(doubled);
    expect(k?.toString("hex")).toBe(hex);
  });

  it("returns null for empty input", () => {
    expect(decodeWeChatAesKey("")).toBeNull();
    expect(decodeWeChatAesKey("   ")).toBeNull();
  });

  it("returns null for garbage input", () => {
    expect(decodeWeChatAesKey("!!!not-a-key!!!")).toBeNull();
  });
});

describe("decryptAes128EcbPkcs7 round-trip", () => {
  it("decrypts ciphertext back to plaintext", () => {
    const key = randomBytes(16);
    const plain = Buffer.from("hello iLink bot — 你好", "utf-8");
    const cipher = encryptAes128EcbPkcs7(plain, key);
    const decrypted = decryptAes128EcbPkcs7(cipher, key);
    expect(decrypted.toString("utf-8")).toBe(plain.toString("utf-8"));
  });

  it("throws when key length is not 16 bytes", () => {
    expect(() =>
      decryptAes128EcbPkcs7(Buffer.alloc(16), Buffer.alloc(15)),
    ).toThrow(/AES-128 key must be 16 bytes/);
  });
});
