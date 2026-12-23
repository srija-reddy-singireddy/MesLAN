import { useEffect, useRef, useState } from 'react';
import type { AppState, PeerInfo, Settings } from '../core/types';
import { api, errorText } from './api';
import { Icon } from './icons';
import { Avatar, IconButton, statusText } from './parts';

export function People({ state, onOpen }: { state: AppState; onOpen(id: string): void }) {
  const [filter, setFilter] = useState('');
  const word = filter.trim().toLocaleLowerCase();
  const people = state.peers.filter((p) => `${p.name} ${p.group} ${p.host}`.toLocaleLowerCase().includes(word));
  const groups = Map.groupBy(people, (p) => p.group || 'Everyone');
  return (
    <section className="page" aria-label="People">
      <header>
        <h1>People</h1>
        <IconButton icon="refresh" label="Look for people again" onClick={() => void api.refresh()} />
      </header>
      <input type="search" placeholder="Find a person" aria-label="Find a person" value={filter} onChange={(e) => setFilter(e.target.value)} />
      {state.peers.length === 0 && (
        <div className="empty">
          <Icon name="people" size={48} />
          <h2>Nobody here yet</h2>
          <p>
            People running MesLAN or IP Messenger on the same network appear here by themselves. If someone is
            missing, check that your firewall allows MesLAN on private networks, or add their address in Settings.
          </p>
        </div>
      )}
      {[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([group, members]) => (
        <div key={group}>
          <h2>{group}</h2>
          <ul className="people">
            {members.map((p) => <Person key={p.id} p={p} onOpen={onOpen} />)}
          </ul>
        </div>
      ))}
    </section>
  );
}

function Person({ p, onOpen }: { p: PeerInfo; onOpen(id: string): void }) {
  return (
    <li>
      <button type="button" onClick={() => onOpen(p.id)}>
        <Avatar name={p.name} status={p.status} />
        <span className="who">
          <strong>{p.name}</strong>
          <small>{statusText(p)} · {p.host}</small>
        </span>
        {p.security === 'changed' && <span className="tag danger">Different key</span>}
        {p.security === 'none' && <span className="tag">Not encrypted</span>}
      </button>
    </li>
  );
}

export function NewGroup({ state, onClose, onCreated }: { state: AppState; onClose(): void; onCreated(id: string): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [error, setError] = useState('');
  useEffect(() => dialog.current?.showModal(), []);
  const people = state.peers.filter((p) => p.status !== 'offline' && p.security !== 'changed');
  return (
    <dialog ref={dialog} onClose={onClose} aria-label="New group">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          api.createGroup(name, chosen).then(onCreated, (x) => setError(errorText(x)));
        }}
      >
        <h1>New group</h1>
        <label>
          Group name
          <input autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <fieldset>
          <legend>People</legend>
          {people.length === 0 && <p className="hint">Nobody else is online right now.</p>}
          {people.map((p) => (
            <label key={p.id} className="check">
              <input
                type="checkbox"
                checked={chosen.includes(p.id)}
                onChange={(e) => setChosen(e.target.checked ? [...chosen, p.id] : chosen.filter((x) => x !== p.id))}
              />
              <Avatar name={p.name} /> {p.name}
              {!p.isMeslan && <small>gets messages outside the group</small>}
            </label>
          ))}
        </fieldset>
        {error && <p className="error" role="alert">{error}</p>}
        <footer>
          <button type="button" onClick={() => dialog.current?.close()}>Cancel</button>
          <button type="submit" className="primary" disabled={!name.trim() || chosen.length === 0}>Create group</button>
        </footer>
      </form>
    </dialog>
  );
}

export function SettingsPage({ state }: { state: AppState }) {
  const s = state.settings;
  const [name, setName] = useState(s.name);
  const [group, setGroup] = useState(s.group);
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  const save = (change: Partial<Settings>) =>
    api.updateSettings(change).then(
      () => (setError(''), true),
      (e) => (setError(errorText(e)), false),
    );
  const toggle = (key: 'notifications' | 'readReceipts', label: string) => (
    <label className="check">
      <input type="checkbox" checked={s[key]} onChange={(e) => void save({ [key]: e.target.checked })} /> {label}
    </label>
  );
  return (
    <section className="page settings" aria-label="Settings">
      <header><h1>Settings</h1></header>

      <h2>You</h2>
      <label>
        Name
        <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} onBlur={() => name !== s.name && void save({ name })} />
      </label>
      <label>
        Team or department
        <input value={group} maxLength={60} placeholder="Optional" onChange={(e) => setGroup(e.target.value)} onBlur={() => group !== s.group && void save({ group })} />
      </label>

      <h2>App</h2>
      <label>
        Theme
        <select value={s.theme} onChange={(e) => void save({ theme: e.target.value as Settings['theme'] })}>
          <option value="system">Same as this computer</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </label>
      {toggle('notifications', 'Show a notification for new messages')}
      {toggle('readReceipts', 'Let people see when I have read their messages')}
      <label>
        Downloads are saved in
        <span className="row">
          <output>{s.downloadDir}</output>
          <button type="button" onClick={() => void api.chooseDownloadDir()}>Change</button>
        </span>
      </label>

      <h2>Network</h2>
      <p className="hint">
        People on the same network are found by themselves. For someone on another part of a large network, add
        their IP address.
      </p>
      <ul className="addresses">
        {s.extraAddresses.map((a) => (
          <li key={a}>
            {a}
            <IconButton icon="close" label={`Remove ${a}`} onClick={() => void save({ extraAddresses: s.extraAddresses.filter((x) => x !== a) })} />
          </li>
        ))}
      </ul>
      <form
        className="row"
        onSubmit={async (e) => {
          e.preventDefault();
          const next = [...new Set([...s.extraAddresses, address.trim()])];
          if (address.trim() && (await save({ extraAddresses: next }))) setAddress('');
        }}
      >
        <input aria-label="IP address" placeholder="192.168.1.20" value={address} onChange={(e) => setAddress(e.target.value)} />
        <button type="submit">Add</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}

      <h2>Security</h2>
      <p>
        Your key fingerprint is <code>{state.me.fingerprint.match(/.{4}/g)!.join(' ')}</code>
      </p>
      <p className="hint">
        Messages are encrypted on the network. Names, online status and the fact that you are chatting are not
        hidden. Chats saved on this computer are not encrypted.
      </p>
      <p className="hint">MesLAN {state.me.version}</p>
    </section>
  );
}
