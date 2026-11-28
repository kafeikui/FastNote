import { useMemo, useState, type FormEvent } from 'react';
import type { ChatMessage } from '@fastnote/shared';
import { useT, type TFunction } from '@fastnote/i18n';

export interface ChatSessionItem {
  peerId: string;
  peerName: string;
  lastAt: string;
  preview: string;
}

interface ChatSidebarProps {
  sessions: ChatSessionItem[];
  activePeerId: string | null;
  sessionLoggedIn: boolean;
  imConnected: boolean;
  unreadByPeer?: Record<string, number>;
  /** Own user id — when set (logged in), a pinned "file transfer assistant" self-chat entry
   *  is shown at the top of the list. */
  selfPeerId?: string | null;
  onSelectPeer: (peerId: string, peerName: string) => void;
  onStartChat: (username: string) => Promise<void>;
  /**
   * Permanently deletes a conversation (server copy + local copy; the account's other devices
   * follow on their next sync). Rows get a delete button only when this is provided and the
   * user is logged in — without a session the server copy can't be removed, and a local-only
   * delete would just be undone by the next history sync.
   */
  onDeleteChat?: (peerId: string) => Promise<void>;
  /** Clears the account's server-side chat history; resolves with the removed row counts. */
  onClearServerHistory?: () => Promise<{ messages: number; attachments: number }>;
}

export function buildChatSessions(
  messages: ChatMessage[],
  extraPeers: Array<{ peerId: string; peerName: string }> = [],
  activePeerId: string | null | undefined,
  activePeerName: string | null | undefined,
  t: TFunction,
): ChatSessionItem[] {
  const map = new Map<string, ChatSessionItem>();
  for (const peer of extraPeers) {
    map.set(peer.peerId, {
      peerId: peer.peerId,
      peerName: peer.peerName,
      lastAt: '',
      preview: '',
    });
  }
  for (const m of messages) {
    const peerName = m.peerUsername ?? m.peerId.slice(0, 8);
    const preview =
      m.body.trim().slice(0, 48) ||
      (m.attachments?.length ? t('chatSidebar.attachmentPreview') : '');
    const existing = map.get(m.peerId);
    if (!existing || m.sentAt >= existing.lastAt) {
      map.set(m.peerId, { peerId: m.peerId, peerName, lastAt: m.sentAt, preview });
    }
  }
  if (activePeerId && activePeerName && !map.has(activePeerId)) {
    map.set(activePeerId, {
      peerId: activePeerId,
      peerName: activePeerName,
      lastAt: '',
      preview: '',
    });
  }
  return [...map.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}

export function ChatSidebar({
  sessions,
  activePeerId,
  sessionLoggedIn,
  imConnected,
  unreadByPeer = {},
  selfPeerId = null,
  onSelectPeer,
  onStartChat,
  onDeleteChat,
  onClearServerHistory,
}: ChatSidebarProps) {
  const t = useT();
  const [username, setUsername] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  /** A delete/clear request is in flight — blocks a second one from starting. */
  const [busy, setBusy] = useState(false);

  // The self-chat is rendered as a pinned entry above the list, so keep it out of the
  // regular time-sorted sessions.
  const sorted = useMemo(
    () =>
      [...sessions]
        .filter((s) => s.peerId !== selfPeerId)
        .sort((a, b) => b.lastAt.localeCompare(a.lastAt)),
    [sessions, selfPeerId],
  );
  const selfSession = useMemo(
    () => (selfPeerId ? sessions.find((s) => s.peerId === selfPeerId) ?? null : null),
    [sessions, selfPeerId],
  );
  const selfName = t('chatSidebar.selfChat');

  async function handleStart(e: FormEvent) {
    e.preventDefault();
    if (!username.trim()) return;
    setError(null);
    setLoading(true);
    try {
      await onStartChat(username.trim());
      setUsername('');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('chatSidebar.startFailed'));
    } finally {
      setLoading(false);
    }
  }

  const withReason = (label: string, err: unknown) =>
    err instanceof Error && err.message ? `${label}: ${err.message}` : label;

  async function handleDeleteChat(peerId: string, peerName: string, isSelf: boolean) {
    if (!onDeleteChat || busy) return;
    const confirmKey = isSelf ? 'chatSidebar.deleteSelfChatConfirm' : 'chatSidebar.deleteChatConfirm';
    if (!confirm(t(confirmKey, { name: peerName }))) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await onDeleteChat(peerId);
    } catch (err) {
      setError(withReason(t('chatSidebar.deleteChatFailed'), err));
    } finally {
      setBusy(false);
    }
  }

  async function handleClearServer() {
    if (!onClearServerHistory || busy) return;
    // Deliberately two prompts: this wipes the whole account's cloud history in one go.
    if (!confirm(t('chatSidebar.clearServerConfirm'))) return;
    if (!confirm(t('chatSidebar.clearServerConfirmAgain'))) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const removed = await onClearServerHistory();
      setNotice(t('chatSidebar.clearServerDone', { messages: removed.messages, attachments: removed.attachments }));
    } catch (err) {
      setError(withReason(t('chatSidebar.clearServerFailed'), err));
    } finally {
      setBusy(false);
    }
  }

  const canDelete = sessionLoggedIn && !!onDeleteChat;
  const renderDelete = (peerId: string, peerName: string, isSelf: boolean) =>
    canDelete ? (
      <button
        type="button"
        className="fn-chat-sidebar__delete"
        title={t('chatSidebar.deleteChat')}
        aria-label={t('chatSidebar.deleteChat')}
        disabled={busy}
        onClick={() => void handleDeleteChat(peerId, peerName, isSelf)}
      >
        🗑
      </button>
    ) : null;

  return (
    <div className="fn-chat-sidebar">
      <p className="fn-unlock__hint">{t('chatSidebar.tagline')}</p>
      {!sessionLoggedIn && <p className="fn-unlock__error">{t('chatSidebar.loginRequired')}</p>}
      {sessionLoggedIn && (
        <p className={imConnected ? 'fn-unlock__hint' : 'fn-unlock__error'}>
          {imConnected ? t('chatSidebar.connected') : t('chatSidebar.disconnected')}
        </p>
      )}
      <form className="fn-chat-sidebar__start" onSubmit={handleStart}>
        <input
          placeholder={t('chatSidebar.startPlaceholder')}
          value={username}
          disabled={!sessionLoggedIn || loading}
          onChange={(e) => setUsername(e.target.value)}
        />
        <button type="submit" disabled={!sessionLoggedIn || loading || !username.trim()}>
          +
        </button>
      </form>
      {error && <p className="fn-unlock__error">{error}</p>}
      {notice && <p className="fn-unlock__hint">{notice}</p>}
      <ul className="fn-chat-sidebar__list">
        {sessionLoggedIn && selfPeerId && (
          <li className="fn-chat-sidebar__row">
            <button
              type="button"
              className={`fn-chat-sidebar__item fn-chat-sidebar__item--self${selfPeerId === activePeerId ? ' active' : ''}`}
              onClick={() => onSelectPeer(selfPeerId, selfName)}
            >
              <span className="fn-chat-sidebar__item-head">
                <span className="fn-chat-sidebar__name">📁 {selfName}</span>
                {(unreadByPeer[selfPeerId] ?? 0) > 0 ? (
                  <span className="fn-unread-badge fn-unread-badge--sidebar">
                    {unreadByPeer[selfPeerId]! > 99 ? '99+' : unreadByPeer[selfPeerId]}
                  </span>
                ) : null}
              </span>
              <span className="fn-chat-sidebar__preview">
                {selfSession?.preview || t('chatSidebar.selfChatHint')}
              </span>
              {selfSession?.lastAt ? (
                <time className="fn-chat-sidebar__time">
                  {new Date(selfSession.lastAt).toLocaleString(undefined, {
                    month: 'numeric',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </time>
              ) : null}
            </button>
            {/* Nothing to clear until the assistant thread has at least one message. */}
            {selfSession?.lastAt ? renderDelete(selfPeerId, selfName, true) : null}
          </li>
        )}
        {sorted.length === 0 ? (
          <li className="fn-chat-sidebar__empty">{t('chatSidebar.empty')}</li>
        ) : (
          sorted.map((s) => (
            <li key={s.peerId} className="fn-chat-sidebar__row">
              <button
                type="button"
                className={`fn-chat-sidebar__item${s.peerId === activePeerId ? ' active' : ''}`}
                onClick={() => onSelectPeer(s.peerId, s.peerName)}
              >
                <span className="fn-chat-sidebar__item-head">
                  <span className="fn-chat-sidebar__name">{s.peerName}</span>
                  {(unreadByPeer[s.peerId] ?? 0) > 0 ? (
                    <span className="fn-unread-badge fn-unread-badge--sidebar">
                      {unreadByPeer[s.peerId]! > 99 ? '99+' : unreadByPeer[s.peerId]}
                    </span>
                  ) : null}
                </span>
                {s.preview ? (
                  <span className="fn-chat-sidebar__preview">{s.preview}</span>
                ) : null}
                {s.lastAt ? (
                  <time className="fn-chat-sidebar__time">
                    {new Date(s.lastAt).toLocaleString(undefined, {
                      month: 'numeric',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </time>
                ) : null}
              </button>
              {renderDelete(s.peerId, s.peerName, false)}
            </li>
          ))
        )}
      </ul>
      {sessionLoggedIn && onClearServerHistory && (
        <button
          type="button"
          className="fn-chat-sidebar__clear"
          title={t('chatSidebar.clearServerHint')}
          disabled={busy}
          onClick={() => void handleClearServer()}
        >
          🗑 {t('chatSidebar.clearServer')}
        </button>
      )}
    </div>
  );
}
