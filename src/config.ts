import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export type AppEnvironment = 'development' | 'production';

export interface DesktopConfig {
  apiUrl: string;
  wsUrl: string;
  devServerUrl: string;
  appEnv: AppEnvironment;
}

export function deriveWsUrl(apiUrl: string): string {
  const trimmed = apiUrl.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('https://')) {
    return `wss://${trimmed.slice('https://'.length)}`;
  }
  if (trimmed.startsWith('http://')) {
    return `ws://${trimmed.slice('http://'.length)}`;
  }
  return trimmed;
}

export function normalizeApiUrl(raw: string): string {
  const cleaned = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleaned)) {
    throw new Error(`Invalid SMARTCAMPUS_API_URL "${raw}": must start with http:// or https://`);
  }
  // Strip trailing /api if accidentally provided so proxy "/api/*" maps 1:1
  return cleaned.replace(/\/api$/i, '');
}

export function normalizeWsUrl(raw: string): string {
  const cleaned = raw.trim().replace(/\/+$/, '');
  if (!/^wss?:\/\//i.test(cleaned)) {
    throw new Error(`Invalid SMARTCAMPUS_WS_URL "${raw}": must start with ws:// or wss://`);
  }
  return cleaned.replace(/\/ws(\/campus)?$/i, '');
}

export class ConfigManager {
  private readonly configFilePath: string;
  private current: DesktopConfig;

  constructor(userDataDir: string, env: NodeJS.ProcessEnv = process.env) {
    this.configFilePath = path.join(userDataDir, 'desktop-config.json');
    const persisted = this.readPersisted();

    const rawApiUrl =
      env.SMARTCAMPUS_API_URL || persisted.apiUrl || 'http://localhost:8001';
    const apiUrl = normalizeApiUrl(rawApiUrl);

    const rawWsUrl =
      env.SMARTCAMPUS_WS_URL || persisted.wsUrl || deriveWsUrl(apiUrl);
    const wsUrl = normalizeWsUrl(rawWsUrl);

    const rawEnv = (env.APP_ENV || persisted.appEnv || 'development').toLowerCase();
    const appEnv: AppEnvironment = rawEnv === 'production' ? 'production' : 'development';

    const devServerUrl = (
      env.SMARTCAMPUS_DEV_SERVER_URL || 'http://localhost:5173'
    ).replace(/\/+$/, '');

    this.current = {
      apiUrl,
      wsUrl,
      devServerUrl,
      appEnv,
    };
  }

  public get(): DesktopConfig {
    return { ...this.current };
  }

  public update(patch: Partial<Pick<DesktopConfig, 'apiUrl' | 'wsUrl' | 'appEnv'>>): DesktopConfig {
    const nextApiUrl = patch.apiUrl !== undefined ? normalizeApiUrl(patch.apiUrl) : this.current.apiUrl;
    const nextWsUrl =
      patch.wsUrl !== undefined
        ? normalizeWsUrl(patch.wsUrl)
        : patch.apiUrl !== undefined
          ? deriveWsUrl(nextApiUrl)
          : this.current.wsUrl;
    const nextEnv: AppEnvironment =
      patch.appEnv !== undefined ? patch.appEnv : this.current.appEnv;

    this.current = {
      ...this.current,
      apiUrl: nextApiUrl,
      wsUrl: nextWsUrl,
      appEnv: nextEnv,
    };

    this.savePersisted();
    return this.get();
  }

  private readPersisted(): Partial<DesktopConfig> {
    try {
      if (!fs.existsSync(this.configFilePath)) {
        return {};
      }
      const raw = fs.readFileSync(this.configFilePath, 'utf-8');
      const parsed = JSON.parse(raw);
      return typeof parsed === 'object' && parsed !== null ? parsed : {};
    } catch {
      return {};
    }
  }

  private savePersisted(): void {
    try {
      fs.mkdirSync(path.dirname(this.configFilePath), { recursive: true });
      fs.writeFileSync(
        this.configFilePath,
        JSON.stringify(
          {
            apiUrl: this.current.apiUrl,
            wsUrl: this.current.wsUrl,
            appEnv: this.current.appEnv,
          },
          null,
          2,
        ),
        'utf-8',
      );
    } catch (err) {
      console.warn('[ConfigManager] Unable to persist desktop-config.json:', err);
    }
  }
}
