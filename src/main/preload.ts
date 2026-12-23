import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { Api } from '../core/api';

const call = (name: string) => (...args: unknown[]) => ipcRenderer.invoke('call', name, ...args);
const listen = <T>(channel: string, listener: (value: T) => void) => {
  const handler = (_: unknown, value: T) => listener(value);
  ipcRenderer.on(channel, handler as never);
  return () => void ipcRenderer.off(channel, handler as never);
};

const api: Api = {
  state: call('state'),
  messages: call('messages'),
  search: call('search'),
  refresh: call('refresh'),
  retryNetwork: call('retryNetwork'),
  trust: call('trust'),
  updateSettings: call('updateSettings'),
  openDirect: call('openDirect'),
  createGroup: call('createGroup'),
  deleteConversation: call('deleteConversation'),
  markRead: call('markRead'),
  send: call('send'),
  resend: call('resend'),
  download: call('download'),
  cancelDownload: call('cancelDownload'),
  chooseFiles: call('chooseFiles'),
  chooseFolder: call('chooseFolder'),
  chooseDownloadDir: call('chooseDownloadDir'),
  showInFolder: call('showInFolder'),
  openLink: call('openLink'),
  pathOf: (file) => webUtils.getPathForFile(file),
  onState: (f) => listen('state', f),
  onMessage: (f) => listen('message', f),
  onOpen: (f) => listen('open', f),
};

contextBridge.exposeInMainWorld('meslan', api);
