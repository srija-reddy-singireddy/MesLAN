import { useCallback, useEffect, useState } from 'react';
import type { AppState, Conversation, SearchHit } from '../core/types';
import { api } from './api';
import { ConversationView } from './ConversationView';
import { Icon, type IconName } from './icons';
import { NewGroup, People, SettingsPage } from './panels';
import { Avatar, Banner, IconButton, peerOf, shortTime } from './parts';

type Page = 'chats' | 'people' | 'settings';

export function App() {
  const [state, setState] = useState<AppState>();
  const [page, setPage] = useState<Page>('chats');
  const [selected, setSelected] = useState<{ id: string; messageId?: string }>();
  const [creating, setCreating] = useState(false);

  const open = useCallback((id: string, messageId?: string) => {
    setSelected({ id, messageId });
    setPage('chats');
  }, []);
  const openPerson = (id: string) => void api.openDirect(id).then((c) => open(c));

  useEffect(() => {
    void api.state().then(setState);
    const stops = [api.onState(setState), api.onOpen(open)];
    return () => stops.forEach((stop) => stop());
  }, [open]);

  const theme = state?.settings.theme ?? 'system';
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  if (!state) return null;
  const unread = state.conversations.reduce((n, c) => n + c.unread, 0);
  const current = state.conversations.find((c) => c.id === selected?.id);
  const { away, name } = state.settings;

  const tab = (id: Page, icon: IconName, label: string, badge = 0) => (
    <button type="button" aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id)}>
      <Icon name={icon} size={24} />
      {label}
      {badge > 0 && <span className="badge" aria-label={`${badge} unread`}>{badge > 99 ? '99+' : badge}</span>}
    </button>
  );

  return (
    <div className="app">
      <nav aria-label="Main">
        {tab('chats', 'chat', 'Chat', unread)}
        {tab('people', 'people', 'People')}
        {tab('settings', 'settings', 'Settings')}
        <button
          type="button"
          className="me"
          title={away ? 'You are away. Click to be online.' : 'You are online. Click to be away.'}
          onClick={() => void api.updateSettings({ away: !away })}
        >
          <Avatar name={name} status={away ? 'away' : 'online'} />
          {away ? 'Away' : 'Online'}
        </button>
      </nav>
      <main>
        {state.networkError && (
          <Banner kind="error">
            {state.networkError} <button type="button" onClick={() => void api.retryNetwork()}>Try again</button>
          </Banner>
        )}
        {page === 'people' && <People state={state} onOpen={openPerson} />}
        {page === 'settings' && <SettingsPage state={state} />}
        {page === 'chats' && (
          <div className="chats">
            <ChatList state={state} selected={current?.id} onOpen={open} onNewGroup={() => setCreating(true)} />
            {current ? (
              <ConversationView
                key={`${current.id} ${selected?.messageId ?? ''}`}
                c={current}
                state={state}
                focusId={selected?.messageId}
                onDeleted={() => setSelected(undefined)}
              />
            ) : (
              <div className="empty">
                <Icon name="chat" size={48} />
                <h2>{state.conversations.length ? 'Choose a chat' : 'Start your first chat'}</h2>
                <button type="button" className="primary" onClick={() => setPage('people')}>See who is here</button>
              </div>
            )}
          </div>
        )}
      </main>
      {creating && (
        <NewGroup
          state={state}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            open(id);
          }}
        />
      )}
    </div>
  );
}

function ChatList({ state, selected, onOpen, onNewGroup }: { state: AppState; selected?: string; onOpen(id: string, messageId?: string): void; onNewGroup(): void }) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const word = query.trim().toLocaleLowerCase();
  useEffect(() => {
    if (!word) return setHits([]);
    const timer = setTimeout(() => void api.search(word).then(setHits), 150);
    return () => clearTimeout(timer);
  }, [word]);

  const item = (c: Conversation) => (
    <li key={c.id}>
      <button type="button" aria-current={c.id === selected ? 'true' : undefined} className={c.unread ? 'unread' : ''} onClick={() => onOpen(c.id)}>
        <Avatar name={c.title} group={c.kind === 'group'} status={c.kind === 'direct' ? (peerOf(c, state.peers)?.status ?? 'offline') : undefined} />
        <span className="who">
          <strong>{c.title}</strong>
          <small>{c.preview}</small>
        </span>
        <span className="side">
          <time>{shortTime(c.lastTime)}</time>
          {c.unread > 0 && <span className="badge" aria-label={`${c.unread} unread`}>{c.unread}</span>}
        </span>
      </button>
    </li>
  );

  return (
    <aside aria-label="Chats">
      <header>
        <h1>Chat</h1>
        <IconButton icon="plus" label="New group" onClick={onNewGroup} />
      </header>
      <input type="search" placeholder="Search chats and messages" aria-label="Search chats and messages" value={query} onChange={(e) => setQuery(e.target.value)} />
      <ul>{state.conversations.filter((c) => c.title.toLocaleLowerCase().includes(word)).map(item)}</ul>
      {word && (
        <>
          <h2>Messages</h2>
          {hits.length === 0 && <p className="hint">No messages found</p>}
          <ul>
            {hits.map(({ message: m, title }) => (
              <li key={`${m.conversationId} ${m.id}`}>
                <button type="button" onClick={() => onOpen(m.conversationId, m.id)}>
                  <span className="who">
                    <strong>{m.from === 'me' ? `You to ${title}` : title === m.fromName ? title : `${m.fromName} in ${title}`}</strong>
                    <small>{m.text || m.attachments.map((a) => a.name).join(', ')}</small>
                  </span>
                  <span className="side"><time>{shortTime(m.time)}</time></span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </aside>
  );
}
