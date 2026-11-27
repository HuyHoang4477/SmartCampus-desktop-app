import { contextBridge, ipcRenderer, webFrame } from 'electron';

const TOKEN_KEY = 'smartcampus_jwt_token';
const USER_KEY = 'smartcampus_user_profile';

export interface DesktopBootstrapPayload {
  apiUrl: string;
  wsUrl: string;
  appEnv: 'development' | 'production';
  vaultToken: string | null;
  vaultUserJson: string | null;
}

// 1. Synchronously hydrate localStorage from encrypted DPAPI Vault BEFORE React bundle runs
try {
  const boot = ipcRenderer.sendSync('smartcampus:bootstrap-sync') as DesktopBootstrapPayload | null;
  if (boot) {
    if (!window.localStorage.getItem(TOKEN_KEY) && boot.vaultToken) {
      window.localStorage.setItem(TOKEN_KEY, boot.vaultToken);
    }
    if (!window.localStorage.getItem(USER_KEY) && boot.vaultUserJson) {
      window.localStorage.setItem(USER_KEY, boot.vaultUserJson);
    }

    // Install main-world Storage sync & Production auto-demo guard without modifying ../frontend
    const mainWorldInitScript = `
      (() => {
        const TOKEN_KEY = ${JSON.stringify(TOKEN_KEY)};
        const USER_KEY = ${JSON.stringify(USER_KEY)};
        const APP_ENV = ${JSON.stringify(boot.appEnv)};

        const origSetItem = Storage.prototype.setItem;
        const origRemoveItem = Storage.prototype.removeItem;
        const origClear = Storage.prototype.clear;

        const notifyVaultSync = () => {
          try {
            window.smartCampusDesktop?.syncVault(
              window.localStorage.getItem(TOKEN_KEY),
              window.localStorage.getItem(USER_KEY)
            );
          } catch {}
        };

        Storage.prototype.setItem = function(key, value) {
          origSetItem.call(this, key, value);
          if (this === window.localStorage && (key === TOKEN_KEY || key === USER_KEY)) {
            notifyVaultSync();
          }
        };

        Storage.prototype.removeItem = function(key) {
          origRemoveItem.call(this, key);
          if (this === window.localStorage && (key === TOKEN_KEY || key === USER_KEY)) {
            if (!window.localStorage.getItem(TOKEN_KEY) && !window.localStorage.getItem(USER_KEY)) {
              window.smartCampusDesktop?.clearVault();
            } else {
              notifyVaultSync();
            }
          }
        };

        Storage.prototype.clear = function() {
          origClear.call(this);
          if (this === window.localStorage) {
            window.smartCampusDesktop?.clearVault();
          }
        };

        if (APP_ENV === 'production') {
          const origFetch = window.fetch.bind(window);
          window.fetch = function(input, init) {
            const urlStr = typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.toString()
                : (input && input.url) || '';

            // Tag startup auto-demo login (when LoginModal password field is not mounted)
            const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
            if (
              !hasPasswordInput &&
              (urlStr.endsWith('/api/auth/login') || urlStr.endsWith('/auth/login'))
            ) {
              const headers = new Headers((init && init.headers) || {});
              headers.set('x-smartcampus-auto-demo', '1');
              return origFetch(input, { ...(init || {}), headers });
            }
            return origFetch(input, init);
          };
        }
      })();
    `;
    void webFrame.executeJavaScript(mainWorldInitScript);
  }
} catch {
  // Ignore preload bootstrap error in non-browser contexts
}

export interface DesktopBridgeApi {
  getConfig: () => Promise<{
    apiUrl: string;
    wsUrl: string;
    appEnv: 'development' | 'production';
    proxyOrigin: string | null;
  }>;
  setServerUrl: (apiUrl: string) => Promise<{
    apiUrl: string;
    wsUrl: string;
    appEnv: 'development' | 'production';
  }>;
  checkBackendHealth: () => Promise<Record<string, unknown> | null>;
  syncVault: (token: string | null, userJson: string | null) => void;
  clearVault: () => void;
}

const desktopBridge: DesktopBridgeApi = {
  getConfig: () => ipcRenderer.invoke('smartcampus:get-config'),
  setServerUrl: (apiUrl: string) => ipcRenderer.invoke('smartcampus:set-server-url', apiUrl),
  checkBackendHealth: () => ipcRenderer.invoke('smartcampus:check-health'),
  syncVault: (token, userJson) => ipcRenderer.send('smartcampus:sync-vault', { token, userJson }),
  clearVault: () => ipcRenderer.send('smartcampus:clear-vault'),
};

contextBridge.exposeInMainWorld('smartCampusDesktop', desktopBridge);
