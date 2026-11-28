import type {
  UserSession,
  ChatPeer,
  ChatMessage,
  IMSessionState,
  TabGroupState,
  ShortcutAction,
  ShortcutBindings,
} from "@fastnote/shared";
import { DEFAULT_SHORTCUTS } from "@fastnote/shared";
import { translate, type Locale } from "@fastnote/i18n";

export interface RegisterResponse {
  user_id: string;
  device_id: string;
  token: string;
}

export interface SyncNoteItem {
  note_id: string;
  ciphertext: string;
  version: number;
  content_hash: string;
  deleted: boolean;
  updated_at: string;
}

export interface SyncAttachmentItem {
  attachment_id: string;
  note_id: string;
  meta_ciphertext: string;
  data_ciphertext: string;
  version: number;
  deleted: boolean;
  updated_at: string;
}

export interface SyncChatMessageItem {
  message_id: string;
  peer_id: string;
  direction: 'in' | 'out';
  sent_at: string;
  ciphertext: string;
}

/**
 * A conversation that was permanently deleted on some device of the account: local messages
 * with that peer sent up to `cleared_before` are to be dropped on every other device.
 */
export interface SyncChatDeletedPeer {
  peer_id: string;
  cleared_before: string;
}

/** Result of a server-side chat history deletion: removed row counts + the server's cut-off. */
export interface ChatClearResult {
  messages: number;
  attachments: number;
  /** Server timestamp of the deletion; '' if the server didn't report one. */
  clearedBefore: string;
}

function parseChatClearResult(raw: unknown): ChatClearResult {
  const data = (raw ?? {}) as { messages?: number; attachments?: number; cleared_before?: string };
  return {
    messages: data.messages ?? 0,
    attachments: data.attachments ?? 0,
    clearedBefore: data.cleared_before ?? "",
  };
}

/** Full chat attachment blob (meta + data ciphertext), fetched on demand per attachment. */
export interface SyncChatAttachmentItem {
  attachment_id: string;
  message_id: string;
  peer_id: string;
  meta_ciphertext: string;
  data_ciphertext: string;
  deleted: boolean;
  updated_at: string;
}

/** List form without the data ciphertext — used for deletion propagation, not bulk download. */
export interface SyncChatAttachmentMetaItem {
  attachment_id: string;
  message_id: string;
  peer_id: string;
  deleted: boolean;
  updated_at: string;
}

export interface SyncAiSessionItem {
  session_id: string;
  ciphertext: string;
  deleted: boolean;
  updated_at: string;
}

/**
 * Thrown when an authenticated endpoint answers 401 — the stored JWT is expired (7-day server
 * TTL) or was invalidated by a JWT_SECRET change. Callers treat this as "session expired": drop
 * the stored session and prompt the user to log in again, instead of surfacing the endpoint's
 * generic error message.
 */
export class ApiAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiAuthError";
  }
}

export class ApiClient {
  constructor(private baseUrl: string, private locale: Locale = "zh") {}

  private t(key: string, vars?: Record<string, string | number>): string {
    return translate(this.locale, key, vars);
  }

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/$/, "")}${path}`;
  }

  /** Guard for authenticated endpoints: turn a 401 into a typed session-expired error. */
  private assertAuthed(res: Response): void {
    if (res.status === 401) {
      console.warn(`[FastNote] api: ${res.url} answered 401 (token expired or invalidated)`);
      throw new ApiAuthError(this.t("apiClient.sessionExpired"));
    }
  }

  /**
   * Builds the localized user-facing error for a failed response, after logging the real
   * reason (endpoint, HTTP status, response body) to the console — which the in-app log
   * viewer captures. The generic UI messages ("同步上传失败") otherwise hide the server's
   * actual complaint.
   */
  private async httpError(res: Response, op: string, messageKey: string): Promise<Error> {
    let body = "";
    try {
      body = (await res.text()).slice(0, 500);
    } catch {
      // Body already consumed or unreadable; the status line alone still helps.
    }
    console.error(`[FastNote] api: ${op} failed HTTP ${res.status}${body ? ` — ${body}` : ""}`);
    // 413 gets a dedicated message: the fix is a server upgrade (raised bodyLimit) or
    // splitting the offending note, which the generic "sync failed" text doesn't convey.
    if (res.status === 413) return new Error(this.t("apiClient.payloadTooLarge"));
    return new Error(this.t(messageKey));
  }

  async register(
    username: string,
    passwordProof: string,
    keys?: { identity_pubkey: string; exchange_pubkey: string },
    vaultSalt?: string,
  ): Promise<UserSession> {
    const res = await fetch(this.url("/api/v1/register"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username,
        password_proof: passwordProof,
        identity_pubkey: keys?.identity_pubkey,
        exchange_pubkey: keys?.exchange_pubkey,
        vault_salt: vaultSalt,
      }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(
        err.error === "username taken" ? this.t("apiClient.usernameTaken") : this.t("apiClient.registerFailed"),
      );
    }
    const data = (await res.json()) as RegisterResponse;
    return {
      userId: data.user_id,
      deviceId: data.device_id,
      token: data.token,
      username,
    };
  }

  async login(username: string, passwordProof: string): Promise<UserSession> {
    const res = await fetch(this.url("/api/v1/login"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password_proof: passwordProof }),
    });
    if (!res.ok) throw new Error(this.t("apiClient.loginFailed"));
    const data = (await res.json()) as RegisterResponse;
    return {
      userId: data.user_id,
      deviceId: data.device_id,
      token: data.token,
      username,
    };
  }

  async getVaultSalt(username: string): Promise<string | null> {
    const info = await this.getVaultSaltInfo(username);
    return info.status === "ok" ? info.vault_salt : null;
  }

  async getVaultSaltInfo(
    username: string,
  ): Promise<
    | { status: "ok"; vault_salt: string }
    | { status: "user_not_found" }
    | { status: "vault_salt_missing" }
  > {
    const res = await fetch(
      this.url(`/api/v1/vault-salt?username=${encodeURIComponent(username)}`),
    );
    if (res.status === 404) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (body.error === "vault_salt_missing")
        return { status: "vault_salt_missing" };
      return { status: "user_not_found" };
    }
    if (!res.ok) throw new Error(this.t("apiClient.vaultLookupFailed"));
    const data = (await res.json()) as { vault_salt?: string };
    if (!data.vault_salt) return { status: "vault_salt_missing" };
    return { status: "ok", vault_salt: data.vault_salt };
  }

  async uploadVaultSalt(token: string, vaultSalt: string): Promise<void> {
    const res = await fetch(this.url("/api/v1/vault-salt"), {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ vault_salt: vaultSalt }),
    });
    this.assertAuthed(res);
    if (!res.ok) throw await this.httpError(res, "PUT /vault-salt", "apiClient.vaultSaltUploadFailed");
  }

  async updateKeys(
    token: string,
    identityPub: string,
    exchangePub: string,
  ): Promise<void> {
    const res = await fetch(this.url("/api/v1/keys"), {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        identity_pubkey: identityPub,
        exchange_pubkey: exchangePub,
      }),
    });
    this.assertAuthed(res);
    if (!res.ok) throw await this.httpError(res, "PUT /keys", "apiClient.keysUploadFailed");
  }

  async lookupUser(token: string, username: string): Promise<ChatPeer> {
    const res = await fetch(
      this.url(`/api/v1/users/lookup?username=${encodeURIComponent(username)}`),
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    this.assertAuthed(res);
    if (!res.ok) throw new Error(this.t("apiClient.userNotFound"));
    const data = (await res.json()) as {
      user_id: string;
      username: string;
      exchange_pubkey: string;
    };
    return {
      userId: data.user_id,
      username: data.username,
      exchangePubkey: data.exchange_pubkey,
    };
  }

  async lookupUserById(token: string, userId: string): Promise<ChatPeer> {
    const res = await fetch(
      this.url(`/api/v1/users/${encodeURIComponent(userId)}`),
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    this.assertAuthed(res);
    if (!res.ok) throw new Error(this.t("apiClient.userNotFound"));
    const data = (await res.json()) as {
      user_id: string;
      username: string;
      exchange_pubkey: string;
    };
    return {
      userId: data.user_id,
      username: data.username,
      exchangePubkey: data.exchange_pubkey,
    };
  }

  /**
   * Compare-and-set push: `base_version` is the server version the local edit started from. The
   * server rejects (409) when its current version differs, which catches concurrent edits that
   * both bumped the same base (a plain `version < server` check lets the second one overwrite the
   * first). The 409 body carries the current server blob so the caller can merge without a pull.
   */
  async pushNote(
    token: string,
    noteId: string,
    body: {
      ciphertext: string;
      version: number;
      content_hash: string;
      deleted?: boolean;
      base_version?: number;
    },
  ): Promise<{ conflict?: boolean; serverVersion?: number; serverItem?: SyncNoteItem }> {
    const res = await fetch(this.url(`/api/v1/sync/notes/${noteId}`), {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    this.assertAuthed(res);
    if (res.status === 409) {
      const data = (await res.json()) as { server_version: number; current?: SyncNoteItem };
      return { conflict: true, serverVersion: data.server_version, serverItem: data.current };
    }
    if (!res.ok) throw await this.httpError(res, `PUT /sync/notes/${noteId}`, "apiClient.syncPushFailed");
    const ok = (await res.json().catch(() => ({}))) as { server_version?: number };
    return typeof ok.server_version === "number" ? { serverVersion: ok.server_version } : {};
  }

  async pullNotes(token: string): Promise<SyncNoteItem[]> {
    const res = await fetch(this.url("/api/v1/sync/notes"), {
      headers: { Authorization: `Bearer ${token}` },
    });
    this.assertAuthed(res);
    if (!res.ok) throw await this.httpError(res, "GET /sync/notes", "apiClient.syncPullFailed");
    const data = (await res.json()) as { items: SyncNoteItem[] };
    return data.items;
  }

  async pushAttachment(
    token: string,
    attachmentId: string,
    body: {
      note_id: string;
      meta_ciphertext: string;
      data_ciphertext: string;
      version: number;
      deleted: boolean;
    },
  ): Promise<{ conflict?: boolean; serverVersion?: number }> {
    const res = await fetch(
      this.url(`/api/v1/sync/attachments/${attachmentId}`),
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      },
    );
    this.assertAuthed(res);
    if (res.status === 409) {
      const data = (await res.json()) as { server_version: number };
      return { conflict: true, serverVersion: data.server_version };
    }
    if (!res.ok)
      throw await this.httpError(res, `PUT /sync/attachments/${attachmentId}`, "apiClient.attachmentPushFailed");
    return {};
  }

  async pullAttachments(token: string): Promise<SyncAttachmentItem[]> {
    const res = await fetch(this.url("/api/v1/sync/attachments"), {
      headers: { Authorization: `Bearer ${token}` },
    });
    this.assertAuthed(res);
    if (!res.ok) throw await this.httpError(res, "GET /sync/attachments", "apiClient.attachmentPullFailed");
    const data = (await res.json()) as { items: SyncAttachmentItem[] };
    return data.items;
  }

  async pushChatMessage(
    token: string,
    messageId: string,
    body: { peer_id: string; direction: "in" | "out"; sent_at: string; ciphertext: string },
  ): Promise<void> {
    const res = await fetch(this.url(`/api/v1/sync/chat/${messageId}`), {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    this.assertAuthed(res);
    if (!res.ok) throw await this.httpError(res, `PUT /sync/chat/${messageId}`, "apiClient.syncPushFailed");
  }

  /**
   * Full chat history pull. `deletedPeers` lists conversations permanently deleted on another
   * device (empty against servers that predate chat deletion).
   */
  async pullChatMessages(
    token: string,
  ): Promise<{ items: SyncChatMessageItem[]; deletedPeers: SyncChatDeletedPeer[] }> {
    const res = await fetch(this.url("/api/v1/sync/chat"), {
      headers: { Authorization: `Bearer ${token}` },
    });
    this.assertAuthed(res);
    if (!res.ok) throw await this.httpError(res, "GET /sync/chat", "apiClient.syncPullFailed");
    const data = (await res.json()) as { items: SyncChatMessageItem[]; deleted_peers?: SyncChatDeletedPeer[] };
    return { items: data.items, deletedPeers: data.deleted_peers ?? [] };
  }

  /**
   * Clears the account's whole server-side chat history (message and attachment blobs). Server
   * copies only: local history on this and other devices is untouched.
   */
  async clearChatHistory(token: string): Promise<ChatClearResult> {
    const res = await fetch(this.url("/api/v1/sync/chat"), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    this.assertAuthed(res);
    if (!res.ok) throw await this.httpError(res, "DELETE /sync/chat", "apiClient.chatDeleteFailed");
    return parseChatClearResult(await res.json());
  }

  /**
   * Permanently deletes one conversation from the account: its server blobs are removed and
   * the account's other devices drop their local copies on their next chat sync.
   */
  async deleteChatConversation(token: string, peerId: string): Promise<ChatClearResult> {
    const res = await fetch(this.url(`/api/v1/sync/chat/peers/${encodeURIComponent(peerId)}`), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    this.assertAuthed(res);
    if (!res.ok)
      throw await this.httpError(res, `DELETE /sync/chat/peers/${peerId}`, "apiClient.chatDeleteFailed");
    return parseChatClearResult(await res.json());
  }

  async pushChatAttachment(
    token: string,
    attachmentId: string,
    body: {
      message_id: string;
      peer_id: string;
      meta_ciphertext: string;
      data_ciphertext: string;
      deleted: boolean;
      updated_at: string;
    },
  ): Promise<void> {
    const res = await fetch(this.url(`/api/v1/sync/chat-attachments/${attachmentId}`), {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    this.assertAuthed(res);
    if (!res.ok)
      throw await this.httpError(res, `PUT /sync/chat-attachments/${attachmentId}`, "apiClient.attachmentPushFailed");
  }

  /** Metadata-only list (no blob payloads) — used to propagate deletions across devices. */
  async pullChatAttachmentsMeta(token: string): Promise<SyncChatAttachmentMetaItem[]> {
    const res = await fetch(this.url("/api/v1/sync/chat-attachments"), {
      headers: { Authorization: `Bearer ${token}` },
    });
    this.assertAuthed(res);
    if (!res.ok) throw await this.httpError(res, "GET /sync/chat-attachments", "apiClient.attachmentPullFailed");
    const data = (await res.json()) as { items: SyncChatAttachmentMetaItem[] };
    return data.items;
  }

  /** Fetches one chat attachment blob on demand. Null when the server doesn't have it. */
  async getChatAttachment(token: string, attachmentId: string): Promise<SyncChatAttachmentItem | null> {
    const res = await fetch(this.url(`/api/v1/sync/chat-attachments/${attachmentId}`), {
      headers: { Authorization: `Bearer ${token}` },
    });
    this.assertAuthed(res);
    if (res.status === 404) return null;
    if (!res.ok)
      throw await this.httpError(res, `GET /sync/chat-attachments/${attachmentId}`, "apiClient.attachmentPullFailed");
    return (await res.json()) as SyncChatAttachmentItem;
  }

  async pushAiSession(
    token: string,
    sessionId: string,
    body: { ciphertext: string; updated_at: string; deleted?: boolean },
  ): Promise<void> {
    const res = await fetch(this.url(`/api/v1/sync/ai/${sessionId}`), {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    this.assertAuthed(res);
    if (!res.ok) throw await this.httpError(res, `PUT /sync/ai/${sessionId}`, "apiClient.syncPushFailed");
  }

  async pullAiSessions(token: string): Promise<SyncAiSessionItem[]> {
    const res = await fetch(this.url("/api/v1/sync/ai"), {
      headers: { Authorization: `Bearer ${token}` },
    });
    this.assertAuthed(res);
    if (!res.ok) throw await this.httpError(res, "GET /sync/ai", "apiClient.syncPullFailed");
    const data = (await res.json()) as { items: SyncAiSessionItem[] };
    return data.items;
  }

  async health(): Promise<boolean> {
    try {
      const res = await fetch(this.url("/health"));
      return res.ok;
    } catch {
      return false;
    }
  }
}

const SERVER_URL_KEY = "fastnote_server_url";
const SESSION_KEY = "fastnote_session";
const CHAT_MSG_KEY = "fastnote_chat_messages";
const CHAT_SESSIONS_KEY = "fastnote_chat_sessions";
const CHAT_SESSIONS_VERSION_KEY = "fastnote_chat_sessions_version";
const CHAT_SESSIONS_VERSION = 3;
const STORAGE_NAMESPACE_KEY = "fastnote_storage_namespace";
const STORAGE_PATH_LABEL_KEY = "fastnote_storage_path_label";
const VAULT_REGISTRY_KEY = "fastnote_vault_registry";

export interface VaultRegistryEntry {
  id: string;
  namespace: string;
  label: string;
  createdAt: string;
}

function sessionStorageKey(namespace?: string): string {
  const ns = sanitizeStorageNamespace(namespace ?? loadStorageNamespace());
  return ns === "default" ? SESSION_KEY : `${SESSION_KEY}_${ns}`;
}

export function loadVaultRegistry(): VaultRegistryEntry[] {
  const raw = localStorage.getItem(VAULT_REGISTRY_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as VaultRegistryEntry[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveVaultRegistry(entries: VaultRegistryEntry[]): void {
  localStorage.setItem(VAULT_REGISTRY_KEY, JSON.stringify(entries));
}

export function createVaultRegistryEntry(
  label: string,
  locale: Locale = "zh",
): VaultRegistryEntry {
  const id = crypto.randomUUID();
  return {
    id,
    namespace: `vault-${id.slice(0, 8)}`,
    label: label.trim() || translate(locale, "apiClient.defaultVaultLabel"),
    createdAt: new Date().toISOString(),
  };
}

/** Ensure at least one registry entry exists (migrates legacy single-vault installs). */
export function ensureLegacyVaultInRegistry(locale: Locale = "zh"): VaultRegistryEntry[] {
  const existing = loadVaultRegistry();
  if (existing.length > 0) return existing;
  const ns = loadStorageNamespace();
  const entry: VaultRegistryEntry = {
    id: crypto.randomUUID(),
    namespace: ns,
    label: ns === "default" ? translate(locale, "apiClient.defaultLegacyVaultLabel") : ns,
    createdAt: new Date().toISOString(),
  };
  saveVaultRegistry([entry]);
  return [entry];
}

function sanitizeStorageNamespace(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "default";
  return trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
}

export function loadStorageNamespace(): string {
  return sanitizeStorageNamespace(
    localStorage.getItem(STORAGE_NAMESPACE_KEY) ?? "default",
  );
}

export function saveStorageNamespace(namespace: string): void {
  localStorage.setItem(
    STORAGE_NAMESPACE_KEY,
    sanitizeStorageNamespace(namespace),
  );
}

export function loadStoragePathLabel(): string {
  return localStorage.getItem(STORAGE_PATH_LABEL_KEY) ?? "";
}

export function saveStoragePathLabel(label: string): void {
  localStorage.setItem(STORAGE_PATH_LABEL_KEY, label);
}

/** Map a filesystem path to a stable IndexedDB namespace (desktop multi-vault). */
export function namespaceFromPath(dir: string): string {
  const trimmed = dir.trim();
  if (!trimmed) return "default";
  return sanitizeStorageNamespace(trimmed.replace(/^~(?=\/)/, "home"));
}

export function storageDbName(namespace?: string): string {
  const ns = sanitizeStorageNamespace(namespace ?? loadStorageNamespace());
  return ns === "default" ? "fastnote-vault" : `fastnote-vault-${ns}`;
}

const DEVICE_LABEL_KEY = "fastnote_device_label";

/**
 * Human-readable label for this device (platform + short random tag), generated once and kept
 * in localStorage. Used to name sync conflict copies so the user can tell which device's edits
 * they hold.
 */
export function loadDeviceLabel(): string {
  const existing = localStorage.getItem(DEVICE_LABEL_KEY);
  if (existing) return existing;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  let platform = "Web";
  if (/Android/i.test(ua)) platform = "Android";
  else if (/iPhone|iPad/i.test(ua)) platform = "iOS";
  else if (/Electron/i.test(ua)) {
    if (/Macintosh|Mac OS/i.test(ua)) platform = "Mac";
    else if (/Windows/i.test(ua)) platform = "Windows";
    else platform = "Linux";
  }
  const tag = Math.random().toString(36).slice(2, 6).toUpperCase();
  const label = `${platform}-${tag}`;
  localStorage.setItem(DEVICE_LABEL_KEY, label);
  return label;
}

export function saveDeviceLabel(label: string): void {
  localStorage.setItem(DEVICE_LABEL_KEY, label.trim());
}

export function loadServerUrl(): string {
  return localStorage.getItem(SERVER_URL_KEY) ?? "http://localhost:8787";
}

export function saveServerUrl(url: string): void {
  localStorage.setItem(SERVER_URL_KEY, url);
}

export function loadSession(namespace?: string): UserSession | null {
  const raw = localStorage.getItem(sessionStorageKey(namespace));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as UserSession;
  } catch {
    return null;
  }
}

export function saveSession(
  session: UserSession | null,
  namespace?: string,
): void {
  const key = sessionStorageKey(namespace);
  if (session) localStorage.setItem(key, JSON.stringify(session));
  else localStorage.removeItem(key);
}

export function loadChatMessages(): ChatMessage[] {
  const raw = localStorage.getItem(CHAT_MSG_KEY);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as ChatMessage[];
  } catch {
    return [];
  }
}

export function saveChatMessages(messages: ChatMessage[]): void {
  localStorage.setItem(CHAT_MSG_KEY, JSON.stringify(messages));
}

export function loadChatSessions(namespace?: string): IMSessionState[] {
  const versionKey = chatSessionsVersionKey(namespace);
  const storedVersion = Number(localStorage.getItem(versionKey) ?? "0");
  if (storedVersion !== CHAT_SESSIONS_VERSION) {
    localStorage.removeItem(chatSessionsKey(namespace));
    localStorage.setItem(versionKey, String(CHAT_SESSIONS_VERSION));
    return [];
  }
  const raw = localStorage.getItem(chatSessionsKey(namespace));
  if (!raw) return [];
  try {
    return JSON.parse(raw) as IMSessionState[];
  } catch {
    return [];
  }
}

export function saveChatSessions(
  sessions: IMSessionState[],
  namespace?: string,
): void {
  localStorage.setItem(chatSessionsKey(namespace), JSON.stringify(sessions));
  localStorage.setItem(
    chatSessionsVersionKey(namespace),
    String(CHAT_SESSIONS_VERSION),
  );
}

export type ChatSoundId = "chime" | "bell" | "pop" | "soft";

export const CHAT_SOUND_IDS: ChatSoundId[] = ["chime", "bell", "pop", "soft"];

export interface ChatNotificationSettings {
  bubble: boolean;
  sound: boolean;
  soundId: ChatSoundId;
  volume: number;
}

const CHAT_NOTIFY_KEY = "fastnote_chat_notify";
const DEFAULT_CHAT_NOTIFY: ChatNotificationSettings = {
  bubble: true,
  sound: true,
  soundId: "chime",
  volume: 0.6,
};

function isChatSoundId(value: unknown): value is ChatSoundId {
  return typeof value === "string" && (CHAT_SOUND_IDS as string[]).includes(value);
}

export function loadChatNotificationSettings(): ChatNotificationSettings {
  try {
    const raw = localStorage.getItem(CHAT_NOTIFY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ChatNotificationSettings>;
      return {
        bubble: parsed.bubble !== false,
        sound: parsed.sound !== false,
        soundId: isChatSoundId(parsed.soundId) ? parsed.soundId : DEFAULT_CHAT_NOTIFY.soundId,
        volume:
          typeof parsed.volume === "number" && parsed.volume >= 0 && parsed.volume <= 1
            ? parsed.volume
            : DEFAULT_CHAT_NOTIFY.volume,
      };
    }
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_CHAT_NOTIFY };
}

export function saveChatNotificationSettings(
  settings: ChatNotificationSettings,
): void {
  localStorage.setItem(CHAT_NOTIFY_KEY, JSON.stringify(settings));
}

export type UiThemeId = "warm" | "elegant" | "business" | "fresh" | "simple";

export const UI_THEMES: UiThemeId[] = ["warm", "elegant", "business", "fresh", "simple"];

const UI_THEME_KEY = "fastnote_ui_theme";

export function loadUiTheme(): UiThemeId {
  const raw = localStorage.getItem(UI_THEME_KEY);
  return (UI_THEMES as string[]).includes(raw ?? "") ? (raw as UiThemeId) : "warm";
}

export function saveUiTheme(theme: UiThemeId): void {
  localStorage.setItem(UI_THEME_KEY, theme);
}

// --- network proxy ------------------------------------------------------------------
// Desktop (Electron) can route all server traffic — HTTP(S) and WebSocket (wss) alike —
// through an HTTP or SOCKS5 proxy via session.setProxy. Browsers do not let a page pick
// its own proxy, so on web this setting is informational only (use the system/browser proxy).

export type ProxyMode = "none" | "http" | "socks5";

export interface ProxySettings {
  mode: ProxyMode;
  host: string;
  port: string;
}

export const DEFAULT_PROXY_SETTINGS: ProxySettings = { mode: "none", host: "", port: "" };

const PROXY_SETTINGS_KEY = "fastnote_proxy";

export function loadProxySettings(): ProxySettings {
  try {
    const raw = JSON.parse(localStorage.getItem(PROXY_SETTINGS_KEY) ?? "");
    if (raw && (raw.mode === "http" || raw.mode === "socks5" || raw.mode === "none")) {
      return { mode: raw.mode, host: String(raw.host ?? ""), port: String(raw.port ?? "") };
    }
  } catch {
    /* fall through to default */
  }
  return { ...DEFAULT_PROXY_SETTINGS };
}

export function saveProxySettings(settings: ProxySettings): void {
  localStorage.setItem(PROXY_SETTINGS_KEY, JSON.stringify(settings));
}

/** Chromium proxyRules string for Electron's session.setProxy, or null for "no proxy". */
export function proxyRulesFromSettings(settings: ProxySettings): string | null {
  if (settings.mode === "none" || !settings.host.trim() || !settings.port.trim()) return null;
  return `${settings.mode}://${settings.host.trim()}:${settings.port.trim()}`;
}

export const NOTE_WIDTH_MIN = 480;
// Generous cap so wide tables / split-view on large monitors can use the full pane width.
export const NOTE_WIDTH_MAX = 2400;
export const NOTE_WIDTH_DEFAULT = 820;

const NOTE_WIDTH_KEY = "fastnote_note_width";

export function loadNoteWidth(): number {
  const raw = Number(localStorage.getItem(NOTE_WIDTH_KEY));
  if (!Number.isFinite(raw) || raw <= 0) return NOTE_WIDTH_DEFAULT;
  return Math.min(NOTE_WIDTH_MAX, Math.max(NOTE_WIDTH_MIN, raw));
}

export function saveNoteWidth(width: number): void {
  const clamped = Math.min(NOTE_WIDTH_MAX, Math.max(NOTE_WIDTH_MIN, Math.round(width)));
  localStorage.setItem(NOTE_WIDTH_KEY, String(clamped));
}

const SIDEBAR_COLLAPSED_KEY = "fastnote_sidebar_collapsed";

export function loadSidebarCollapsed(): boolean {
  return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
}

export function saveSidebarCollapsed(collapsed: boolean): void {
  localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
}

const SHOW_LINE_NUMBERS_KEY = "fastnote_show_line_numbers";

export function loadShowLineNumbers(): boolean {
  const raw = localStorage.getItem(SHOW_LINE_NUMBERS_KEY);
  return raw === null ? true : raw === "1";
}

export function saveShowLineNumbers(show: boolean): void {
  localStorage.setItem(SHOW_LINE_NUMBERS_KEY, show ? "1" : "0");
}

const SOURCE_WRAP_KEY = "fastnote_source_wrap";

// Default on: long lines wrap in source mode; off shows a horizontal scrollbar instead.
export function loadSourceWrap(): boolean {
  const raw = localStorage.getItem(SOURCE_WRAP_KEY);
  return raw === null ? true : raw === "1";
}

export function saveSourceWrap(wrap: boolean): void {
  localStorage.setItem(SOURCE_WRAP_KEY, wrap ? "1" : "0");
}

const ENABLE_MATH_KEY = "fastnote_enable_math";

// Default off: KaTeX parsing/rendering can make very long notes noticeably slow to open.
export function loadEnableMath(): boolean {
  return localStorage.getItem(ENABLE_MATH_KEY) === "1";
}

export function saveEnableMath(enable: boolean): void {
  localStorage.setItem(ENABLE_MATH_KEY, enable ? "1" : "0");
}

const AI_PANEL_OPEN_KEY = "fastnote_ai_panel_open";

export function loadAiPanelOpen(): boolean {
  return localStorage.getItem(AI_PANEL_OPEN_KEY) === "1";
}

export function saveAiPanelOpen(open: boolean): void {
  localStorage.setItem(AI_PANEL_OPEN_KEY, open ? "1" : "0");
}

// User-dragged height of the AI panel in the notes sidebar. null = automatic (CSS max-height cap).
const AI_PANEL_HEIGHT_KEY = "fastnote_ai_panel_height";
export const AI_PANEL_HEIGHT_MIN = 72;

export function loadAiPanelHeight(): number | null {
  const raw = localStorage.getItem(AI_PANEL_HEIGHT_KEY);
  const n = raw === null ? NaN : Number(raw);
  return Number.isFinite(n) && n >= AI_PANEL_HEIGHT_MIN ? n : null;
}

export function saveAiPanelHeight(height: number | null): void {
  if (height === null) localStorage.removeItem(AI_PANEL_HEIGHT_KEY);
  else localStorage.setItem(AI_PANEL_HEIGHT_KEY, String(Math.round(height)));
}

export const SIDEBAR_WIDTH_MIN = 180;
// Wide enough that long note/folder titles can be dragged fully into view instead of being
// truncated with an ellipsis.
export const SIDEBAR_WIDTH_MAX = 720;
export const SIDEBAR_WIDTH_DEFAULT = 280;

const SIDEBAR_WIDTH_KEY = "fastnote_sidebar_width";

export function loadSidebarWidth(): number {
  const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
  if (!Number.isFinite(raw) || raw <= 0) return SIDEBAR_WIDTH_DEFAULT;
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, raw));
}

export function saveSidebarWidth(width: number): void {
  const clamped = Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)));
  localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped));
}

export type TreeSortModeValue = "manual" | "name" | "modified";

const TREE_SORT_MODE_KEY = "fastnote_tree_sort_mode";

export function loadTreeSortMode(): TreeSortModeValue {
  const raw = localStorage.getItem(TREE_SORT_MODE_KEY);
  return raw === "name" || raw === "modified" ? raw : "manual";
}

export function saveTreeSortMode(mode: TreeSortModeValue): void {
  localStorage.setItem(TREE_SORT_MODE_KEY, mode);
}

function collapsedFolderIdsKey(namespace?: string): string {
  const ns = sanitizeStorageNamespace(namespace ?? loadStorageNamespace());
  return ns === "default"
    ? "fastnote_collapsed_folders"
    : `fastnote_collapsed_folders_${ns}`;
}

export function loadCollapsedFolderIds(namespace?: string): Set<string> {
  try {
    const raw = localStorage.getItem(collapsedFolderIdsKey(namespace));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as string[];
    return new Set(Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

export function saveCollapsedFolderIds(ids: Set<string>, namespace?: string): void {
  const key = collapsedFolderIdsKey(namespace);
  if (ids.size === 0) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(Array.from(ids)));
}

// Recently opened/edited notes, most recent first. Stored per vault; only ids — titles and
// liveness are resolved against the decrypted note list at render time (nothing sensitive here,
// note ids are random UUIDs that already appear in plaintext IndexedDB row keys).
function recentNoteIdsKey(namespace?: string): string {
  const ns = sanitizeStorageNamespace(namespace ?? loadStorageNamespace());
  return ns === "default" ? "fastnote_recent_notes" : `fastnote_recent_notes_${ns}`;
}

// Keep more ids than the UI shows so trashed/deleted entries still leave a full list.
export const RECENT_NOTES_STORED_MAX = 30;
export const RECENT_NOTES_SHOWN_MAX = 10;

// Recent-notes panel UI prefs (global like the AI panel's, not per-vault).
const RECENT_PANEL_OPEN_KEY = "fastnote_recent_panel_open";
const RECENT_NOTES_LIMIT_KEY = "fastnote_recent_notes_limit";
export const RECENT_NOTES_LIMIT_OPTIONS = [3, 5, 10] as const;

export function loadRecentPanelOpen(): boolean {
  return localStorage.getItem(RECENT_PANEL_OPEN_KEY) !== "0";
}

export function saveRecentPanelOpen(open: boolean): void {
  localStorage.setItem(RECENT_PANEL_OPEN_KEY, open ? "1" : "0");
}

export function loadRecentNotesLimit(): number {
  const n = Number(localStorage.getItem(RECENT_NOTES_LIMIT_KEY));
  return (RECENT_NOTES_LIMIT_OPTIONS as readonly number[]).includes(n) ? n : RECENT_NOTES_SHOWN_MAX;
}

export function saveRecentNotesLimit(limit: number): void {
  localStorage.setItem(RECENT_NOTES_LIMIT_KEY, String(limit));
}

export function loadRecentNoteIds(namespace?: string): string[] {
  try {
    const raw = localStorage.getItem(recentNoteIdsKey(namespace));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as string[];
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function saveRecentNoteIds(ids: string[], namespace?: string): void {
  const key = recentNoteIdsKey(namespace);
  if (ids.length === 0) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(ids.slice(0, RECENT_NOTES_STORED_MAX)));
}

export interface TabState {
  groups: TabGroupState[];
  activeGroupId: string;
}

export function defaultTabState(): TabState {
  return { groups: [{ id: "g1", tabs: [], activeTabId: null }], activeGroupId: "g1" };
}

function tabStateKey(namespace?: string): string {
  const ns = sanitizeStorageNamespace(namespace ?? loadStorageNamespace());
  return ns === "default" ? "fastnote_tab_state" : `fastnote_tab_state_${ns}`;
}

function isValidTabState(value: unknown): value is TabState {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<TabState>;
  if (!Array.isArray(v.groups) || typeof v.activeGroupId !== "string") return false;
  return v.groups.every(
    (g) =>
      g &&
      typeof g.id === "string" &&
      Array.isArray(g.tabs) &&
      g.tabs.every((t) => t && typeof t.id === "string" && typeof t.pinned === "boolean") &&
      (g.activeTabId === null || typeof g.activeTabId === "string"),
  );
}

export function loadTabState(namespace?: string): TabState {
  try {
    const raw = localStorage.getItem(tabStateKey(namespace));
    if (!raw) return defaultTabState();
    const parsed = JSON.parse(raw) as unknown;
    if (!isValidTabState(parsed) || parsed.groups.length === 0) return defaultTabState();
    return parsed;
  } catch {
    return defaultTabState();
  }
}

export function saveTabState(state: TabState, namespace?: string): void {
  localStorage.setItem(tabStateKey(namespace), JSON.stringify(state));
}

export const GROUP_SPLIT_RATIO_MIN = 0.15;
export const GROUP_SPLIT_RATIO_MAX = 0.85;
export const GROUP_SPLIT_RATIO_DEFAULT = 0.5;

const GROUP_SPLIT_RATIO_KEY = "fastnote_group_split_ratio";

export function loadGroupSplitRatio(): number {
  const raw = Number(localStorage.getItem(GROUP_SPLIT_RATIO_KEY));
  if (!Number.isFinite(raw) || raw <= 0) return GROUP_SPLIT_RATIO_DEFAULT;
  return Math.min(GROUP_SPLIT_RATIO_MAX, Math.max(GROUP_SPLIT_RATIO_MIN, raw));
}

export function saveGroupSplitRatio(ratio: number): void {
  const clamped = Math.min(GROUP_SPLIT_RATIO_MAX, Math.max(GROUP_SPLIT_RATIO_MIN, ratio));
  localStorage.setItem(GROUP_SPLIT_RATIO_KEY, String(clamped));
}

const SHORTCUTS_KEY = "fastnote_shortcuts";

export function loadShortcuts(): ShortcutBindings {
  const merged: ShortcutBindings = { ...DEFAULT_SHORTCUTS };
  try {
    const raw = localStorage.getItem(SHORTCUTS_KEY);
    if (!raw) return merged;
    const parsed = JSON.parse(raw) as Partial<Record<ShortcutAction, { key?: unknown; ctrl?: unknown; shift?: unknown; alt?: unknown }>>;
    (Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[]).forEach((action) => {
      const b = parsed[action];
      if (b && typeof b.key === "string" && b.key) {
        merged[action] = { key: b.key, ctrl: !!b.ctrl, shift: !!b.shift, alt: !!b.alt };
      }
    });
    return merged;
  } catch {
    return merged;
  }
}

export function saveShortcuts(bindings: ShortcutBindings): void {
  localStorage.setItem(SHORTCUTS_KEY, JSON.stringify(bindings));
}

function chatHiddenPeersKey(namespace?: string): string {
  const ns = sanitizeStorageNamespace(namespace ?? loadStorageNamespace());
  return ns === "default"
    ? "fastnote_chat_hidden_peers"
    : `fastnote_chat_hidden_peers_${ns}`;
}

/**
 * Peers whose conversation was permanently deleted and should no longer be listed. Their IM
 * session state is deliberately kept (dropping it would reset the replay counters, and the
 * peer would then reject our next messages as replays) — the session is only hidden from the
 * chat list until a new message arrives or the user starts the chat again.
 */
export function loadHiddenChatPeers(namespace?: string): string[] {
  try {
    const raw = localStorage.getItem(chatHiddenPeersKey(namespace));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function saveHiddenChatPeers(peerIds: string[], namespace?: string): void {
  const key = chatHiddenPeersKey(namespace);
  const unique = [...new Set(peerIds)];
  if (unique.length === 0) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(unique));
}

function chatUnreadKey(namespace?: string): string {
  const ns = sanitizeStorageNamespace(namespace ?? loadStorageNamespace());
  return ns === "default"
    ? "fastnote_chat_unread"
    : `fastnote_chat_unread_${ns}`;
}

export function loadChatUnread(namespace?: string): Record<string, number> {
  try {
    const raw = localStorage.getItem(chatUnreadKey(namespace));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number>;
    return Object.fromEntries(
      Object.entries(parsed).filter(([, n]) => typeof n === "number" && n > 0),
    );
  } catch {
    return {};
  }
}

export function saveChatUnread(
  counts: Record<string, number>,
  namespace?: string,
): void {
  const cleaned = Object.fromEntries(
    Object.entries(counts).filter(([, n]) => typeof n === "number" && n > 0),
  );
  const key = chatUnreadKey(namespace);
  if (Object.keys(cleaned).length === 0) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(cleaned));
}

function chatSessionsKey(namespace?: string): string {
  const ns = sanitizeStorageNamespace(namespace ?? loadStorageNamespace());
  return ns === "default" ? CHAT_SESSIONS_KEY : `${CHAT_SESSIONS_KEY}_${ns}`;
}

function chatSessionsVersionKey(namespace?: string): string {
  const ns = sanitizeStorageNamespace(namespace ?? loadStorageNamespace());
  return ns === "default"
    ? CHAT_SESSIONS_VERSION_KEY
    : `${CHAT_SESSIONS_VERSION_KEY}_${ns}`;
}

export function createApiClient(locale: Locale = "zh"): ApiClient {
  return new ApiClient(loadServerUrl(), locale);
}
