import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AppState, Attachment, Conversation, Message } from '../core/types';
import { api } from './api';
import { Composer } from './Composer';
import { Icon } from './icons';
import { Avatar, Banner, dayText, IconButton, peerOf, sizeText, statusText, timeText } from './parts';

function withLinks(text: string): ReactNode[] {
  return text.split(/(https?:\/\/[^\s<>"]*[^\s<>"'.,;:!?)\]}])/g).map((part, i) =>
    i % 2 === 0 ? part : (
      <a key={i} href={part} onClick={(e) => (e.preventDefault(), void api.openLink(part))}>{part}</a>
    ),
  );
}

function AttachmentView({ m, a }: { m: Message; a: Attachment }) {
  const download = () => void api.download(m.conversationId, m.id, a.id);
  if (a.kind === 'image' && a.state === 'done') {
    const src = `meslan-image://chat/${[m.conversationId, m.id, a.id].map(encodeURIComponent).join('/')}`;
    return <img className="picture" src={src} alt={`Picture from ${m.from === 'me' ? 'you' : m.fromName}`} />;
  }
  const percent = a.size > 0 ? Math.min(100, Math.round(((a.received ?? 0) / a.size) * 100)) : 0;
  return (
    <div className="attachment">
      <Icon name={a.kind === 'dir' ? 'folder' : 'file'} size={26} />
      <div>
        <strong title={a.name}>{a.name}</strong>
        <small>
          {a.state === 'downloading' ? (a.size > 0 ? `${percent}% of ${sizeText(a.size)}` : sizeText(a.received ?? 0)) : a.size > 0 || a.kind === 'file' ? sizeText(a.size) : 'Folder'}
          {a.state === 'failed' && ` · ${a.error ?? 'Not finished'}`}
        </small>
        {a.state === 'downloading' && <progress max={100} value={a.size > 0 ? percent : undefined} aria-label={`Downloading ${a.name}`} />}
      </div>
      {a.state === 'downloading' && <button type="button" onClick={() => void api.cancelDownload(a.id)}>Cancel</button>}
      {a.state === 'offered' && <button type="button" onClick={download}>Download</button>}
      {a.state === 'failed' && <button type="button" onClick={download}>Try again</button>}
      {a.state === 'done' && (
        <button type="button" onClick={() => void api.showInFolder(m.conversationId, m.id, a.id)}>Show</button>
      )}
    </div>
  );
}

function Delivery({ m, c }: { m: Message; c: Conversation }) {
  const all = Object.entries(m.delivery ?? {});
  const failed = all.filter(([, s]) => s === 'failed').map(([id]) => c.names[id] ?? id);
  if (failed.length > 0) {
    return (
      <span className="delivery failed">
        {c.kind === 'group' ? `Not delivered to ${failed.join(', ')}` : 'Not delivered'}{' '}
        <button type="button" className="link" onClick={() => void api.resend(c.id, m.id)}>Try again</button>
      </span>
    );
  }
  const count = (s: string) => all.filter(([, x]) => x === s).length;
  const label = count('sending') ? 'Sending' : count('read') === all.length ? 'Seen' : count('read') ? `Seen by ${count('read')} of ${all.length}` : 'Delivered';
  const icon = count('sending') ? 'clock' : count('read') === all.length ? 'read' : 'sent';
  return (
    <span className={`delivery ${icon}`} title={label} role="img" aria-label={label}>
      <Icon name={icon} size={15} />
    </span>
  );
}

export function ConversationView({ c, state, focusId, onDeleted }: { c: Conversation; state: AppState; focusId?: string; onDeleted(): void }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [shown, setShown] = useState(100);
  const list = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);

  useEffect(() => {
    let live = true;
    void api.messages(c.id).then((m) => {
      if (!live) return;
      const found = focusId ? m.findIndex((x) => x.id === focusId) : -1;
      if (found >= 0) setShown((n) => Math.max(n, m.length - found + 20));
      setMessages(m);
    });
    const stop = api.onMessage((m) => {
      if (m.conversationId !== c.id) return;
      setMessages((old) => {
        const i = old.findIndex((x) => x.id === m.id);
        return i < 0 ? [...old, m] : old.with(i, m);
      });
    });
    return () => {
      live = false;
      stop();
    };
  }, [c.id, focusId]);

  useEffect(() => {
    const markRead = () => {
      if (c.unread > 0 && document.hasFocus()) void api.markRead(c.id);
    };
    markRead();
    window.addEventListener('focus', markRead);
    return () => window.removeEventListener('focus', markRead);
  }, [c.id, c.unread]);

  const visible = messages.slice(-shown);
  const focusLoaded = !!focusId && visible.some((m) => m.id === focusId);
  useLayoutEffect(() => {
    if (focusLoaded) {
      atEnd.current = false;
      document.getElementById(focusId!)?.scrollIntoView({ block: 'center' });
    }
  }, [focusLoaded, focusId]);
  useLayoutEffect(() => {
    if (atEnd.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [messages]);

  const peer = peerOf(c, state.peers);
  const online = c.members.filter((id) => state.peers.some((p) => p.id === id && p.status !== 'offline')).length;
  const plain = c.members.filter((id) => state.peers.find((p) => p.id === id)?.security === 'none');
  const changed = peer?.security === 'changed';

  return (
    <section className="conversation" aria-label={`Chat with ${c.title}`}>
      <header>
        <Avatar name={c.title} group={c.kind === 'group'} status={c.kind === 'direct' ? (peer?.status ?? 'offline') : undefined} />
        <div className="title">
          <h1>{c.title}</h1>
          <small title={c.kind === 'group' ? Object.values(c.names).join(', ') : peer ? `${peer.host} · ${peer.address}` : undefined}>
            {c.kind === 'group' ? `${c.members.length + 1} people · ${online + 1} online` : [statusText(peer), peer?.group].filter(Boolean).join(' · ')}
          </small>
        </div>
        {plain.length > 0 ? (
          <span className="security open" title="IP Messenger versions without encryption send readable text over the network.">
            <Icon name="unlock" size={15} /> Not encrypted
          </span>
        ) : (peer && !changed) || c.kind === 'group' ? (
          <span className="security" title="Only you and the receiver can read these messages.">
            <Icon name="lock" size={15} /> Encrypted
          </span>
        ) : null}
        <IconButton
          icon="trash"
          label="Delete chat"
          onClick={() => {
            if (!confirm(`Delete the chat "${c.title}" from this computer? Other people keep their copies.`)) return;
            void api.deleteConversation(c.id).then(onDeleted);
          }}
        />
      </header>

      {changed && (
        <Banner>
          <strong>This may not be who you think.</strong> Someone is using the name and computer you know as{' '}
          {c.title}, but their security key is different. That happens after a reinstall, or when someone is
          pretending. Ask them in person before you continue.{' '}
          <button
            type="button"
            onClick={() => void api.trust(c.id).then(() => api.openDirect(c.id.split('#')[0]!)).then(onDeleted)}
          >
            I checked, trust the new key
          </button>
        </Banner>
      )}
      {plain.length > 0 && (
        <Banner>
          {c.kind === 'group' ? plain.map((id) => c.names[id] ?? id).join(', ') : c.title} uses an app without
          encryption. Others on this network could read what you send.
        </Banner>
      )}

      <div
        className="messages"
        ref={list}
        role="log"
        aria-label="Messages"
        onScroll={(e) => {
          const el = e.currentTarget;
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {messages.length > shown && (
          <button type="button" className="older" onClick={() => setShown(shown + 200)}>Show older messages</button>
        )}
        {messages.length === 0 && <p className="hint">Say hello to {c.kind === 'group' ? 'the group' : c.title}.</p>}
        {visible.map((m, i) => {
          const before = visible[i - 1];
          const newDay = !before || dayText(before.time) !== dayText(m.time);
          const first = newDay || before.from !== m.from || m.time - before.time > 5 * 60_000;
          const mine = m.from === 'me';
          return (
            <div key={m.id}>
              {newDay && <div className="day"><span>{dayText(m.time)}</span></div>}
              <article id={m.id} className={`${mine ? 'mine' : 'theirs'}${first ? ' first' : ''}${m.id === focusId ? ' focus' : ''}`}>
                {!mine && (first ? <Avatar name={m.fromName} /> : <span className="avatar-space" />)}
                <div className="bubble-column">
                  {first && (
                    <div className="meta">
                      {!mine && <strong>{m.fromName}</strong>} <time>{timeText(m.time)}</time>
                    </div>
                  )}
                  <div className="bubble-row">
                    <div className="bubble">
                      {m.text && <p>{withLinks(m.text)}</p>}
                      {m.attachments.map((a) => <AttachmentView key={a.id} m={m} a={a} />)}
                    </div>
                    {mine && <Delivery m={m} c={c} />}
                  </div>
                </div>
              </article>
            </div>
          );
        })}
      </div>

      <Composer
        key={c.id}
        conversationId={c.id}
        disabled={changed}
        placeholder={changed ? 'Confirm who this is first' : `Message ${c.title}`}
      />
    </section>
  );
}
