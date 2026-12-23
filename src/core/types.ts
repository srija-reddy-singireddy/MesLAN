// Shapes shared by the messenger core and the interface.

export type DeliveryStatus = 'sending' | 'delivered' | 'read' | 'failed';

export interface Attachment {
  id: string;
  name: string;
  size: number;
  kind: 'file' | 'dir' | 'image';
  /** Where it is on this computer, once it is. */
  path?: string;
  state: 'offered' | 'downloading' | 'done' | 'failed';
  received?: number;
  error?: string;
  /** What is needed to request it from the sender. */
  fileId: number;
  mtime: number;
  attr: number;
}

export interface Message {
  id: string;
  conversationId: string;
  packetNo: number;
  /** Peer id of the sender, or 'me'. */
  from: string;
  fromName: string;
  text: string;
  time: number;
  encrypted: boolean;
  attachments: Attachment[];
  /** Per recipient, for messages sent from here. */
  delivery?: Record<string, DeliveryStatus>;
  readReceipt?: 'wanted' | 'sent';
}

export interface Conversation {
  id: string;
  kind: 'direct' | 'group';
  title: string;
  /** Everyone else in the conversation, by peer id. */
  members: string[];
  /** Names for members who are not online. */
  names: Record<string, string>;
  unread: number;
  lastTime: number;
  preview: string;
}

export interface Settings {
  name: string;
  group: string;
  away: boolean;
  downloadDir: string;
  extraAddresses: string[];
  theme: 'system' | 'light' | 'dark';
  notifications: boolean;
  readReceipts: boolean;
}

export interface PeerInfo {
  id: string;
  name: string;
  group: string;
  host: string;
  address: string;
  status: 'online' | 'away' | 'offline';
  security: 'encrypted' | 'none' | 'changed';
  isMeslan: boolean;
}

export interface AppState {
  me: { id: string; fingerprint: string; version: string };
  /** Set when the network could not be opened. */
  networkError?: string;
  peers: PeerInfo[];
  conversations: Conversation[];
  settings: Settings;
}

export interface SearchHit {
  message: Message;
  title: string;
}
