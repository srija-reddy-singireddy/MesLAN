import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { hostname, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, protocol, safeStorage, session, shell, Tray,
} from 'electron';
import { generatePrivateKey, loadPrivateKey, type OwnKey } from '../core/crypto';
import { Messenger } from '../core/messenger';
import type { Settings } from '../core/types';

// A second copy with its own folder and port helps when developing and testing.
const dataDirSwitch = app.commandLine.getSwitchValue('data-dir');
if (dataDirSwitch) app.setPath('userData', resolve(dataDirSwitch));
const port = Number(app.commandLine.getSwitchValue('port')) || undefined;

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let messenger: Messenger;
let quitting = false;

protocol.registerSchemesAsPrivileged([{ scheme: 'meslan-image', privileges: { secure: true } }]);

/** The private key, protected by the system's own secret storage where there is one. */
function loadOwnKey(dir: string): OwnKey {
  const sealedPath = join(dir, 'identity.bin');
  const plainPath = join(dir, 'identity.pem');
  if (existsSync(sealedPath)) return loadPrivateKey(safeStorage.decryptString(readFileSync(sealedPath)));
  if (existsSync(plainPath)) return loadPrivateKey(readFileSync(plainPath, 'utf8'));
  const pem = generatePrivateKey();
  const canSeal =
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
  if (canSeal) writeFileSync(sealedPath, safeStorage.encryptString(pem), { mode: 0o600 });
  else writeFileSync(plainPath, pem, { mode: 0o600 });
  return loadPrivateKey(pem);
}

function showWindow(): void {
  if (!window) return createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 720,
    minHeight: 480,
    title: 'MesLAN',
    icon: join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  // The window only ever shows the bundled page, so links must not replace it.
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.session.setPermissionRequestHandler((_, __, allow) => allow(false));
  window.on('close', (event) => {
    // Keep receiving messages in the background, if there is a way back.
    if (quitting || !tray || process.platform === 'linux') return;
    event.preventDefault();
    window?.hide();
  });
  window.on('closed', () => (window = null));
  void window.loadFile(join(__dirname, 'renderer', 'index.html'));
}

function createTray(): void {
  try {
    tray = new Tray(nativeImage.createFromPath(join(__dirname, 'icon.png')).resize({ width: 18, height: 18 }));
  } catch {
    return; // Some Linux desktops have no tray.
  }
  tray.setToolTip('MesLAN');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open MesLAN', click: showWindow },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]),
  );
  tray.on('click', showWindow);
}

function attachmentPath(conversationId: string, messageId: string, attachmentId: string) {
  return messenger.store.get(conversationId, messageId)?.attachments.find((a) => a.id === attachmentId);
}

async function choose(properties: ('openFile' | 'openDirectory' | 'multiSelections')[]): Promise<string[]> {
  if (!window) return [];
  return (await dialog.showOpenDialog(window, { properties })).filePaths;
}

function readSettings(input: Partial<Settings>): Partial<Settings> {
  const out: Partial<Settings> = {};
  for (const key of ['name', 'group'] as const) if (typeof input[key] === 'string') out[key] = input[key];
  for (const key of ['away', 'notifications', 'readReceipts'] as const) {
    if (typeof input[key] === 'boolean') out[key] = input[key];
  }
  if (input.theme && ['system', 'light', 'dark'].includes(input.theme)) out.theme = input.theme;
  if (Array.isArray(input.extraAddresses)) out.extraAddresses = input.extraAddresses.map(String).slice(0, 100);
  return out;
}

/** What the page may call. Anything not listed here is refused. */
function handlers(m: Messenger): Record<string, (...args: never[]) => unknown> {
  return {
    state: () => m.state(),
    messages: (id: string) => m.messages(id),
    search: (query: string) => m.search(query),
    refresh: () => m.refresh(),
    retryNetwork: () => m.retryNetwork(),
    trust: (id: string) => m.trust(id),
    updateSettings: (change: Partial<Settings>) => m.updateSettings(readSettings(change)),
    openDirect: (id: string) => m.openDirect(id),
    createGroup: (title: string, members: string[]) => m.createGroup(title, members),
    deleteConversation: (id: string) => m.deleteConversation(id),
    markRead: (id: string) => m.markRead(id),
    send: async (id: string, text: string, paths: string[], images: Uint8Array[]) => {
      await m.send(id, text, paths, images);
    },
    resend: (conversationId: string, messageId: string) => m.resend(conversationId, messageId),
    download: (c: string, message: string, a: string) => m.download(c, message, a),
    cancelDownload: (id: string) => m.cancelDownload(id),
    chooseFiles: () => choose(['openFile', 'multiSelections']),
    chooseFolder: () => choose(['openDirectory', 'multiSelections']),
    chooseDownloadDir: async () => {
      const [dir] = await choose(['openDirectory']);
      if (dir) m.updateSettings({ downloadDir: dir });
    },
    // Files are shown in their folder, never opened, since anyone could have sent them.
    showInFolder: (c: string, message: string, a: string) => {
      const path = attachmentPath(c, message, a)?.path;
      if (path) shell.showItemInFolder(path);
    },
    openLink: async (url: string) => {
      if (['http:', 'https:'].includes(new URL(url).protocol)) await shell.openExternal(url);
    },
  };
}

const IMAGE_TYPES: [string, string][] = [
  ['89504e47', 'image/png'],
  ['ffd8ff', 'image/jpeg'],
  ['47494638', 'image/gif'],
  ['424d', 'image/bmp'],
];

/** Serve pictures from chats, and nothing else, to the page. */
async function serveImage(request: Request): Promise<Response> {
  const [c, m, a] = new URL(request.url).pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const attachment = attachmentPath(c ?? '', m ?? '', a ?? '');
  if (attachment?.kind !== 'image' || !attachment.path) return new Response(null, { status: 404 });
  const data = await readFile(attachment.path);
  const start = data.subarray(0, 4).toString('hex');
  const type = IMAGE_TYPES.find(([magic]) => start.startsWith(magic))?.[1];
  if (!type) return new Response(null, { status: 415 });
  return new Response(data, { headers: { 'content-type': type, 'x-content-type-options': 'nosniff' } });
}

async function start(): Promise<void> {
  const dataDir = app.getPath('userData');
  messenger = new Messenger({
    dataDir: join(dataDir, 'messenger'),
    downloadDir: join(app.getPath('downloads'), 'MesLAN'),
    user: userInfo().username,
    host: hostname(),
    key: loadOwnKey(dataDir),
    version: app.getVersion(),
    port,
  });

  let scheduled = false;
  messenger.on('state', () => {
    // Many changes can happen at once; one update covers them all.
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      const state = messenger.state();
      window?.webContents.send('state', state);
      app.setBadgeCount(state.conversations.reduce((n, c) => n + c.unread, 0));
    });
  });
  messenger.on('message', (m) => window?.webContents.send('message', m));
  messenger.on('arrived', (m, c) => {
    if (window?.isFocused() || !messenger.state().settings.notifications || !Notification.isSupported()) return;
    const title = c.kind === 'group' ? `${m.fromName} in ${c.title}` : m.fromName;
    const notification = new Notification({ title, body: c.preview, icon: join(__dirname, 'icon.png') });
    notification.on('click', () => {
      showWindow();
      window?.webContents.send('open', c.id);
    });
    notification.show();
    window?.flashFrame(true);
  });

  const allowed = handlers(messenger);
  ipcMain.handle('call', (event, name: string, ...args: unknown[]) => {
    if (event.sender !== window?.webContents || !Object.hasOwn(allowed, name)) throw new Error('Not allowed');
    return allowed[name]!(...(args as never[]));
  });
  protocol.handle('meslan-image', serveImage);

  // Nothing may be fetched from the internet, and spell checking would download dictionaries.
  session.defaultSession.setSpellCheckerLanguages([]);
  session.defaultSession.setSpellCheckerEnabled(false);
  session.defaultSession.setSpellCheckerDictionaryDownloadURL('meslan-image://none/');

  await messenger.start();
  createTray();
  createWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', () => (quitting = true));
  let stopped = false;
  app.on('will-quit', (event) => {
    if (stopped || !messenger) return;
    // Tell everyone we are leaving before the network closes.
    event.preventDefault();
    stopped = true;
    void messenger.stop().finally(() => app.exit());
  });
  app
    .whenReady()
    .then(start)
    .catch((error: Error) => {
      dialog.showErrorBox('MesLAN could not start', error.message);
      app.exit(1);
    });
}
