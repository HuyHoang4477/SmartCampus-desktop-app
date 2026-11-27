import path from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  safeStorage,
  session,
  shell,
} from 'electron';
import { ConfigManager } from './config';
import { registerCsvDownloadHandler } from './downloads';
import { LoopbackProxyServer } from './proxy';
import {
  AlertDeduplicator,
  createProductionApiGuard,
  SecureSessionVault,
} from './security';
import { configureAppIdentity, DesktopTrayController } from './tray';

// Enable WebGL2 / hardware acceleration flags for Three.js 3D Digital Twin
if (process.argv.includes('--smoke-test')) {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('no-zygote');
  const customDataArg = process.argv.find((a) => a.startsWith('--smartcampus-userdata='));
  if (customDataArg) {
    const dir = customDataArg.slice('--smartcampus-userdata='.length);
    app.setPath('userData', dir);
    app.commandLine.appendSwitch('user-data-dir', dir);
  }
} else {
  app.commandLine.appendSwitch('enable-webgl');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
}

let mainWindow: BrowserWindow | null = null;
let configManager: ConfigManager | null = null;
let sessionVault: SecureSessionVault | null = null;
let proxyServer: LoopbackProxyServer | null = null;
let trayController: DesktopTrayController | null = null;
let isQuitting = false;

function isDevMode(): boolean {
  return process.argv.includes('--dev') || process.env.ELECTRON_START_DEV === '1';
}

function isSmokeTestMode(): boolean {
  return process.argv.includes('--smoke-test');
}

function registerIpcHandlers(cfg: ConfigManager, vault: SecureSessionVault): void {
  ipcMain.on('smartcampus:bootstrap-sync', (event) => {
    const c = cfg.get();
    const stored = vault.loadSession();
    event.returnValue = {
      apiUrl: c.apiUrl,
      wsUrl: c.wsUrl,
      appEnv: c.appEnv,
      vaultToken: stored?.token ?? null,
      vaultUserJson: stored?.userJson ?? null,
    };
  });

  ipcMain.on(
    'smartcampus:sync-vault',
    (_event, payload: { token: string | null; userJson: string | null }) => {
      vault.saveSession(payload?.token ?? null, payload?.userJson ?? null);
    },
  );

  ipcMain.on('smartcampus:clear-vault', () => {
    vault.clearSession();
    void session.defaultSession.clearStorageData({ storages: ['cookies'] });
  });

  ipcMain.handle('smartcampus:get-config', () => {
    const c = cfg.get();
    return {
      apiUrl: c.apiUrl,
      wsUrl: c.wsUrl,
      appEnv: c.appEnv,
      proxyOrigin: proxyServer ? proxyServer.origin : null,
    };
  });

  ipcMain.handle('smartcampus:set-server-url', (_event, nextApiUrl: string) => {
    const updated = cfg.update({ apiUrl: nextApiUrl });
    trayController?.refreshMenu();
    return { apiUrl: updated.apiUrl, wsUrl: updated.wsUrl, appEnv: updated.appEnv };
  });

  ipcMain.handle('smartcampus:check-health', async () => {
    const { apiUrl } = cfg.get();
    try {
      const resp = await fetch(`${apiUrl}/api/system/health`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!resp.ok) {
        return null;
      }
      return (await resp.json()) as Record<string, unknown>;
    } catch {
      return null;
    }
  });
}

async function createMainWindow(targetUrl: string): Promise<BrowserWindow> {
  const preloadPath = path.join(__dirname, 'preload.js');
  const iconPath = path.resolve(
    __dirname,
    process.platform === 'win32' ? '../../assets/icon.ico' : '../../assets/icon.png',
  );
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1180,
    minHeight: 720,
    show: !isSmokeTestMode(),
    icon: iconPath,
    title: 'SmartCampus BMS · 3D Digital Twin & AI Operations',
    backgroundColor: '#101927',
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webgl: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Hide to System Tray on close unless explicitly quitting (or running smoke test)
  win.on('close', (event) => {
    if (!isQuitting && !isSmokeTestMode() && trayController) {
      event.preventDefault();
      win.hide();
    }
  });

  await win.loadURL(targetUrl);
  return win;
}

async function resolveEntryUrl(
  cfg: ConfigManager,
  alertDeduplicator: AlertDeduplicator,
): Promise<string> {
  if (isDevMode()) {
    return cfg.get().devServerUrl;
  }
  if (!proxyServer) {
    const staticDir = path.resolve(__dirname, '../../dist-renderer');
    proxyServer = new LoopbackProxyServer(cfg, staticDir, {
      beforeApiRequest: createProductionApiGuard(cfg),
      onServerWsMessage: (wsMsg) => {
        const alert = alertDeduplicator.evaluate(wsMsg);
        if (alert) {
          trayController?.notifyAlert(alert);
        }
      },
    });
    await proxyServer.start(0);
  }
  return proxyServer.origin;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

async function clearRendererAuthAndReload(): Promise<void> {
  await session.defaultSession.clearStorageData({
    storages: ['localstorage', 'cookies'],
  });
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.reload();
  }
}

async function bootstrap(): Promise<void> {
  configureAppIdentity();
  await app.whenReady();

  const userDataDir = app.getPath('userData');
  configManager = new ConfigManager(userDataDir);
  sessionVault = new SecureSessionVault(userDataDir, safeStorage);
  const alertDeduplicator = new AlertDeduplicator(5000);

  registerIpcHandlers(configManager, sessionVault);
  registerCsvDownloadHandler(
    () => mainWindow,
    session.defaultSession,
    dialog,
    shell,
    {
      downloadsDir: app.getPath('downloads'),
      isHeadlessSmoke: isSmokeTestMode(),
      onSaved: (savedPath) => {
        trayController?.notifyAlert({
          dedupeKey: `csv:${savedPath}`,
          title: 'Đã xuất Báo cáo Kiểm toán CSV',
          body: savedPath,
          severity: 'info',
        });
      },
    },
  );

  if (!isSmokeTestMode()) {
    trayController = new DesktopTrayController({
      configManager,
      vault: sessionVault,
      getWindow: () => mainWindow,
      onShowWindow: () => showMainWindow(),
      onClearRendererStorage: () => clearRendererAuthAndReload(),
      onQuit: () => {
        isQuitting = true;
        app.quit();
      },
    });
    trayController.init();
  }

  const entryUrl = await resolveEntryUrl(configManager, alertDeduplicator);
  mainWindow = await createMainWindow(entryUrl);

  if (isSmokeTestMode()) {
    let rootHtmlLen = 0;
    for (let attempt = 0; attempt < 30; attempt++) {
      rootHtmlLen = Number(
        await mainWindow.webContents.executeJavaScript(
          'document.getElementById("root")?.innerHTML?.length ?? 0',
        ),
      );
      if (rootHtmlLen > 100) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const title = mainWindow.webContents.getTitle();
    console.log(
      JSON.stringify({
        smoke: 'ok',
        title,
        entryUrl,
        renderedChars: rootHtmlLen,
      }),
    );
    isQuitting = true;
    app.quit();
    return;
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && configManager) {
      void resolveEntryUrl(configManager, alertDeduplicator)
        .then((url) => createMainWindow(url))
        .then((w) => {
          mainWindow = w;
        });
    } else {
      showMainWindow();
    }
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  trayController?.destroy();
  if (proxyServer) {
    void proxyServer.stop();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && (isQuitting || !trayController)) {
    app.quit();
  }
});

void bootstrap();
