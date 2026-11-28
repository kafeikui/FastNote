import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { NoteAttachment, NoteNode, ChatMessage, ChatAttachmentRef, ChatWireAttachment, AiSessionNode, AiMessage } from '@fastnote/shared';
import { META_KEYS } from '@fastnote/shared';
import type { ChatStoredPayload } from '@fastnote/shared';
import { storedToChatMessage } from '@fastnote/shared';
import type { SyncAttachmentItem, SyncChatAttachmentItem, SyncChatMessageItem } from '@fastnote/api';
import { storageDbName } from '@fastnote/api';
import {
  decodeWireCiphertext,
  decrypt,
  decryptString,
  decryptStringNative,
  encodeWireCiphertext,
  encrypt,
  encryptString,
  encryptStringNative,
  fromBase64,
  toBase64,
  type EncryptedPayload,
} from '@fastnote/crypto';

const DB_VERSION = 7;

export interface StorageOptions {
  /** Logical vault namespace — maps to IndexedDB database name. */
  namespace?: string;
}

function resolveDbName(options?: StorageOptions): string {
  return storageDbName(options?.namespace);
}

interface StoredChatRow {
  id: string;
  peerId: string;
  direction: 'in' | 'out';
  payloadEnc: string;
  payloadNonce: string;
  sentAt: string;
  /** Already pushed to the cloud-sync chat blob store — undefined/false on
   * rows created before this field existed, which is exactly the "not yet
   * synced" default we want (they'll get pushed once on the next sync). */
  synced?: boolean;
}

interface StoredChatAttachment {
  id: string;
  messageId: string;
  peerId: string;
  metaEnc: string;
  metaNonce: string;
  dataEnc: string;
  dataNonce: string;
  updatedAt: string;
  /** Cloud-sync state. Undefined on rows created before chat-attachment sync existed — which
   * reads as "pending", so pre-existing attachments get uploaded on the next sync. */
  syncStatus?: 'synced' | 'pending';
  /** Deletion tombstone (1 = deleted), kept (with ciphertexts cleared) until pushed. */
  deleted?: number;
}

/** AI Workbench session/folder row — title and message payload are encrypted with notesKey. */
interface StoredAiSession {
  id: string;
  parentId: string | null;
  kind: 'folder' | 'session';
  titleEnc: string;
  titleNonce: string;
  payloadEnc: string;
  payloadNonce: string;
  sortOrder: number;
  updatedAt: string;
  /** Already pushed to the cloud AI-blob store. Undefined on rows created before cloud sync
   * existed — which is exactly the "not yet synced" default we want. */
  synced?: boolean;
  /** Deletion tombstone, kept until the deletion has been pushed to the server. */
  deleted?: boolean;
  /** Recycle-bin flag; optional so pre-existing rows read as "not trashed". */
  trashed?: boolean;
}

/**
 * Last-synced snapshot of a note (title + content as they were when the note was last pushed or
 * pulled), encrypted with notesKey. It is the "base" of the three-way merge that resolves
 * concurrent edits from two devices; kept in its own store so ordinary note saves don't have to
 * read-modify-write it.
 */
interface StoredNoteSyncBase {
  id: string;
  titleEnc: string;
  titleNonce: string;
  contentEnc: string;
  contentNonce: string;
  /** Server version this snapshot corresponds to. */
  version: number;
}

export interface NoteSyncBase {
  title: string;
  contentMd: string;
  version: number;
}

interface FastNoteDB extends DBSchema {
  vault_meta: { key: string; value: string };
  ai_sessions_local: {
    key: string;
    value: StoredAiSession;
  };
  note_sync_base: {
    key: string;
    value: StoredNoteSyncBase;
  };
  notes_local: {
    key: string;
    value: StoredNote;
    indexes: { by_deleted: number };
  };
  attachments_local: {
    key: string;
    value: StoredAttachment;
    indexes: { by_note: string; by_deleted: number };
  };
  chat_messages_local: {
    key: string;
    value: StoredChatRow;
    indexes: { by_peer: string };
  };
  chat_attachments_local: {
    key: string;
    value: StoredChatAttachment;
    indexes: { by_message: string };
  };
}

interface StoredNote {
  id: string;
  parentId: string | null;
  nodeType: 'folder' | 'note' | 'table';
  titleEnc: string;
  titleNonce: string;
  contentEnc: string;
  contentNonce: string;
  sortOrder: number;
  version: number;
  serverVersion: number;
  contentHash: string;
  syncStatus: 'synced' | 'pending' | 'conflict';
  deleted: number;
  /** Recycle-bin flag (1 = trashed); optional so pre-existing rows read as "not trashed". */
  trashed?: number;
  /** Conflict-copy link (id of the canonical note), see NoteNode.conflictOf. */
  conflictOf?: string;
  updatedAt: string;
}

interface StoredAttachment {
  id: string;
  noteId: string;
  metaEnc: string;
  metaNonce: string;
  dataEnc: string;
  dataNonce: string;
  version: number;
  serverVersion: number;
  syncStatus: 'synced' | 'pending' | 'conflict';
  deleted: number;
  updatedAt: string;
}

interface AttachmentMetaPlain {
  fileName: string;
  description: string;
  mimeType: string;
  size: number;
}

export interface AttachmentWirePayload {
  noteId: string;
  metaWire: string;
  dataWire: string;
  version: number;
  deleted: boolean;
}

export interface ChatMessageWirePayload {
  peerId: string;
  direction: 'in' | 'out';
  sentAt: string;
  ciphertext: string;
}

export interface ChatAttachmentWirePayload {
  messageId: string;
  peerId: string;
  /** Empty strings on deletion tombstones — the server only needs the id + deleted flag. */
  metaWire: string;
  dataWire: string;
  deleted: boolean;
  updatedAt: string;
}

export interface StorageAdapter {
  getMeta(key: string): Promise<string | undefined>;
  setMeta(key: string, value: string): Promise<void>;
  listNotes(): Promise<NoteNode[]>;
  loadNoteDecrypted(id: string, notesKey: Uint8Array): Promise<NoteNode | null>;
  loadAllNotesDecrypted(
    notesKey: Uint8Array,
    onProgress?: (done: number, total: number) => void,
  ): Promise<NoteNode[]>;
  saveNote(note: NoteNode, notesKey: Uint8Array): Promise<void>;
  deleteNote(id: string): Promise<void>;
  listDeletedNoteStubs(): Promise<NoteNode[]>;
  /** Last-synced snapshot (three-way merge base) of a note, if one was recorded. */
  getNoteSyncBase(id: string, notesKey: Uint8Array): Promise<NoteSyncBase | null>;
  /** Records the note's current title/content as its last-synced snapshot. */
  saveNoteSyncBase(note: NoteNode, notesKey: Uint8Array): Promise<void>;
  purgeDeleted(): Promise<void>;
  listAttachments(noteId: string, notesKey: Uint8Array): Promise<NoteAttachment[]>;
  loadAttachmentDecrypted(
    id: string,
    notesKey: Uint8Array,
  ): Promise<{ meta: NoteAttachment; data: Uint8Array } | null>;
  saveAttachment(
    noteId: string,
    fileName: string,
    description: string,
    mimeType: string,
    data: Uint8Array,
    notesKey: Uint8Array,
  ): Promise<NoteAttachment>;
  updateAttachmentDescription(id: string, description: string, notesKey: Uint8Array): Promise<void>;
  deleteAttachment(id: string, notesKey: Uint8Array): Promise<void>;
  deleteAttachmentsByNote(noteId: string, notesKey: Uint8Array): Promise<void>;
  listPendingAttachments(): Promise<Array<{ id: string }>>;
  getAttachmentWire(id: string): Promise<AttachmentWirePayload | null>;
  markAttachmentSynced(id: string, serverVersion: number): Promise<void>;
  purgeAttachment(id: string): Promise<void>;
  getAttachmentServerVersion(id: string): Promise<number | null>;
  saveAttachmentFromRemote(item: SyncAttachmentItem): Promise<void>;
  listChatMessagesDecrypted(notesKey: Uint8Array): Promise<ChatMessage[]>;
  saveChatMessage(message: ChatMessage, notesKey: Uint8Array, opts?: { markPending?: boolean }): Promise<void>;
  deleteChatMessage(id: string, notesKey: Uint8Array): Promise<void>;
  /**
   * Hard-deletes a conversation's local messages and their attachment blobs (no tombstones —
   * the server copies are removed by the conversation delete itself). With `before`, only
   * messages sent up to that instant go. Returns the number of messages removed.
   */
  deleteChatConversation(peerId: string, before?: string): Promise<number>;
  hasChatMessage(id: string): Promise<boolean>;
  listPendingChatMessages(): Promise<Array<{ id: string }>>;
  getChatMessageWire(id: string): Promise<ChatMessageWirePayload | null>;
  markChatMessageSynced(id: string): Promise<void>;
  saveChatMessageFromRemote(item: SyncChatMessageItem): Promise<void>;
  saveChatAttachmentFromWire(
    messageId: string,
    peerId: string,
    attachment: ChatWireAttachment,
    notesKey: Uint8Array,
  ): Promise<ChatAttachmentRef>;
  loadChatAttachmentDecrypted(
    id: string,
    notesKey: Uint8Array,
  ): Promise<{ meta: ChatAttachmentRef; data: Uint8Array } | null>;
  updateChatAttachmentDescription(id: string, description: string, notesKey: Uint8Array): Promise<void>;
  deleteChatAttachment(id: string): Promise<void>;
  /** Not-yet-pushed chat attachments (new blobs and deletion tombstones alike). */
  listPendingChatAttachments(): Promise<Array<{ id: string }>>;
  getChatAttachmentWire(id: string): Promise<ChatAttachmentWirePayload | null>;
  /** Marks pushed; tombstone rows are hard-deleted (the server remembers the deletion). */
  markChatAttachmentSynced(id: string): Promise<void>;
  /** Writes an attachment blob fetched from the server (on-demand download). */
  saveChatAttachmentFromRemote(item: SyncChatAttachmentItem): Promise<void>;
  /** Hard-deletes a local row without leaving a tombstone (remote deletions). */
  purgeChatAttachment(id: string): Promise<void>;
  listAiSessions(notesKey: Uint8Array): Promise<AiSessionNode[]>;
  saveAiSession(session: AiSessionNode, notesKey: Uint8Array): Promise<void>;
  deleteAiSession(id: string): Promise<void>;
  /** Not-yet-pushed AI sessions (edits and deletion tombstones alike). */
  listPendingAiSessions(notesKey: Uint8Array): Promise<Array<{ session: AiSessionNode; deleted: boolean }>>;
  /** Marks a session as pushed; tombstone rows are hard-deleted (the server remembers). */
  markAiSessionSynced(id: string): Promise<void>;
  /** Local sync metadata for pull-merge decisions (null when the row doesn't exist). */
  getAiSessionSyncMeta(id: string): Promise<{ updatedAt: string; deleted: boolean } | null>;
  /** Writes a session pulled from the server (arrives already newer — LWW decided by the caller). */
  saveAiSessionFromRemote(session: AiSessionNode, notesKey: Uint8Array): Promise<void>;
  /** Hard-deletes a row without leaving a tombstone (remote deletions). */
  purgeAiSession(id: string): Promise<void>;
}

function pack(payload: EncryptedPayload): { enc: string; nonce: string } {
  return { enc: toBase64(payload.ciphertext), nonce: toBase64(payload.nonce) };
}

function unpack(enc: string, nonce: string): EncryptedPayload {
  return { ciphertext: fromBase64(enc), nonce: fromBase64(nonce) };
}

function wireFromRow(row: StoredAttachment): { metaWire: string; dataWire: string } {
  return {
    metaWire: encodeWireCiphertext(unpack(row.metaEnc, row.metaNonce)),
    dataWire: encodeWireCiphertext(unpack(row.dataEnc, row.dataNonce)),
  };
}

function rowFromWire(
  id: string,
  noteId: string,
  metaWire: string,
  dataWire: string,
  version: number,
  serverVersion: number,
  deleted: boolean,
  updatedAt: string,
): StoredAttachment {
  const meta = decodeWireCiphertext(metaWire);
  const data = decodeWireCiphertext(dataWire);
  const m = pack(meta);
  const d = pack(data);
  return {
    id,
    noteId,
    metaEnc: m.enc,
    metaNonce: m.nonce,
    dataEnc: d.enc,
    dataNonce: d.nonce,
    version,
    serverVersion,
    syncStatus: 'synced',
    deleted: deleted ? 1 : 0,
    updatedAt,
  };
}

/** Deletion tombstone for a chat attachment: ciphertexts cleared to free space, row kept until
 * the deletion is pushed to the server (which then propagates it to other devices). */
function tombstoneChatAttachment(row: StoredChatAttachment): StoredChatAttachment {
  return {
    ...row,
    metaEnc: '',
    metaNonce: '',
    dataEnc: '',
    dataNonce: '',
    deleted: 1,
    syncStatus: 'pending',
    updatedAt: new Date().toISOString(),
  };
}

function normalizeAttachmentRow(row: StoredAttachment): StoredAttachment {
  return {
    ...row,
    version: row.version ?? 1,
    serverVersion: row.serverVersion ?? 0,
    syncStatus: row.syncStatus ?? 'pending',
    deleted: row.deleted ?? 0,
  };
}

function toNodeStub(r: StoredNote): NoteNode {
  return {
    id: r.id,
    parentId: r.parentId,
    nodeType: r.nodeType,
    title: '',
    contentMd: '',
    sortOrder: r.sortOrder,
    version: r.version,
    serverVersion: r.serverVersion,
    contentHash: r.contentHash,
    syncStatus: r.syncStatus,
    deleted: r.deleted === 1,
    trashed: r.trashed === 1,
    ...(r.conflictOf ? { conflictOf: r.conflictOf } : {}),
    updatedAt: r.updatedAt,
  };
}

async function toStoredRow(note: NoteNode, notesKey: Uint8Array): Promise<StoredNote> {
  const title = await encryptStringNative(notesKey, note.title);
  const content = await encryptStringNative(notesKey, note.contentMd);
  const t = pack(title);
  const c = pack(content);
  return {
    id: note.id,
    parentId: note.parentId,
    nodeType: note.nodeType,
    titleEnc: t.enc,
    titleNonce: t.nonce,
    contentEnc: c.enc,
    contentNonce: c.nonce,
    sortOrder: note.sortOrder,
    version: note.version,
    serverVersion: note.serverVersion,
    contentHash: note.contentHash,
    syncStatus: note.syncStatus,
    deleted: note.deleted ? 1 : 0,
    trashed: note.trashed ? 1 : 0,
    ...(note.conflictOf ? { conflictOf: note.conflictOf } : {}),
    updatedAt: note.updatedAt,
  };
}

function decryptAttachmentMeta(row: StoredAttachment, notesKey: Uint8Array): AttachmentMetaPlain {
  return JSON.parse(
    decryptString(notesKey, unpack(row.metaEnc, row.metaNonce)),
  ) as AttachmentMetaPlain;
}

function toAttachment(row: StoredAttachment, notesKey: Uint8Array): NoteAttachment {
  const r = normalizeAttachmentRow(row);
  const plain = decryptAttachmentMeta(r, notesKey);
  return {
    id: r.id,
    noteId: r.noteId,
    fileName: plain.fileName,
    description: plain.description,
    mimeType: plain.mimeType,
    size: plain.size,
    updatedAt: r.updatedAt,
    version: r.version,
    serverVersion: r.serverVersion,
    syncStatus: r.syncStatus,
    deleted: r.deleted === 1,
  };
}

export class WebStorageAdapter implements StorageAdapter {
  private db: IDBPDatabase<FastNoteDB> | null = null;
  private readonly dbName: string;

  constructor(options?: StorageOptions) {
    this.dbName = resolveDbName(options);
  }

  private async getDb(): Promise<IDBPDatabase<FastNoteDB>> {
    if (!this.db) {
      this.db = await openDB<FastNoteDB>(this.dbName, DB_VERSION, {
        upgrade(db, oldVersion, _newVersion, tx) {
          if (oldVersion < 1) {
            db.createObjectStore('vault_meta');
            db.createObjectStore('notes_local', { keyPath: 'id' });
          }
          if (oldVersion < 2) {
            const store = db.createObjectStore('attachments_local', { keyPath: 'id' });
            store.createIndex('by_note', 'noteId');
          }
          if (oldVersion < 4) {
            const chatMsgs = db.createObjectStore('chat_messages_local', { keyPath: 'id' });
            chatMsgs.createIndex('by_peer', 'peerId');
            const chatAtt = db.createObjectStore('chat_attachments_local', { keyPath: 'id' });
            chatAtt.createIndex('by_message', 'messageId');
          }
          if (oldVersion < 5) {
            // Lets purgeDeleted() find tombstones by key without materializing whole rows —
            // getAll() on attachments_local deserializes every encrypted blob into memory, which
            // is what used to make unlock stutter on vaults with large attachments.
            tx.objectStore('notes_local').createIndex('by_deleted', 'deleted');
            tx.objectStore('attachments_local').createIndex('by_deleted', 'deleted');
          }
          if (oldVersion < 6) {
            db.createObjectStore('ai_sessions_local', { keyPath: 'id' });
          }
          if (oldVersion < 7) {
            db.createObjectStore('note_sync_base', { keyPath: 'id' });
          }
        },
      });
    }
    return this.db;
  }

  async getMeta(key: string): Promise<string | undefined> {
    const db = await this.getDb();
    return db.get('vault_meta', key);
  }

  async setMeta(key: string, value: string): Promise<void> {
    const db = await this.getDb();
    await db.put('vault_meta', value, key);
  }

  async listNotes(): Promise<NoteNode[]> {
    const db = await this.getDb();
    const rows = await db.getAll('notes_local');
    return rows.map((r) => toNodeStub(r));
  }

  async loadNoteDecrypted(id: string, notesKey: Uint8Array): Promise<NoteNode | null> {
    const db = await this.getDb();
    const r = await db.get('notes_local', id);
    if (!r) return null;
    const node = toNodeStub(r);
    node.title = await decryptStringNative(notesKey, unpack(r.titleEnc, r.titleNonce));
    node.contentMd = await decryptStringNative(notesKey, unpack(r.contentEnc, r.contentNonce));
    return node;
  }

  /**
   * Bulk-loads every non-deleted note with a single IndexedDB `getAll()` (one round-trip instead
   * of one per note) and hardware-accelerated WebCrypto decryption. Decrypts in small parallel
   * chunks and yields to the event loop on a ~16ms budget so the unlock progress bar can repaint.
   */
  async loadAllNotesDecrypted(
    notesKey: Uint8Array,
    onProgress?: (done: number, total: number) => void,
  ): Promise<NoteNode[]> {
    const db = await this.getDb();
    const rows = (await db.getAll('notes_local')).filter((r) => r.deleted !== 1);
    const total = rows.length;
    const result: NoteNode[] = [];
    const CHUNK = 24;
    let lastYield = performance.now();
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const decrypted = await Promise.all(
        chunk.map(async (r) => {
          const node = toNodeStub(r);
          node.title = await decryptStringNative(notesKey, unpack(r.titleEnc, r.titleNonce));
          node.contentMd = await decryptStringNative(notesKey, unpack(r.contentEnc, r.contentNonce));
          return node;
        }),
      );
      result.push(...decrypted);
      const done = Math.min(i + CHUNK, total);
      if (performance.now() - lastYield > 16 || done === total) {
        onProgress?.(done, total);
        await new Promise((resolve) => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
    return result;
  }

  async saveNote(note: NoteNode, notesKey: Uint8Array): Promise<void> {
    const db = await this.getDb();
    await db.put('notes_local', await toStoredRow(note, notesKey));
  }

  async deleteNote(id: string): Promise<void> {
    const db = await this.getDb();
    await db.delete('notes_local', id);
    await db.delete('note_sync_base', id);
  }

  async getNoteSyncBase(id: string, notesKey: Uint8Array): Promise<NoteSyncBase | null> {
    const db = await this.getDb();
    const r = await db.get('note_sync_base', id);
    if (!r) return null;
    return {
      title: await decryptStringNative(notesKey, unpack(r.titleEnc, r.titleNonce)),
      contentMd: await decryptStringNative(notesKey, unpack(r.contentEnc, r.contentNonce)),
      version: r.version,
    };
  }

  async saveNoteSyncBase(note: NoteNode, notesKey: Uint8Array): Promise<void> {
    const db = await this.getDb();
    const t = pack(await encryptStringNative(notesKey, note.title));
    const c = pack(await encryptStringNative(notesKey, note.contentMd));
    await db.put('note_sync_base', {
      id: note.id,
      titleEnc: t.enc,
      titleNonce: t.nonce,
      contentEnc: c.enc,
      contentNonce: c.nonce,
      version: note.serverVersion,
    });
  }

  /** Tombstoned note rows (no decryption), for pushing deletions to the server. */
  async listDeletedNoteStubs(): Promise<NoteNode[]> {
    const db = await this.getDb();
    const rows = await db.getAllFromIndex('notes_local', 'by_deleted', 1);
    return rows.map((r) => toNodeStub(r));
  }

  /**
   * Hard-deletes tombstoned note and attachment rows. Used for local-only vaults (no server to
   * propagate deletions to) and as cleanup after a sync has pushed the tombstones — leftover
   * tombstones otherwise accumulate forever and slow down unlock.
   *
   * Key-only lookups via the by_deleted index: a full getAll() would deserialize every row —
   * including all encrypted attachment blobs — just to read a flag.
   */
  async purgeDeleted(): Promise<void> {
    const db = await this.getDb();
    const noteKeys = await db.getAllKeysFromIndex('notes_local', 'by_deleted', 1);
    for (const key of noteKeys) await db.delete('notes_local', key);
    const attKeys = await db.getAllKeysFromIndex('attachments_local', 'by_deleted', 1);
    for (const key of attKeys) await db.delete('attachments_local', key);
  }

  async listAttachments(noteId: string, notesKey: Uint8Array): Promise<NoteAttachment[]> {
    const db = await this.getDb();
    const rows = await db.getAllFromIndex('attachments_local', 'by_note', noteId);
    return rows
      .map((r) => normalizeAttachmentRow(r))
      .filter((r) => r.deleted === 0)
      .map((r) => toAttachment(r, notesKey));
  }

  async loadAttachmentDecrypted(
    id: string,
    notesKey: Uint8Array,
  ): Promise<{ meta: NoteAttachment; data: Uint8Array } | null> {
    const db = await this.getDb();
    const row = await db.get('attachments_local', id);
    if (!row || normalizeAttachmentRow(row).deleted === 1) return null;
    const meta = toAttachment(normalizeAttachmentRow(row), notesKey);
    const data = decrypt(notesKey, unpack(row.dataEnc, row.dataNonce));
    return { meta, data };
  }

  async saveAttachment(
    noteId: string,
    fileName: string,
    description: string,
    mimeType: string,
    data: Uint8Array,
    notesKey: Uint8Array,
  ): Promise<NoteAttachment> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const metaPlain: AttachmentMetaPlain = { fileName, description, mimeType, size: data.byteLength };
    const metaEnc = pack(encryptString(notesKey, JSON.stringify(metaPlain)));
    const dataEnc = pack(encrypt(notesKey, data));
    const row: StoredAttachment = {
      id,
      noteId,
      metaEnc: metaEnc.enc,
      metaNonce: metaEnc.nonce,
      dataEnc: dataEnc.enc,
      dataNonce: dataEnc.nonce,
      version: 1,
      serverVersion: 0,
      syncStatus: 'pending',
      deleted: 0,
      updatedAt: now,
    };
    const db = await this.getDb();
    await db.put('attachments_local', row);
    return toAttachment(row, notesKey);
  }

  async updateAttachmentDescription(id: string, description: string, notesKey: Uint8Array): Promise<void> {
    const db = await this.getDb();
    const row = await db.get('attachments_local', id);
    if (!row) return;
    const normalized = normalizeAttachmentRow(row);
    const plain = decryptAttachmentMeta(normalized, notesKey);
    plain.description = description;
    const metaEnc = pack(encryptString(notesKey, JSON.stringify(plain)));
    await db.put('attachments_local', {
      ...normalized,
      metaEnc: metaEnc.enc,
      metaNonce: metaEnc.nonce,
      version: normalized.version + 1,
      syncStatus: 'pending',
      updatedAt: new Date().toISOString(),
    });
  }

  async deleteAttachment(id: string, notesKey: Uint8Array): Promise<void> {
    const db = await this.getDb();
    const row = await db.get('attachments_local', id);
    if (!row) return;
    const normalized = normalizeAttachmentRow(row);
    await db.put('attachments_local', {
      ...normalized,
      deleted: 1,
      version: normalized.version + 1,
      syncStatus: 'pending',
      updatedAt: new Date().toISOString(),
    });
    void notesKey;
  }

  async deleteAttachmentsByNote(noteId: string, notesKey: Uint8Array): Promise<void> {
    const db = await this.getDb();
    const rows = await db.getAllFromIndex('attachments_local', 'by_note', noteId);
    const now = new Date().toISOString();
    await Promise.all(
      rows.map(async (r) => {
        const normalized = normalizeAttachmentRow(r);
        if (normalized.deleted === 1) return;
        await db.put('attachments_local', {
          ...normalized,
          deleted: 1,
          version: normalized.version + 1,
          syncStatus: 'pending',
          updatedAt: now,
        });
      }),
    );
    void notesKey;
  }

  async listPendingAttachments(): Promise<Array<{ id: string }>> {
    const db = await this.getDb();
    const rows = await db.getAll('attachments_local');
    return rows
      .map((r) => normalizeAttachmentRow(r))
      .filter((r) => r.syncStatus === 'pending')
      .map((r) => ({ id: r.id }));
  }

  async getAttachmentWire(id: string): Promise<AttachmentWirePayload | null> {
    const db = await this.getDb();
    const row = await db.get('attachments_local', id);
    if (!row) return null;
    const normalized = normalizeAttachmentRow(row);
    const { metaWire, dataWire } = wireFromRow(normalized);
    return {
      noteId: normalized.noteId,
      metaWire,
      dataWire,
      version: normalized.version,
      deleted: normalized.deleted === 1,
    };
  }

  async markAttachmentSynced(id: string, serverVersion: number): Promise<void> {
    const db = await this.getDb();
    const row = await db.get('attachments_local', id);
    if (!row) return;
    await db.put('attachments_local', {
      ...normalizeAttachmentRow(row),
      serverVersion,
      syncStatus: 'synced',
    });
  }

  async purgeAttachment(id: string): Promise<void> {
    const db = await this.getDb();
    await db.delete('attachments_local', id);
  }

  async getAttachmentServerVersion(id: string): Promise<number | null> {
    const db = await this.getDb();
    const row = await db.get('attachments_local', id);
    if (!row) return null;
    return normalizeAttachmentRow(row).serverVersion;
  }

  async saveAttachmentFromRemote(item: SyncAttachmentItem): Promise<void> {
    const db = await this.getDb();
    const row = rowFromWire(
      item.attachment_id,
      item.note_id,
      item.meta_ciphertext,
      item.data_ciphertext,
      item.version,
      item.version,
      item.deleted,
      item.updated_at,
    );
    await db.put('attachments_local', row);
  }

  async listChatMessagesDecrypted(notesKey: Uint8Array): Promise<ChatMessage[]> {
    const db = await this.getDb();
    const rows = await db.getAll('chat_messages_local');
    const messages = await Promise.all(
      rows.map(async (row) => {
        const stored = JSON.parse(
          await decryptStringNative(notesKey, unpack(row.payloadEnc, row.payloadNonce)),
        ) as ChatStoredPayload;
        let msg = storedToChatMessage(row.id, row.peerId, row.direction, row.sentAt, stored);
        if (!msg.attachments?.length) {
          const attRows = (await db.getAllFromIndex('chat_attachments_local', 'by_message', row.id)).filter(
            (r) => r.deleted !== 1,
          );
          if (attRows.length) {
            const attachments = await Promise.all(
              attRows.map(async (attRow) => {
                const plain = JSON.parse(
                  await decryptStringNative(notesKey, unpack(attRow.metaEnc, attRow.metaNonce)),
                ) as AttachmentMetaPlain;
                return {
                  id: attRow.id,
                  fileName: plain.fileName,
                  description: plain.description,
                  mimeType: plain.mimeType,
                  size: plain.size,
                };
              }),
            );
            msg = { ...msg, attachments };
          }
        }
        return msg;
      }),
    );
    return messages.sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  }

  async saveChatMessage(
    message: ChatMessage,
    notesKey: Uint8Array,
    opts?: { markPending?: boolean },
  ): Promise<void> {
    const stored: ChatStoredPayload = {
      v: 1,
      body: message.body,
      peerUsername: message.peerUsername,
      attachments: message.attachments ?? [],
      status: message.status,
    };
    const enc = pack(encryptString(notesKey, JSON.stringify(stored)));
    const db = await this.getDb();
    // Preserve the existing `synced` flag (e.g. a status-only update like a
    // delivery/read ack shouldn't re-mark an already cloud-synced message as
    // pending — that would just get re-pushed as unchanged content forever).
    // `markPending` overrides this for content edits (e.g. attachment removal)
    // so the cloud copy gets the updated payload.
    const existing = await db.get('chat_messages_local', message.id);
    await db.put('chat_messages_local', {
      id: message.id,
      peerId: message.peerId,
      direction: message.direction,
      payloadEnc: enc.enc,
      payloadNonce: enc.nonce,
      sentAt: message.sentAt,
      synced: opts?.markPending ? false : (existing?.synced ?? false),
    });
  }

  async deleteChatMessage(id: string, notesKey: Uint8Array): Promise<void> {
    const db = await this.getDb();
    // Attachments become tombstones (not hard deletes) so the cloud copies get removed too.
    const attRows = await db.getAllFromIndex('chat_attachments_local', 'by_message', id);
    await Promise.all(attRows.map((row) => db.put('chat_attachments_local', tombstoneChatAttachment(row))));
    await db.delete('chat_messages_local', id);
    void notesKey;
  }

  async deleteChatConversation(peerId: string, before?: string): Promise<number> {
    const db = await this.getDb();
    const rows = await db.getAllFromIndex('chat_messages_local', 'by_peer', peerId);
    let removed = 0;
    for (const row of rows) {
      if (before !== undefined && row.sentAt > before) continue;
      // Key-only lookup: the attachment rows hold the encrypted blobs, no need to load them.
      const attKeys = await db.getAllKeysFromIndex('chat_attachments_local', 'by_message', row.id);
      for (const key of attKeys) await db.delete('chat_attachments_local', key);
      await db.delete('chat_messages_local', row.id);
      removed++;
    }
    return removed;
  }

  async hasChatMessage(id: string): Promise<boolean> {
    const db = await this.getDb();
    return !!(await db.get('chat_messages_local', id));
  }

  async listPendingChatMessages(): Promise<Array<{ id: string }>> {
    const db = await this.getDb();
    const rows = await db.getAll('chat_messages_local');
    return rows.filter((r) => !r.synced).map((r) => ({ id: r.id }));
  }

  async getChatMessageWire(id: string): Promise<ChatMessageWirePayload | null> {
    const db = await this.getDb();
    const row = await db.get('chat_messages_local', id);
    if (!row) return null;
    return {
      peerId: row.peerId,
      direction: row.direction,
      sentAt: row.sentAt,
      ciphertext: encodeWireCiphertext(unpack(row.payloadEnc, row.payloadNonce)),
    };
  }

  async markChatMessageSynced(id: string): Promise<void> {
    const db = await this.getDb();
    const row = await db.get('chat_messages_local', id);
    if (!row) return;
    await db.put('chat_messages_local', { ...row, synced: true });
  }

  async saveChatMessageFromRemote(item: SyncChatMessageItem): Promise<void> {
    const db = await this.getDb();
    const { enc, nonce } = pack(decodeWireCiphertext(item.ciphertext));
    await db.put('chat_messages_local', {
      id: item.message_id,
      peerId: item.peer_id,
      direction: item.direction,
      payloadEnc: enc,
      payloadNonce: nonce,
      sentAt: item.sent_at,
      synced: true,
    });
  }

  async saveChatAttachmentFromWire(
    messageId: string,
    peerId: string,
    attachment: ChatWireAttachment,
    notesKey: Uint8Array,
  ): Promise<ChatAttachmentRef> {
    if (!attachment.dataB64) {
      throw new Error('附件数据缺失');
    }
    const data = fromBase64(attachment.dataB64);
    const id = attachment.id || crypto.randomUUID();
    const metaPlain: AttachmentMetaPlain = {
      fileName: attachment.fileName,
      description: attachment.description,
      mimeType: attachment.mimeType,
      size: data.byteLength,
    };
    const metaEnc = pack(encryptString(notesKey, JSON.stringify(metaPlain)));
    const dataEnc = pack(encrypt(notesKey, data));
    const row: StoredChatAttachment = {
      id,
      messageId,
      peerId,
      metaEnc: metaEnc.enc,
      metaNonce: metaEnc.nonce,
      dataEnc: dataEnc.enc,
      dataNonce: dataEnc.nonce,
      updatedAt: new Date().toISOString(),
      syncStatus: 'pending',
      deleted: 0,
    };
    const db = await this.getDb();
    await db.put('chat_attachments_local', row);
    return {
      id,
      fileName: metaPlain.fileName,
      description: metaPlain.description,
      mimeType: metaPlain.mimeType,
      size: metaPlain.size,
    };
  }

  async loadChatAttachmentDecrypted(
    id: string,
    notesKey: Uint8Array,
  ): Promise<{ meta: ChatAttachmentRef; data: Uint8Array } | null> {
    const db = await this.getDb();
    const row = await db.get('chat_attachments_local', id);
    if (!row || row.deleted === 1) return null;
    const plain = JSON.parse(decryptString(notesKey, unpack(row.metaEnc, row.metaNonce))) as AttachmentMetaPlain;
    const data = decrypt(notesKey, unpack(row.dataEnc, row.dataNonce));
    return {
      meta: {
        id: row.id,
        fileName: plain.fileName,
        description: plain.description,
        mimeType: plain.mimeType,
        size: plain.size,
      },
      data,
    };
  }

  async updateChatAttachmentDescription(id: string, description: string, notesKey: Uint8Array): Promise<void> {
    const db = await this.getDb();
    const chatRow = await db.get('chat_attachments_local', id);
    if (chatRow) {
      const plain = JSON.parse(
        decryptString(notesKey, unpack(chatRow.metaEnc, chatRow.metaNonce)),
      ) as AttachmentMetaPlain;
      plain.description = description;
      const metaEnc = pack(encryptString(notesKey, JSON.stringify(plain)));
      await db.put('chat_attachments_local', {
        ...chatRow,
        metaEnc: metaEnc.enc,
        metaNonce: metaEnc.nonce,
        updatedAt: new Date().toISOString(),
        syncStatus: 'pending',
      });
      return;
    }
    await this.updateAttachmentDescription(id, description, notesKey);
  }

  async deleteChatAttachment(id: string): Promise<void> {
    const db = await this.getDb();
    const row = await db.get('chat_attachments_local', id);
    if (!row) return;
    await db.put('chat_attachments_local', tombstoneChatAttachment(row));
  }

  async listPendingChatAttachments(): Promise<Array<{ id: string }>> {
    const db = await this.getDb();
    const rows = await db.getAll('chat_attachments_local');
    return rows.filter((r) => (r.syncStatus ?? 'pending') === 'pending').map((r) => ({ id: r.id }));
  }

  async getChatAttachmentWire(id: string): Promise<ChatAttachmentWirePayload | null> {
    const db = await this.getDb();
    const row = await db.get('chat_attachments_local', id);
    if (!row) return null;
    const deleted = row.deleted === 1;
    return {
      messageId: row.messageId,
      peerId: row.peerId,
      metaWire: deleted ? '' : encodeWireCiphertext(unpack(row.metaEnc, row.metaNonce)),
      dataWire: deleted ? '' : encodeWireCiphertext(unpack(row.dataEnc, row.dataNonce)),
      deleted,
      updatedAt: row.updatedAt,
    };
  }

  async markChatAttachmentSynced(id: string): Promise<void> {
    const db = await this.getDb();
    const row = await db.get('chat_attachments_local', id);
    if (!row) return;
    if (row.deleted === 1) {
      await db.delete('chat_attachments_local', id);
      return;
    }
    await db.put('chat_attachments_local', { ...row, syncStatus: 'synced' });
  }

  async saveChatAttachmentFromRemote(item: SyncChatAttachmentItem): Promise<void> {
    const db = await this.getDb();
    const meta = pack(decodeWireCiphertext(item.meta_ciphertext));
    const data = pack(decodeWireCiphertext(item.data_ciphertext));
    await db.put('chat_attachments_local', {
      id: item.attachment_id,
      messageId: item.message_id,
      peerId: item.peer_id,
      metaEnc: meta.enc,
      metaNonce: meta.nonce,
      dataEnc: data.enc,
      dataNonce: data.nonce,
      updatedAt: item.updated_at,
      syncStatus: 'synced',
      deleted: 0,
    });
  }

  async purgeChatAttachment(id: string): Promise<void> {
    const db = await this.getDb();
    await db.delete('chat_attachments_local', id);
  }

  private async decodeAiRow(row: StoredAiSession, notesKey: Uint8Array): Promise<AiSessionNode> {
    return {
      id: row.id,
      parentId: row.parentId,
      kind: row.kind,
      title: await decryptStringNative(notesKey, unpack(row.titleEnc, row.titleNonce)),
      messages:
        row.kind === 'session'
          ? (JSON.parse(
              await decryptStringNative(notesKey, unpack(row.payloadEnc, row.payloadNonce)),
            ) as AiMessage[])
          : [],
      sortOrder: row.sortOrder,
      trashed: row.trashed === true,
      updatedAt: row.updatedAt,
    };
  }

  async listAiSessions(notesKey: Uint8Array): Promise<AiSessionNode[]> {
    const db = await this.getDb();
    const rows = await db.getAll('ai_sessions_local');
    return Promise.all(rows.filter((row) => !row.deleted).map((row) => this.decodeAiRow(row, notesKey)));
  }

  async saveAiSession(
    session: AiSessionNode,
    notesKey: Uint8Array,
    opts?: { synced?: boolean },
  ): Promise<void> {
    const title = pack(await encryptStringNative(notesKey, session.title));
    const payload = pack(
      await encryptStringNative(notesKey, JSON.stringify(session.kind === 'session' ? session.messages : [])),
    );
    const db = await this.getDb();
    await db.put('ai_sessions_local', {
      id: session.id,
      parentId: session.parentId,
      kind: session.kind,
      titleEnc: title.enc,
      titleNonce: title.nonce,
      payloadEnc: payload.enc,
      payloadNonce: payload.nonce,
      sortOrder: session.sortOrder,
      updatedAt: session.updatedAt,
      synced: opts?.synced ?? false,
      trashed: session.trashed === true,
    });
  }

  async deleteAiSession(id: string): Promise<void> {
    const db = await this.getDb();
    // Tombstone rather than hard delete, so cloud sync can propagate the deletion; the row is
    // purged once the tombstone has been pushed (markAiSessionSynced).
    const row = await db.get('ai_sessions_local', id);
    if (!row) return;
    await db.put('ai_sessions_local', {
      ...row,
      deleted: true,
      synced: false,
      updatedAt: new Date().toISOString(),
    });
  }

  async listPendingAiSessions(
    notesKey: Uint8Array,
  ): Promise<Array<{ session: AiSessionNode; deleted: boolean }>> {
    const db = await this.getDb();
    const rows = await db.getAll('ai_sessions_local');
    return Promise.all(
      rows
        .filter((row) => row.synced !== true)
        .map(async (row) => ({
          session: await this.decodeAiRow(row, notesKey),
          deleted: row.deleted === true,
        })),
    );
  }

  async markAiSessionSynced(id: string): Promise<void> {
    const db = await this.getDb();
    const row = await db.get('ai_sessions_local', id);
    if (!row) return;
    if (row.deleted) await db.delete('ai_sessions_local', id);
    else await db.put('ai_sessions_local', { ...row, synced: true });
  }

  async getAiSessionSyncMeta(id: string): Promise<{ updatedAt: string; deleted: boolean } | null> {
    const db = await this.getDb();
    const row = await db.get('ai_sessions_local', id);
    return row ? { updatedAt: row.updatedAt, deleted: row.deleted === true } : null;
  }

  async saveAiSessionFromRemote(session: AiSessionNode, notesKey: Uint8Array): Promise<void> {
    await this.saveAiSession(session, notesKey, { synced: true });
  }

  async purgeAiSession(id: string): Promise<void> {
    const db = await this.getDb();
    await db.delete('ai_sessions_local', id);
  }
}

export function createStorage(options?: StorageOptions): StorageAdapter {
  return new WebStorageAdapter(options);
}

export { META_KEYS };

declare global {
  interface Window {
    fastnote?: {
      platform: string;
      isElectron: boolean;
      getDataDirectory?: () => Promise<string>;
      getDefaultDataDirectory?: () => Promise<string>;
      setDataDirectory?: (dir: string) => Promise<string>;
      pickStorageDirectory?: () => Promise<string | null>;
      getUserDataPath?: () => Promise<string>;
      openUserDataFolder?: () => Promise<void>;
      setProxy?: (rules: string | null) => Promise<void>;
    };
  }
}
