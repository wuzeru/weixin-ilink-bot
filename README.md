# @wuzeru/weixin-ilink-bot

[![npm](https://img.shields.io/npm/v/@wuzeru/weixin-ilink-bot.svg)](https://www.npmjs.com/package/@wuzeru/weixin-ilink-bot)
[![license](https://img.shields.io/npm/l/@wuzeru/weixin-ilink-bot.svg)](./LICENSE)

Unofficial TypeScript client for WeChat's **iLink Bot API** (`https://ilinkai.weixin.qq.com`). Zero runtime dependencies, full type definitions, battle-tested against real production traffic.

Supports:

- QR-code login with credential persistence and server-issued `baseurl`
- Long-poll message sync (`getupdates`) with cursor handling
- Text messaging with context-token round-trips
- File upload + file message sending (`type=4`)
- Inbound image/file/voice message parsing (snake_case & camelCase tolerant)
- CDN media download + AES-128-ECB decryption helpers
- Typed session-expired errors for transparent re-login

> ⚠️ **Disclaimer.** This is an **unofficial** client. iLink Bot is an official WeChat/Tencent API, but this library is not endorsed by or affiliated with Tencent. Use at your own risk; protocol details may change without notice. See [docs/PROTOCOL.md](./docs/PROTOCOL.md) for observed endpoint shapes.

## Install

```bash
npm install @wuzeru/weixin-ilink-bot
```

Requires Node.js ≥ 20.16.

## Quick start

### 1. QR-code login

```ts
import { runILinkLogin, TokenStore, DEFAULT_ILINK_BASE_URL } from "@wuzeru/weixin-ilink-bot";

const store = new TokenStore(); // default: ~/.weixin-ilink-bot/token
const { token, baseUrl } = await runILinkLogin({
  baseUrl: DEFAULT_ILINK_BASE_URL,
  tokenStore: store,
});

console.log("Logged in; token stored at", store.getFilePath());
```

This prints a QR URL you scan in WeChat, polls until confirmed, writes
`{token, baseUrl}` to `~/.weixin-ilink-bot/token` with `0o600` permissions.

### 2. Receive messages (long poll)

```ts
import { ILinkClient, TokenStore, normalizeILinkBaseUrl } from "@wuzeru/weixin-ilink-bot";

const creds = new TokenStore().resolve();
if (!creds) throw new Error("No credentials; run login first");

const client = new ILinkClient({
  baseUrl: normalizeILinkBaseUrl(creds.baseUrl ?? ""),
  token: creds.token,
});

let cursor = "";
for (;;) {
  const { messages, nextKey } = await client.sync(cursor);
  cursor = nextKey;
  for (const m of messages) {
    console.log(`[${m.from}] ${m.content ?? "(media)"}`);
    if (m.content) {
      await client.sendText({
        to: m.from,
        content: `echo: ${m.content}`,
        contextToken: m.contextToken,
      });
    }
  }
}
```

### 3. Send a file

```ts
await client.sendFile({
  to: "wxid_target_user",
  contextToken: lastMessage.contextToken,
  filePath: "/tmp/report.docx",
  fileName: "报价单.docx",
});
```

### 4. Download + decrypt inbound media

```ts
import { downloadAndDecryptMedia } from "@wuzeru/weixin-ilink-bot";
import { writeFileSync } from "node:fs";

for (const item of message.mediaItems ?? []) {
  const plaintext = await downloadAndDecryptMedia(item);
  writeFileSync(`./inbox/${item.fileName}`, plaintext);
}
```

## API overview

### `class ILinkClient`

```ts
new ILinkClient({ baseUrl, token, onUnmappedMessage? })
```

| Method | Purpose |
|---|---|
| `loginStart()` | Fetch a QR-code URL. |
| `loginPoll()` | Poll scan status; resolves with `{ token, nickname }` on confirm. |
| `sync(cursor, timeoutMs?)` | Long-poll new messages. |
| `sendText({ to, content, contextToken })` | Send a text reply. |
| `uploadFile(path, fileName)` → `mediaId` | Upload a file, get a reusable `media_id`. |
| `sendFile({ to, contextToken, filePath, fileName })` | Upload + send a file message. |
| `setToken(t)` / `setBaseUrl(u)` / `getBaseUrl()` | Rotate credentials in place. |

### `class TokenStore`

Persists `{ token, baseUrl }` to disk with `0o700/0o600` permissions, with an
optional env-variable fallback.

```ts
new TokenStore({
  dir?:      string,        // default: ~/.weixin-ilink-bot
  fileName?: string,        // default: "token"
  envVar?:   string | null, // default: "ILINK_TOKEN"; pass null to disable
});

store.save(token, baseUrl?);
store.loadFromFile();   // disk only
store.resolve();        // disk → env → null
store.clear();
store.getFilePath();
```

### `runILinkLogin(options)`

Interactive terminal login flow. Accepts a `tokenStore` (pass `null` to skip
persistence) and a `write` function (default `process.stdout.write`).

### Media helpers

```ts
decodeWeChatAesKey(raw): Buffer | null
decryptAes128EcbPkcs7(cipher, key): Buffer
fetchMediaBytes(url, { timeoutMs, maxBytes }): Promise<Buffer>
downloadAndDecryptMedia(item, { timeoutMs, maxBytes }): Promise<Buffer>
```

### Errors

- `ILinkSessionExpiredError` — thrown when the server returns `errcode=-14`.
  Catch this, re-run `runILinkLogin`, then `client.setToken(newToken)` and
  `client.setBaseUrl(newBaseUrl)`.
- All other failures surface as plain `Error` with the HTTP status / `ret` /
  `errcode` in the message.

## Session re-login pattern

```ts
import { ILinkClient, ILinkSessionExpiredError, runILinkLogin, TokenStore } from "@wuzeru/weixin-ilink-bot";

async function syncWithAutoRelogin(client: ILinkClient, cursor: string) {
  try {
    return await client.sync(cursor);
  } catch (err) {
    if (!(err instanceof ILinkSessionExpiredError)) throw err;
    const store = new TokenStore();
    store.clear();
    const { token, baseUrl } = await runILinkLogin({
      baseUrl: client.getBaseUrl(),
      tokenStore: store,
    });
    client.setToken(token);
    if (baseUrl) client.setBaseUrl(baseUrl);
    return client.sync(cursor);
  }
}
```

## Environment variables

| Variable | Purpose |
|---|---|
| `ILINK_TOKEN` | Read by `TokenStore.resolve()` as a fallback when no file exists. Useful for CI / containers. |

No other env vars are required — everything else goes through explicit options.

## FAQ

**Q: Does this get my WeChat account banned?**
The iLink Bot API is an official Tencent interface for WeChat Bot accounts
(not personal WeChat numbers). Use it with accounts intended for automation.
This library talks to the same endpoints as the official flow; no protocol
reverse-engineering of the desktop/mobile client is involved.

**Q: Why does `sync` return no messages even though I see new chats?**
Most common cause: you logged in once but discarded the server-issued
`baseUrl` and kept using `ilinkai.weixin.qq.com`. Always persist and reuse
the `baseUrl` returned by `loginPoll()`. `TokenStore` does this for you.

**Q: How do I receive image/file messages?**
`sync()` returns `ILinkIncomingMessage` with `mediaItems`. Each item has
`url` + `aesKey`; pass to `downloadAndDecryptMedia()` to get plaintext bytes.

**Q: Can I use this in a browser?**
No. Node-only (uses `fs`, `crypto`, Node `fetch`).

## Protocol notes

See [docs/PROTOCOL.md](./docs/PROTOCOL.md) for the endpoint surface, message
shapes, and known quirks (e.g. `type`-missing items, double-encoded AES keys).

## Related projects

- [abczsl520/weixin-bot-sdk](https://github.com/abczsl520/weixin-bot-sdk) — another TS client.
- [photon-hq/wechat-ilink-client](https://github.com/photon-hq/wechat-ilink-client) — reverse-engineered stateless TS client.
- [openilink/openilink-sdk-python](https://github.com/openilink/openilink-sdk-python) — Python SDK.

## Contributing

Bugs, protocol updates, and new wire-format variants are very welcome — open an
issue or PR. Please include anonymised sample payloads when reporting parser
issues.

## License

[MIT](./LICENSE)
