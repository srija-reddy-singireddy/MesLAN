import type { AppState, Message, SearchHit, Settings } from './types';

/** Everything the interface may ask the rest of the app to do. */
export interface Api {
  state(): Promise<AppState>;
  messages(conversationId: string): Promise<Message[]>;
  search(query: string): Promise<SearchHit[]>;
  refresh(): Promise<void>;
  retryNetwork(): Promise<void>;
  trust(peerId: string): Promise<void>;
  updateSettings(change: Partial<Settings>): Promise<void>;
  openDirect(peerId: string): Promise<string>;
  createGroup(title: string, members: string[]): Promise<string>;
  deleteConversation(id: string): Promise<void>;
  markRead(id: string): Promise<void>;
  send(conversationId: string, text: string, paths: string[], images: Uint8Array[]): Promise<void>;
  resend(conversationId: string, messageId: string): Promise<void>;
  download(conversationId: string, messageId: string, attachmentId: string): Promise<void>;
  cancelDownload(attachmentId: string): Promise<void>;
  chooseFiles(): Promise<string[]>;
  chooseFolder(): Promise<string[]>;
  chooseDownloadDir(): Promise<void>;
  showInFolder(conversationId: string, messageId: string, attachmentId: string): Promise<void>;
  openLink(url: string): Promise<void>;
  pathOf(file: File): string;
  onState(listener: (state: AppState) => void): () => void;
  onMessage(listener: (message: Message) => void): () => void;
  /** The user clicked a notification for this conversation. */
  onOpen(listener: (conversationId: string) => void): () => void;
}
