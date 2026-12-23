import type { ReactNode } from 'react';
import type { Conversation, PeerInfo } from '../core/types';
import { Icon, type IconName } from './icons';

export function hueOf(text: string): number {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.codePointAt(0)!) % 360;
  return h;
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  const first = [...(words[0] ?? '?')][0] ?? '?';
  const last = words.length > 1 ? ([...words.at(-1)!][0] ?? '') : '';
  return (first + last).toLocaleUpperCase();
}

const STATUS_TEXT = { online: 'Online', away: 'Away', offline: 'Offline' };
export const statusText = (p: PeerInfo | undefined) => STATUS_TEXT[p?.status ?? 'offline'];

export function Avatar({ name, status, group }: { name: string; status?: PeerInfo['status']; group?: boolean }) {
  return (
    <span className={group ? 'avatar group' : 'avatar'} data-hue={Math.floor(hueOf(name) / 45)} aria-hidden="true">
      {group ? <Icon name="people" /> : initials(name)}
      {status && <span className={`dot ${status}`} />}
    </span>
  );
}

export function IconButton(p: { icon: IconName; label: string; onClick(): void; disabled?: boolean; active?: boolean }) {
  return (
    <button type="button" className="icon-button" title={p.label} aria-label={p.label} aria-pressed={p.active} disabled={p.disabled} onClick={p.onClick}>
      <Icon name={p.icon} />
    </button>
  );
}

export const Banner = ({ children, kind = 'warning' }: { children: ReactNode; kind?: 'warning' | 'error' }) => (
  <div className={`banner ${kind}`} role="alert">
    <Icon name="warning" />
    <div>{children}</div>
  </div>
);

export function sizeText(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = bytes;
  while (n >= 1000 && i < units.length - 1) (n /= 1000), i++;
  return `${i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
export const timeText = (time: number) => new Date(time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function dayText(time: number): string {
  const d = new Date(time);
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, now)) return 'Today';
  if (sameDay(d, yesterday)) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

export function shortTime(time: number): string {
  if (!time) return '';
  return sameDay(new Date(time), new Date())
    ? timeText(time)
    : new Date(time).toLocaleDateString([], { day: 'numeric', month: 'short' });
}

export const peerOf = (c: Conversation, peers: PeerInfo[]) =>
  c.kind === 'direct' ? peers.find((p) => p.id === c.id) : undefined;
