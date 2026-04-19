# Changelog

## 0.1.0 – 2026-04-19

Initial release. Extracted from an internal terminal agent project.

- `ILinkClient` — login / sync / sendText / uploadFile / sendFile
- `TokenStore` — `{token, baseUrl}` persistence with env-var fallback
- `runILinkLogin` — interactive QR-code login flow
- Media helpers: `decodeWeChatAesKey`, `decryptAes128EcbPkcs7`,
  `fetchMediaBytes`, `downloadAndDecryptMedia`
- Zero runtime dependencies; Node ≥ 20.16
- 56 unit tests covering protocol parsers, file upload/send, token
  persistence, login flow, AES decryption
