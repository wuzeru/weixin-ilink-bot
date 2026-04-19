export {
  ILinkClient,
  ILinkSessionExpiredError,
  DEFAULT_ILINK_BASE_URL,
  normalizeILinkBaseUrl,
  explainFetchError,
  mapWeixinMessage,
} from "./client.js";
export type {
  ILinkConfig,
  ILinkLoginResult,
  ILinkIncomingMessage,
  ILinkMediaItem,
  ILinkSyncResult,
  ILinkSendOptions,
  ILinkSendFileOptions,
} from "./client.js";

export { TokenStore } from "./token-store.js";
export type { PersistedCredentials, TokenStoreOptions } from "./token-store.js";

export { runILinkLogin } from "./login.js";
export type { LoginOptions, LoginResult } from "./login.js";

export {
  decodeWeChatAesKey,
  decryptAes128EcbPkcs7,
  fetchMediaBytes,
  downloadAndDecryptMedia,
  DEFAULT_MAX_DOWNLOAD_BYTES,
} from "./media.js";
export type { FetchMediaOptions } from "./media.js";
