import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface UserRecord {
  id: string;
  username: string;
  password_verifier: string;
  identity_pubkey: string | null;
  exchange_pubkey: string | null;
  vault_salt: string | null;
  created_at: string;
}

export interface NoteBlobRecord {
  note_id: string;
  ciphertext: string;
  version: number;
  content_hash: string | null;
  deleted: number;
  updated_at: string;
}

export interface AttachmentBlobRecord {
  attachment_id: string;
  note_id: string;
  meta_ciphertext: string;
  data_ciphertext: string;
  version: number;
  deleted: number;
  updated_at: string;
}

export interface MessageQueueRecord {
  id: string;
  from_user: string;
  to_user: string;
  payload: string;
  created_at: string;
}

/** A durable per-account copy of one chat message, for cross-device history
 * sync — distinct from `message_queue`, which is only a short-lived
 * undelivered-mailbox and gets drained/deleted once a message is picked up. */
export interface ChatBlobRecord {
  message_id: string;
  peer_id: string;
  direction: 'in' | 'out';
  ciphertext: string;
  sent_at: string;
  updated_at: string;
}

/** A durable per-account copy of one chat attachment blob (meta + data encrypted client-side).
 * Deletions keep a tombstone with the ciphertexts cleared so other devices can purge their
 * local copies on the next sync. */
export interface ChatAttachmentBlobRecord {
  attachment_id: string;
  message_id: string;
  peer_id: string;
  meta_ciphertext: string;
  data_ciphertext: string;
  deleted: number;
  updated_at: string;
}

/** Peer id used by the account-wide "clear server chat history" marker. */
export const CHAT_CLEAR_ALL = '*';

/**
 * "Chat history up to `cleared_before` was deleted" marker, per conversation (`peer_id`) or for
 * the whole account (`peer_id` = CHAT_CLEAR_ALL). Late pushes of older blobs from devices that
 * were offline are dropped against it, and per-conversation markers are handed to the account's
 * other devices so they delete their local copies too.
 */
export interface ChatClearRecord {
  peer_id: string;
  cleared_before: string;
}

/** A durable per-account copy of one AI Workbench session/folder as an opaque encrypted blob,
 * merged across devices with last-writer-wins on `updated_at` (tombstones for deletions). */
export interface AiBlobRecord {
  session_id: string;
  ciphertext: string;
  deleted: number;
  updated_at: string;
}

interface RelayData {
  users: UserRecord[];
  note_blobs: Array<NoteBlobRecord & { user_id: string }>;
  attachment_blobs: Array<AttachmentBlobRecord & { user_id: string }>;
  message_queue: MessageQueueRecord[];
  chat_blobs: Array<ChatBlobRecord & { user_id: string }>;
  chat_attachment_blobs: Array<ChatAttachmentBlobRecord & { user_id: string }>;
  chat_clears: Array<ChatClearRecord & { user_id: string }>;
  ai_blobs: Array<AiBlobRecord & { user_id: string }>;
}

function emptyData(): RelayData {
  return {
    users: [],
    note_blobs: [],
    attachment_blobs: [],
    message_queue: [],
    chat_blobs: [],
    chat_attachment_blobs: [],
    chat_clears: [],
    ai_blobs: [],
  };
}

export class JsonRelayStore {
  private readonly filePath: string;
  private data: RelayData;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'relay.json');
    this.data = this.load();
  }

  private load(): RelayData {
    if (!existsSync(this.filePath)) return emptyData();
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<RelayData>;
      return {
        users: parsed.users ?? [],
        note_blobs: parsed.note_blobs ?? [],
        attachment_blobs: parsed.attachment_blobs ?? [],
        message_queue: parsed.message_queue ?? [],
        chat_blobs: parsed.chat_blobs ?? [],
        chat_attachment_blobs: parsed.chat_attachment_blobs ?? [],
        chat_clears: parsed.chat_clears ?? [],
        ai_blobs: parsed.ai_blobs ?? [],
      };
    } catch {
      return emptyData();
    }
  }

  private writeNow(): void {
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.filePath);
  }

  scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.writeNow();
    }, 200);
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.writeNow();
  }

  isEmpty(): boolean {
    return (
      this.data.users.length === 0 &&
      this.data.note_blobs.length === 0 &&
      this.data.attachment_blobs.length === 0 &&
      this.data.message_queue.length === 0 &&
      this.data.chat_blobs.length === 0 &&
      this.data.chat_attachment_blobs.length === 0 &&
      this.data.ai_blobs.length === 0
    );
  }

  importAll(
    data: Omit<RelayData, 'ai_blobs' | 'chat_attachment_blobs' | 'chat_clears'> &
      Partial<Pick<RelayData, 'ai_blobs' | 'chat_attachment_blobs' | 'chat_clears'>>,
  ): void {
    this.data = {
      ...data,
      ai_blobs: data.ai_blobs ?? [],
      chat_attachment_blobs: data.chat_attachment_blobs ?? [],
      chat_clears: data.chat_clears ?? [],
    };
    this.writeNow();
  }

  insertUser(user: UserRecord): void {
    if (this.data.users.some((u) => u.username === user.username)) {
      throw new Error('username taken');
    }
    this.data.users.push(user);
    this.scheduleSave();
  }

  findUserByUsername(username: string): UserRecord | undefined {
    return this.data.users.find((u) => u.username === username);
  }

  findUserById(id: string): UserRecord | undefined {
    return this.data.users.find((u) => u.id === id);
  }

  updateVaultSalt(userId: string, vaultSalt: string): void {
    const user = this.findUserById(userId);
    if (!user) return;
    user.vault_salt = vaultSalt;
    this.scheduleSave();
  }

  updateUserKeys(userId: string, identityPub: string, exchangePub: string): void {
    const user = this.findUserById(userId);
    if (!user) return;
    user.identity_pubkey = identityPub;
    user.exchange_pubkey = exchangePub;
    this.scheduleSave();
  }

  getNoteVersion(userId: string, noteId: string): number | undefined {
    return this.data.note_blobs.find((n) => n.user_id === userId && n.note_id === noteId)?.version;
  }

  getNote(userId: string, noteId: string): NoteBlobRecord | undefined {
    const row = this.data.note_blobs.find((n) => n.user_id === userId && n.note_id === noteId);
    if (!row) return undefined;
    const { user_id: _uid, ...rest } = row;
    return rest;
  }

  upsertNote(
    userId: string,
    noteId: string,
    ciphertext: string,
    version: number,
    contentHash: string,
    updatedAt: string,
    deleted = false,
  ): void {
    const existing = this.data.note_blobs.find((n) => n.user_id === userId && n.note_id === noteId);
    if (existing) {
      existing.ciphertext = ciphertext;
      existing.version = version;
      existing.content_hash = contentHash;
      existing.deleted = deleted ? 1 : 0;
      existing.updated_at = updatedAt;
    } else {
      this.data.note_blobs.push({
        user_id: userId,
        note_id: noteId,
        ciphertext,
        version,
        content_hash: contentHash,
        deleted: deleted ? 1 : 0,
        updated_at: updatedAt,
      });
    }
    this.scheduleSave();
  }

  listNotes(userId: string): NoteBlobRecord[] {
    return this.data.note_blobs
      .filter((n) => n.user_id === userId)
      .map(({ user_id: _uid, ...rest }) => rest);
  }

  getAttachmentVersion(userId: string, attachmentId: string): number | undefined {
    return this.data.attachment_blobs.find(
      (a) => a.user_id === userId && a.attachment_id === attachmentId,
    )?.version;
  }

  upsertAttachment(
    userId: string,
    attachmentId: string,
    noteId: string,
    metaCiphertext: string,
    dataCiphertext: string,
    version: number,
    deleted: boolean,
    updatedAt: string,
  ): void {
    const existing = this.data.attachment_blobs.find(
      (a) => a.user_id === userId && a.attachment_id === attachmentId,
    );
    if (existing) {
      existing.note_id = noteId;
      existing.meta_ciphertext = metaCiphertext;
      existing.data_ciphertext = dataCiphertext;
      existing.version = version;
      existing.deleted = deleted ? 1 : 0;
      existing.updated_at = updatedAt;
    } else {
      this.data.attachment_blobs.push({
        user_id: userId,
        attachment_id: attachmentId,
        note_id: noteId,
        meta_ciphertext: metaCiphertext,
        data_ciphertext: dataCiphertext,
        version,
        deleted: deleted ? 1 : 0,
        updated_at: updatedAt,
      });
    }
    this.scheduleSave();
  }

  listAttachments(userId: string): AttachmentBlobRecord[] {
    return this.data.attachment_blobs
      .filter((a) => a.user_id === userId)
      .map(({ user_id: _uid, ...rest }) => rest);
  }

  listPendingMessages(userId: string, limit = 100): MessageQueueRecord[] {
    return this.data.message_queue
      .filter((m) => m.to_user === userId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .slice(0, limit);
  }

  deleteMessage(id: string, userId: string): void {
    this.data.message_queue = this.data.message_queue.filter(
      (m) => !(m.id === id && m.to_user === userId),
    );
    this.scheduleSave();
  }

  enqueueMessage(id: string, fromUser: string, toUser: string, payload: string, createdAt: string): void {
    if (this.data.message_queue.some((m) => m.id === id)) return;
    this.data.message_queue.push({
      id,
      from_user: fromUser,
      to_user: toUser,
      payload,
      created_at: createdAt,
    });
    this.scheduleSave();
  }

  upsertChatMessage(
    userId: string,
    messageId: string,
    peerId: string,
    direction: 'in' | 'out',
    sentAt: string,
    ciphertext: string,
    updatedAt: string,
  ): void {
    const existing = this.data.chat_blobs.find(
      (c) => c.user_id === userId && c.message_id === messageId,
    );
    if (existing) {
      existing.peer_id = peerId;
      existing.direction = direction;
      existing.ciphertext = ciphertext;
      existing.sent_at = sentAt;
      existing.updated_at = updatedAt;
    } else {
      this.data.chat_blobs.push({
        user_id: userId,
        message_id: messageId,
        peer_id: peerId,
        direction,
        ciphertext,
        sent_at: sentAt,
        updated_at: updatedAt,
      });
    }
    this.scheduleSave();
  }

  listChatMessages(userId: string): ChatBlobRecord[] {
    return this.data.chat_blobs
      .filter((c) => c.user_id === userId)
      .map(({ user_id: _uid, ...rest }) => rest);
  }

  /**
   * Permanently removes the account's stored chat history — one conversation (`peerId`) or all
   * of it (`peerId` null) — message blobs and attachment blobs alike, and records the clear
   * marker. Returns how many rows were dropped.
   *
   * Attachment tombstones (already-empty rows) survive an account-wide clear: that clear is
   * not propagated to devices, so they still need the tombstones to learn about attachments
   * deleted earlier. A per-conversation delete drops them too — its marker covers everything.
   */
  clearChatHistory(
    userId: string,
    peerId: string | null,
    clearedBefore: string,
  ): { messages: number; attachments: number } {
    const doomed = (row: { user_id: string; peer_id: string }) =>
      row.user_id === userId && (peerId === null || row.peer_id === peerId);
    const messagesBefore = this.data.chat_blobs.length;
    const attachmentsBefore = this.data.chat_attachment_blobs.length;
    this.data.chat_blobs = this.data.chat_blobs.filter((c) => !doomed(c));
    this.data.chat_attachment_blobs = this.data.chat_attachment_blobs.filter(
      (a) => !doomed(a) || (peerId === null && a.deleted === 1),
    );

    const markerPeer = peerId ?? CHAT_CLEAR_ALL;
    const existing = this.data.chat_clears.find((c) => c.user_id === userId && c.peer_id === markerPeer);
    if (existing) {
      if (clearedBefore > existing.cleared_before) existing.cleared_before = clearedBefore;
    } else {
      this.data.chat_clears.push({ user_id: userId, peer_id: markerPeer, cleared_before: clearedBefore });
    }
    this.scheduleSave();
    return {
      messages: messagesBefore - this.data.chat_blobs.length,
      attachments: attachmentsBefore - this.data.chat_attachment_blobs.length,
    };
  }

  /** Latest clear marker covering `peerId` (its own or the account-wide one); '' when none. */
  chatClearedBefore(userId: string, peerId: string): string {
    let latest = '';
    for (const c of this.data.chat_clears) {
      if (c.user_id !== userId) continue;
      if (c.peer_id !== peerId && c.peer_id !== CHAT_CLEAR_ALL) continue;
      if (c.cleared_before > latest) latest = c.cleared_before;
    }
    return latest;
  }

  /** Per-conversation deletion markers, for the account's other devices to apply locally. */
  listChatDeletedPeers(userId: string): ChatClearRecord[] {
    return this.data.chat_clears
      .filter((c) => c.user_id === userId && c.peer_id !== CHAT_CLEAR_ALL)
      .map(({ user_id: _uid, ...rest }) => rest);
  }

  /** LWW upsert on `updated_at`; deletions clear the ciphertexts but keep the tombstone row. */
  upsertChatAttachment(
    userId: string,
    attachmentId: string,
    messageId: string,
    peerId: string,
    metaCiphertext: string,
    dataCiphertext: string,
    deleted: boolean,
    updatedAt: string,
  ): void {
    const meta = deleted ? '' : metaCiphertext;
    const data = deleted ? '' : dataCiphertext;
    const existing = this.data.chat_attachment_blobs.find(
      (a) => a.user_id === userId && a.attachment_id === attachmentId,
    );
    if (existing) {
      if (updatedAt < existing.updated_at) return;
      // A deletion is final — never resurrect a tombstone with a late blob re-upload.
      if (existing.deleted === 1 && !deleted) return;
      existing.message_id = messageId;
      existing.peer_id = peerId;
      existing.meta_ciphertext = meta;
      existing.data_ciphertext = data;
      existing.deleted = deleted ? 1 : 0;
      existing.updated_at = updatedAt;
    } else {
      this.data.chat_attachment_blobs.push({
        user_id: userId,
        attachment_id: attachmentId,
        message_id: messageId,
        peer_id: peerId,
        meta_ciphertext: meta,
        data_ciphertext: data,
        deleted: deleted ? 1 : 0,
        updated_at: updatedAt,
      });
    }
    this.scheduleSave();
  }

  getChatAttachment(userId: string, attachmentId: string): ChatAttachmentBlobRecord | undefined {
    const row = this.data.chat_attachment_blobs.find(
      (a) => a.user_id === userId && a.attachment_id === attachmentId,
    );
    if (!row) return undefined;
    const { user_id: _uid, ...rest } = row;
    return rest;
  }

  /** Meta-only list (ciphertext payloads stripped) — used for deletion propagation. */
  listChatAttachmentsMeta(
    userId: string,
  ): Array<Omit<ChatAttachmentBlobRecord, 'meta_ciphertext' | 'data_ciphertext'>> {
    return this.data.chat_attachment_blobs
      .filter((a) => a.user_id === userId)
      .map(({ user_id: _uid, meta_ciphertext: _m, data_ciphertext: _d, ...rest }) => rest);
  }

  /** LWW upsert: a push older than what's stored is ignored (a later pull supplies the newer copy). */
  upsertAiSession(
    userId: string,
    sessionId: string,
    ciphertext: string,
    deleted: boolean,
    updatedAt: string,
  ): void {
    const existing = this.data.ai_blobs.find(
      (a) => a.user_id === userId && a.session_id === sessionId,
    );
    if (existing) {
      if (updatedAt < existing.updated_at) return;
      existing.ciphertext = ciphertext;
      existing.deleted = deleted ? 1 : 0;
      existing.updated_at = updatedAt;
    } else {
      this.data.ai_blobs.push({
        user_id: userId,
        session_id: sessionId,
        ciphertext,
        deleted: deleted ? 1 : 0,
        updated_at: updatedAt,
      });
    }
    this.scheduleSave();
  }

  listAiSessions(userId: string): AiBlobRecord[] {
    return this.data.ai_blobs
      .filter((a) => a.user_id === userId)
      .map(({ user_id: _uid, ...rest }) => rest);
  }
}
