# Changelog

## 0.1.1 – 2026-04-19

**Fix — file sending now actually delivers to the WeChat client.**

`0.1.0` shipped with a placeholder `sendFile` that POSTed to a
non-existent `/ilink/bot/upload` endpoint and passed a fabricated
`media_id` to `sendmessage`. Against a live iLink endpoint this fails
with HTTP 404; against stricter deployments it returns 200 but the
attachment never renders in WeChat.

Rewritten to the real protocol:

1. AES-128-ECB(PKCS7) encrypt locally with a random 16-byte key.
2. `POST /ilink/bot/getuploadurl` → opaque `upload_param`.
3. `POST <novac2c-cdn>/upload?encrypted_query_param=…&filekey=…` with
   the ciphertext; read `x-encrypted-param` from response headers.
4. `POST /ilink/bot/sendmessage` with
   `file_item.media.{encrypt_query_param, aes_key, encrypt_type:1}`.

Also fixed two easy-to-miss details (both silently corrupt sends while
the API still returns `ret: 0`):

- Media paths need `channel_version: "2.0.0"`, not `"1.0.0"`
  (text / long-poll still use `"1.0.0"`). Routed per-call.
- For **file / voice / video** the `aes_key` in `sendmessage` must be
  `base64(<16-byte hex string>)` (44 chars), not `base64(<raw 16
  bytes>)` (24 chars, which is the **image** form). See
  `docs/PROTOCOL.md` for the full table.

Breaking API change: `ILinkClient.uploadFile()` is removed. Use
`sendFile()` directly — CDN tokens are single-use and not worth
exposing separately.

## 0.1.0 – 2026-04-19

Initial release. Extracted from an internal terminal agent project.

- `ILinkClient` — login / sync / sendText / sendFile
- `TokenStore` — `{token, baseUrl}` persistence with env-var fallback
- `runILinkLogin` — interactive QR-code login flow
- Media helpers: `decodeWeChatAesKey`, `decryptAes128EcbPkcs7`,
  `fetchMediaBytes`, `downloadAndDecryptMedia`
- Zero runtime dependencies; Node ≥ 20.16
- 56 unit tests covering protocol parsers, file upload/send, token
  persistence, login flow, AES decryption
