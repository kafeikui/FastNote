import type { AiMessage, AiSessionKind, AiSessionNode, NoteNode, SyncNotePayload } from '@fastnote/shared';
import { META_KEYS } from '@fastnote/shared';
import {
  decryptJson,
  encryptJson,
  hashContent,
  encodeWireCiphertext,
  decodeWireCiphertext,
  type EncryptedPayload,
} from '@fastnote/crypto';
import type { ApiClient, SyncNoteItem } from '@fastnote/api';
import type { UserSession } from '@fastnote/shared';
import type { StorageAdapter } from '@fastnote/storage';
import DiffMatchPatch from 'diff-match-patch';

/**
 * AI session blobs larger than this are not pushed (the server's request-body limit is 32MB;
 * an oversized PUT gets the connection reset, surfacing as an opaque "Failed to fetch").
 */
const MAX_AI_SESSION_PUSH_BYTES = 30 * 1024 * 1024;

/** Conversation-deletion markers this device has already applied: `{ [peerId]: clearedBefore }`. */
async function loadAppliedChatDeletes(storage: StorageAdapter): Promise<Record<string, string>> {
  try {
    const raw = await storage.getMeta(META_KEYS.chatDeleteMarkers);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

function toPayload(note: NoteNode): SyncNotePayload {
  return {
    title: note.title,
    content_md: note.contentMd,
    parent_id: note.parentId,
    node_type: note.nodeType,
    sort_order: note.sortOrder,
    deleted: note.deleted,
    trashed: note.trashed === true,
    ...(note.conflictOf ? { conflict_of: note.conflictOf } : {}),
    updated_at: note.updatedAt,
  };
}

function fromPayload(noteId: string, payload: SyncNotePayload, version: number, serverVersion: number): NoteNode {
  return {
    id: noteId,
    parentId: payload.parent_id,
    nodeType: payload.node_type,
    title: payload.title,
    contentMd: payload.content_md,
    sortOrder: payload.sort_order,
    version,
    serverVersion,
    contentHash: hashContent(payload.content_md),
    syncStatus: 'synced',
    deleted: payload.deleted,
    trashed: payload.trashed === true,
    ...(payload.conflict_of ? { conflictOf: payload.conflict_of } : {}),
    updatedAt: payload.updated_at,
  };
}

/**
 * Three-way text merge: replays the local edits (base → local) onto the remote text and the
 * remote edits (base → remote) onto the local text. Both replays must apply cleanly and agree —
 * if they don't, the edits overlap (or are adjacent insertions whose order is ambiguous) and
 * the caller falls back to a conflict copy. Returns null when no clean merge exists.
 */
export function mergeThreeWay(base: string, local: string, remote: string): string | null {
  if (local === remote) return local;
  if (base === local) return remote;
  if (base === remote) return local;
  const dmp = new DiffMatchPatch();
  // Strict matching: fuzzy context matches would let a patch land on a line the other side
  // rewrote, which is precisely the overlap we must not resolve silently.
  dmp.Match_Threshold = 0.1;
  dmp.Patch_DeleteThreshold = 0.1;
  const apply = (from: string, to: string, onto: string): string | null => {
    const patches = dmp.patch_make(from, to);
    const [merged, results] = dmp.patch_apply(patches, onto) as [string, boolean[]];
    return results.every(Boolean) ? merged : null;
  };
  const a = apply(base, local, remote);
  if (a === null) return null;
  const b = apply(base, remote, local);
  if (b === null || a !== b) return null;
  return a;
}

export interface SyncClientOptions {
  /** Builds a conflict copy's title from the original (hosts add device label and time). */
  conflictCopyTitle?: (title: string) => string;
}

export function encryptNoteForSync(note: NoteNode, notesKey: Uint8Array): EncryptedPayload {
  return encryptJson(notesKey, toPayload(note));
}

export function decryptNoteFromSync(
  noteId: string,
  ciphertextB64: string,
  notesKey: Uint8Array,
  version: number,
  serverVersion: number,
): NoteNode {
  const payload = decryptJson<SyncNotePayload>(notesKey, decodeWireCiphertext(ciphertextB64));
  return fromPayload(noteId, payload, version, serverVersion);
}

export interface SyncResult {
  pushed: number;
  pulled: number;
  conflicts: number;
  attachmentsPushed: number;
  attachmentsPulled: number;
  chatPushed: number;
  chatPulled: number;
  /** Peers whose local messages were dropped because the conversation was deleted elsewhere. */
  chatRemovedPeerIds: string[];
  aiPushed: number;
  aiPulled: number;
}

/** Wire shape of one AI session/folder inside the encrypted blob. */
interface AiSessionSyncPayload {
  parent_id: string | null;
  kind: AiSessionKind;
  title: string;
  messages: AiMessage[];
  sort_order: number;
  /** Recycle-bin flag; optional so blobs from older clients decode as "not trashed". */
  trashed?: boolean;
  updated_at: string;
}

export class SyncClient {
  constructor(
    private api: ApiClient,
    private session: UserSession,
    private opts: SyncClientOptions = {},
  ) {}

  /**
   * Resolves a note whose local edits collide with a newer server version.
   *
   *  1. Same content on both sides (e.g. a re-push after a lost response): adopt the server copy.
   *  2. Text notes with a recorded last-synced base: three-way merge; a clean merge is pushed
   *     right away (CAS against the server version we just saw).
   *  3. Otherwise (tables, no base, overlapping edits): the server version becomes the canonical
   *     note and the local edits are kept in a clearly named conflict copy next to it, linked via
   *     `conflictOf` so the UI can offer a side-by-side merge.
   *
   * Returns true when a conflict copy was created.
   */
  private async resolveNoteConflict(
    local: NoteNode,
    remote: NoteNode,
    notesKey: Uint8Array,
    onSave: (note: NoteNode) => Promise<void>,
    storage: StorageAdapter | undefined,
    localMap: Map<string, NoteNode>,
  ): Promise<boolean> {
    const commit = async (synced: NoteNode) => {
      await onSave(synced);
      localMap.set(synced.id, synced);
      if (storage) await storage.saveNoteSyncBase(synced, notesKey);
    };

    const base = storage ? await storage.getNoteSyncBase(local.id, notesKey) : null;
    const localTitleChanged = base ? local.title !== base.title : local.title !== remote.title;
    const remoteTitleChanged = base ? remote.title !== base.title : false;
    const title = localTitleChanged && !remoteTitleChanged ? local.title : remote.title;

    let contentMd: string | null = null;
    if (local.contentHash === remote.contentHash || local.contentMd === remote.contentMd) {
      contentMd = remote.contentMd;
    } else if (local.nodeType === 'note' && base) {
      contentMd = mergeThreeWay(base.contentMd, local.contentMd, remote.contentMd);
    }

    if (contentMd !== null) {
      if (contentMd === remote.contentMd && title === remote.title) {
        await commit({ ...remote, syncStatus: 'synced' });
        return false;
      }
      const merged: NoteNode = {
        ...remote,
        title,
        contentMd,
        contentHash: hashContent(contentMd),
        version: Math.max(local.version, remote.version) + 1,
        serverVersion: remote.version,
        syncStatus: 'pending',
        updatedAt: new Date().toISOString(),
      };
      const enc = encryptNoteForSync(merged, notesKey);
      const res = await this.api.pushNote(this.session.token, merged.id, {
        ciphertext: encodeWireCiphertext(enc),
        version: merged.version,
        content_hash: merged.contentHash,
        base_version: remote.version,
      });
      if (res.conflict) {
        // Lost another race in between — keep the merge locally; the next sync retries it.
        await onSave(merged);
        localMap.set(merged.id, merged);
        return false;
      }
      await commit({ ...merged, syncStatus: 'synced', serverVersion: res.serverVersion ?? merged.version });
      return false;
    }

    // Fallback: server copy is canonical, local edits move into a conflict copy.
    const now = new Date().toISOString();
    const makeTitle = this.opts.conflictCopyTitle ?? ((t: string) => `${t} (conflict copy)`);
    const copy: NoteNode = {
      ...local,
      id: crypto.randomUUID(),
      title: makeTitle(local.title),
      conflictOf: local.id,
      version: 1,
      serverVersion: 0,
      syncStatus: 'pending',
      trashed: false,
      updatedAt: now,
    };
    const encCopy = encryptNoteForSync(copy, notesKey);
    const copyRes = await this.api.pushNote(this.session.token, copy.id, {
      ciphertext: encodeWireCiphertext(encCopy),
      version: copy.version,
      content_hash: copy.contentHash,
      base_version: 0,
    });
    if (copyRes.conflict) {
      await onSave(copy);
      localMap.set(copy.id, copy);
    } else {
      await commit({ ...copy, syncStatus: 'synced', serverVersion: copyRes.serverVersion ?? copy.version });
    }
    await commit({ ...remote, syncStatus: 'synced' });
    return true;
  }

  async syncAll(
    notes: NoteNode[],
    notesKey: Uint8Array,
    onSave: (note: NoteNode) => Promise<void>,
    storage?: StorageAdapter,
  ): Promise<{ notes: NoteNode[]; result: SyncResult }> {
    let pushed = 0;
    let pulled = 0;
    let conflicts = 0;
    let attachmentsPushed = 0;
    let attachmentsPulled = 0;
    let chatPushed = 0;
    let chatPulled = 0;
    let chatRemovedPeerIds: string[] = [];
    let aiPushed = 0;
    let aiPulled = 0;
    const localMap = new Map(notes.map((n) => [n.id, n]));

    // Push deletion tombstones first, then hard-delete the local tombstone rows: once the server
    // knows, keeping (and re-decrypting) them locally on every unlock serves no purpose.
    if (storage) {
      const deletedStubs = await storage.listDeletedNoteStubs();
      for (const stub of deletedStubs) {
        const enc = encryptNoteForSync(stub, notesKey);
        await this.api.pushNote(this.session.token, stub.id, {
          ciphertext: encodeWireCiphertext(enc),
          version: stub.version,
          content_hash: stub.contentHash,
          deleted: true,
          base_version: stub.serverVersion,
        });
        // Accepted, or rejected because another device edited the note after we last saw it —
        // in the latter case the edit wins: drop the tombstone and let the pull below restore
        // the note with those edits.
        await storage.deleteNote(stub.id);
      }
    }

    // Lazily fetched full pull, only needed for 409s from a server that doesn't echo the
    // current blob (older server builds).
    let remoteItemsCache: SyncNoteItem[] | null = null;
    const findRemote = async (noteId: string, echoed?: SyncNoteItem): Promise<SyncNoteItem | undefined> => {
      if (echoed) return echoed;
      remoteItemsCache ??= await this.api.pullNotes(this.session.token);
      return remoteItemsCache.find((i) => i.note_id === noteId);
    };

    for (const note of notes) {
      if (note.deleted || note.syncStatus === 'synced') continue;
      const enc = encryptNoteForSync(note, notesKey);
      const pushResult = await this.api.pushNote(this.session.token, note.id, {
        ciphertext: encodeWireCiphertext(enc),
        version: note.version,
        content_hash: note.contentHash,
        base_version: note.serverVersion,
      });
      if (pushResult.conflict) {
        const remoteItem = await findRemote(note.id, pushResult.serverItem);
        if (!remoteItem) continue; // nothing to merge against; stays pending for the next sync
        if (remoteItem.deleted) {
          // Deleted on another device while we edited it: the edit wins, re-push on top of the
          // tombstone's version.
          const again = await this.api.pushNote(this.session.token, note.id, {
            ciphertext: encodeWireCiphertext(enc),
            version: Math.max(note.version, remoteItem.version + 1),
            content_hash: note.contentHash,
            base_version: remoteItem.version,
          });
          if (again.conflict) continue;
          const synced: NoteNode = {
            ...note,
            version: Math.max(note.version, remoteItem.version + 1),
            syncStatus: 'synced',
            serverVersion: again.serverVersion ?? Math.max(note.version, remoteItem.version + 1),
          };
          await onSave(synced);
          localMap.set(note.id, synced);
          if (storage) await storage.saveNoteSyncBase(synced, notesKey);
          pushed++;
          continue;
        }
        const remote = decryptNoteFromSync(
          note.id,
          remoteItem.ciphertext,
          notesKey,
          remoteItem.version,
          remoteItem.version,
        );
        if (await this.resolveNoteConflict(note, remote, notesKey, onSave, storage, localMap)) conflicts++;
        else pushed++;
        continue;
      }
      const synced = {
        ...note,
        syncStatus: 'synced' as const,
        serverVersion: pushResult.serverVersion ?? note.version,
      };
      await onSave(synced);
      localMap.set(note.id, synced);
      if (storage) await storage.saveNoteSyncBase(synced, notesKey);
      pushed++;
    }

    const remoteItems = await this.api.pullNotes(this.session.token);
    for (const item of remoteItems) {
      if (item.deleted) {
        // Deletion made on another device: drop our local copy (tab pruning and UI state are
        // reconciled by the caller from the returned notes list).
        const local = localMap.get(item.note_id);
        if (local && item.version >= local.serverVersion) {
          localMap.delete(item.note_id);
          if (storage) await storage.deleteNote(item.note_id);
          pulled++;
        } else if (!local && storage) {
          // Not in the caller's (non-deleted) list, but a stale local tombstone row may remain.
          await storage.deleteNote(item.note_id);
        }
        continue;
      }
      const remote = decryptNoteFromSync(
        item.note_id,
        item.ciphertext,
        notesKey,
        item.version,
        item.version,
      );
      const local = localMap.get(item.note_id);
      if (!local) {
        await onSave(remote);
        localMap.set(remote.id, remote);
        if (storage) await storage.saveNoteSyncBase(remote, notesKey);
        pulled++;
        continue;
      }
      if (item.version > local.serverVersion && item.content_hash !== local.contentHash) {
        if (local.syncStatus !== 'synced') {
          // Local edits that could not be pushed above (e.g. a 409 without a usable remote):
          // same merge/copy resolution as on push.
          if (await this.resolveNoteConflict(local, remote, notesKey, onSave, storage, localMap)) conflicts++;
          else pulled++;
        } else {
          await onSave(remote);
          localMap.set(remote.id, remote);
          if (storage) await storage.saveNoteSyncBase(remote, notesKey);
          pulled++;
        }
      } else if (item.version > local.serverVersion) {
        const synced = { ...remote, syncStatus: 'synced' as const };
        await onSave(synced);
        localMap.set(synced.id, synced);
        if (storage) await storage.saveNoteSyncBase(synced, notesKey);
        pulled++;
      }
    }

    if (storage) {
      const att = await this.syncAttachments(storage);
      attachmentsPushed = att.pushed;
      attachmentsPulled = att.pulled;
      const chat = await this.syncChatMessages(storage);
      chatPushed = chat.pushed;
      chatPulled = chat.pulled;
      chatRemovedPeerIds = chat.removedPeerIds;
      const ai = await this.syncAiSessions(storage, notesKey);
      aiPushed = ai.pushed;
      aiPulled = ai.pulled;
    }

    return {
      notes: Array.from(localMap.values()),
      result: {
        pushed,
        pulled,
        conflicts,
        attachmentsPushed,
        attachmentsPulled,
        chatPushed,
        chatPulled,
        chatRemovedPeerIds,
        aiPushed,
        aiPulled,
      },
    };
  }

  async syncAttachments(storage: StorageAdapter): Promise<{ pushed: number; pulled: number }> {
    let pushed = 0;
    let pulled = 0;

    const pending = await storage.listPendingAttachments();
    for (const { id } of pending) {
      const wire = await storage.getAttachmentWire(id);
      if (!wire) continue;
      const pushResult = await this.api.pushAttachment(this.session.token, id, {
        note_id: wire.noteId,
        meta_ciphertext: wire.metaWire,
        data_ciphertext: wire.dataWire,
        version: wire.version,
        deleted: wire.deleted,
      });
      if (pushResult.conflict) continue;
      if (wire.deleted) {
        await storage.purgeAttachment(id);
      } else {
        await storage.markAttachmentSynced(id, wire.version);
      }
      pushed++;
    }

    const remoteItems = await this.api.pullAttachments(this.session.token);
    for (const item of remoteItems) {
      if (item.deleted) {
        const localVersion = await storage.getAttachmentServerVersion(item.attachment_id);
        if (localVersion === null || item.version > localVersion) {
          await storage.purgeAttachment(item.attachment_id);
          pulled++;
        }
        continue;
      }
      const localVersion = await storage.getAttachmentServerVersion(item.attachment_id);
      if (localVersion === null || item.version > localVersion) {
        await storage.saveAttachmentFromRemote(item);
        pulled++;
      }
    }

    return { pushed, pulled };
  }

  /**
   * Chat message history sync. Unlike notes/attachments, chat messages are
   * effectively immutable once created (no meaningful concurrent-edit
   * conflicts to resolve), so this uses a much simpler push-once /
   * pull-if-missing model instead of the notes' version+conflict-copy
   * machinery: push any locally-unsynced message as an opaque ciphertext
   * blob (it's already encrypted with `notesKey` locally, so no
   * decrypt/re-encrypt round-trip is needed here), and pull down any remote
   * message this device doesn't have yet. A message already present locally
   * is never overwritten by a pull, so local-only state (e.g. read/delivered
   * status refinements) is never clobbered — the trade-off is that status
   * changes made after the first sync don't themselves get re-synced.
   */
  async syncChatMessages(
    storage: StorageAdapter,
  ): Promise<{ pushed: number; pulled: number; deletedAttachmentIds: string[]; removedPeerIds: string[] }> {
    const pushed = await this.pushChatMessages(storage);
    let pulled = 0;

    const { items: remoteItems, deletedPeers } = await this.api.pullChatMessages(this.session.token);
    for (const item of remoteItems) {
      if (await storage.hasChatMessage(item.message_id)) continue;
      await storage.saveChatMessageFromRemote(item);
      pulled++;
    }

    // Conversations permanently deleted on another device: drop our local copies of everything
    // sent up to the deletion (later messages belong to a conversation that was resumed).
    // Each marker is applied exactly once per device — `cleared_before` is server time while
    // `sentAt` comes from the sending device's clock, so re-applying it on every sync could
    // keep eating new messages from a device whose clock runs behind.
    // `removedPeerIds` tells the caller which threads actually lost messages here.
    const removedPeerIds: string[] = [];
    if (deletedPeers.length > 0) {
      const applied = await loadAppliedChatDeletes(storage);
      let changed = false;
      for (const marker of deletedPeers) {
        if ((applied[marker.peer_id] ?? '') >= marker.cleared_before) continue;
        const removed = await storage.deleteChatConversation(marker.peer_id, marker.cleared_before);
        if (removed > 0) removedPeerIds.push(marker.peer_id);
        applied[marker.peer_id] = marker.cleared_before;
        changed = true;
      }
      if (changed) await storage.setMeta(META_KEYS.chatDeleteMarkers, JSON.stringify(applied));
    }

    // Attachment blobs are NOT bulk-downloaded here (they can be large); devices fetch them on
    // demand via `fetchChatAttachment` when the user opens one. The meta list pull below only
    // propagates deletions: local blob copies are purged, and the returned ids let the caller
    // strip the dangling refs out of its message payloads.
    const remoteAtts = await this.api.pullChatAttachmentsMeta(this.session.token);
    const deletedAttachmentIds: string[] = [];
    for (const item of remoteAtts) {
      if (!item.deleted) continue;
      await storage.purgeChatAttachment(item.attachment_id);
      deletedAttachmentIds.push(item.attachment_id);
    }

    return { pushed, pulled, deletedAttachmentIds, removedPeerIds };
  }

  /**
   * Permanently deletes one conversation: server blobs first (so a failure leaves everything
   * intact instead of a local-only delete that the next sync would undo), then the local rows.
   * The account's other devices follow on their next chat sync.
   */
  async deleteChatConversation(storage: StorageAdapter, peerId: string): Promise<void> {
    const { clearedBefore } = await this.api.deleteChatConversation(this.session.token, peerId);
    await storage.deleteChatConversation(peerId);
    // Our own marker is already applied — don't let the next sync run it against whatever
    // gets sent in this conversation from now on.
    if (clearedBefore) {
      const applied = await loadAppliedChatDeletes(storage);
      if ((applied[peerId] ?? '') < clearedBefore) {
        applied[peerId] = clearedBefore;
        await storage.setMeta(META_KEYS.chatDeleteMarkers, JSON.stringify(applied));
      }
    }
  }

  /** Clears the account's server-side chat history; local history is left untouched. */
  async clearServerChatHistory(): Promise<{ messages: number; attachments: number }> {
    return this.api.clearChatHistory(this.session.token);
  }

  /**
   * Push-only half of `syncChatMessages`: uploads any locally-unsynced chat blobs. Used by the
   * debounced real-time upload right after a message is sent/received — pulling the full remote
   * history on every message would be wasteful, so pulls stay confined to login/unlock/manual
   * sync (`syncChatMessages`).
   */
  async pushChatMessages(storage: StorageAdapter): Promise<number> {
    let pushed = 0;
    const pending = await storage.listPendingChatMessages();
    for (const { id } of pending) {
      const wire = await storage.getChatMessageWire(id);
      if (!wire) continue;
      await this.api.pushChatMessage(this.session.token, id, {
        peer_id: wire.peerId,
        direction: wire.direction,
        sent_at: wire.sentAt,
        ciphertext: wire.ciphertext,
      });
      await storage.markChatMessageSynced(id);
      pushed++;
    }
    pushed += await this.pushChatAttachments(storage);
    return pushed;
  }

  /** Uploads not-yet-synced chat attachment blobs and deletion tombstones. */
  async pushChatAttachments(storage: StorageAdapter): Promise<number> {
    let pushed = 0;
    const pending = await storage.listPendingChatAttachments();
    for (const { id } of pending) {
      const wire = await storage.getChatAttachmentWire(id);
      if (!wire) continue;
      await this.api.pushChatAttachment(this.session.token, id, {
        message_id: wire.messageId,
        peer_id: wire.peerId,
        meta_ciphertext: wire.metaWire,
        data_ciphertext: wire.dataWire,
        deleted: wire.deleted,
        updated_at: wire.updatedAt,
      });
      await storage.markChatAttachmentSynced(id);
      pushed++;
    }
    return pushed;
  }

  /**
   * On-demand download of one chat attachment blob (e.g. the user tapped "download" on a device
   * that never held the payload locally). Returns true when the blob was fetched and stored.
   */
  async fetchChatAttachment(storage: StorageAdapter, attachmentId: string): Promise<boolean> {
    const item = await this.api.getChatAttachment(this.session.token, attachmentId);
    if (!item || item.deleted) return false;
    await storage.saveChatAttachmentFromRemote(item);
    return true;
  }

  /**
   * AI Workbench session sync. Each session/folder travels as one opaque blob encrypted with the
   * vault's notes key (the server never sees plaintext), merged whole-node last-writer-wins on
   * `updatedAt` — fine-grained message merging isn't needed because a session is only ever
   * appended to from one device at a time in practice. Deletions propagate via tombstones: the
   * local row is kept as a tombstone until pushed, and remote tombstones drop the local copy
   * unless it has been edited more recently.
   */
  async syncAiSessions(
    storage: StorageAdapter,
    notesKey: Uint8Array,
  ): Promise<{ pushed: number; pulled: number; oversized: Array<{ id: string; title: string; bytes: number }> }> {
    let pushed = 0;
    let pulled = 0;
    const oversized: Array<{ id: string; title: string; bytes: number }> = [];

    const pending = await storage.listPendingAiSessions(notesKey);
    for (const { session, deleted } of pending) {
      const payload: AiSessionSyncPayload = {
        parent_id: session.parentId,
        kind: session.kind,
        title: session.title,
        messages: session.messages,
        sort_order: session.sortOrder,
        trashed: session.trashed === true,
        updated_at: session.updatedAt,
      };
      const ciphertext = encodeWireCiphertext(encryptJson(notesKey, payload));
      // Sessions whose encrypted blob exceeds the server's request-body limit (32MB) are
      // skipped and reported instead of attempted: the server resets the connection on an
      // oversized PUT, which surfaces as an opaque "Failed to fetch" and used to abort the
      // whole sync (typically sessions still holding pre-downscale full-size image base64).
      if (ciphertext.length > MAX_AI_SESSION_PUSH_BYTES) {
        oversized.push({ id: session.id, title: session.title, bytes: ciphertext.length });
        continue;
      }
      await this.api.pushAiSession(this.session.token, session.id, {
        ciphertext,
        updated_at: session.updatedAt,
        deleted,
      });
      await storage.markAiSessionSynced(session.id);
      pushed++;
    }

    const remoteItems = await this.api.pullAiSessions(this.session.token);
    for (const item of remoteItems) {
      const local = await storage.getAiSessionSyncMeta(item.session_id);
      if (item.deleted) {
        // Drop the local copy unless it was edited after the deletion (LWW keeps the edit; the
        // push loop above has already re-uploaded it in that case).
        if (local && local.updatedAt <= item.updated_at) {
          await storage.purgeAiSession(item.session_id);
          pulled++;
        }
        continue;
      }
      if (local && (local.deleted || item.updated_at <= local.updatedAt)) continue;
      const payload = decryptJson<AiSessionSyncPayload>(
        notesKey,
        decodeWireCiphertext(item.ciphertext),
      );
      const node: AiSessionNode = {
        id: item.session_id,
        parentId: payload.parent_id,
        kind: payload.kind,
        title: payload.title,
        messages: payload.messages ?? [],
        sortOrder: payload.sort_order,
        trashed: payload.trashed === true,
        updatedAt: payload.updated_at,
      };
      await storage.saveAiSessionFromRemote(node, notesKey);
      pulled++;
    }

    return { pushed, pulled, oversized };
  }
}

export type { SyncNoteItem };
