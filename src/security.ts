import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import type { ConfigManager } from './config';

export interface CipherBackend {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface StoredSessionData {
  token: string | null;
  userJson: string | null;
  updatedAt: string;
}

export interface DesktopAlertNotification {
  dedupeKey: string;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'critical';
  roomId?: string;
}

/**
 * Fallback AES-256-GCM cipher used only when OS keyring/DPAPI is unavailable
 * (for example inside headless CI containers or plain Node unit tests).
 */
export class AesFileCipherBackend implements CipherBackend {
  private readonly keyPath: string;

  constructor(storageDir: string) {
    this.keyPath = path.join(storageDir, '.vault-master.key');
  }

  public isEncryptionAvailable(): boolean {
    return true;
  }

  public encryptString(plainText: string): Buffer {
    const key = this.getOrCreateKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plainText, 'utf-8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([iv, authTag, encrypted]);
  }

  public decryptString(payload: Buffer): string {
    if (payload.length < 28) {
      throw new Error('Encrypted payload too short');
    }
    const key = this.getOrCreateKey();
    const iv = payload.subarray(0, 12);
    const authTag = payload.subarray(12, 28);
    const ciphertext = payload.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf-8');
  }

  private getOrCreateKey(): Buffer {
    fs.mkdirSync(path.dirname(this.keyPath), { recursive: true });
    if (fs.existsSync(this.keyPath)) {
      const existing = fs.readFileSync(this.keyPath);
      if (existing.length === 32) {
        return existing;
      }
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(this.keyPath, generated, { mode: 0o600 });
    return generated;
  }
}

/**
 * Encrypted JWT & User Profile vault backed by Electron safeStorage (Windows DPAPI / macOS Keychain).
 */
export class SecureSessionVault {
  private readonly vaultFilePath: string;
  private readonly fallbackCipher: AesFileCipherBackend;

  constructor(
    userDataDir: string,
    private readonly primaryCipher?: CipherBackend,
  ) {
    this.vaultFilePath = path.join(userDataDir, 'secure-session.bin');
    this.fallbackCipher = new AesFileCipherBackend(userDataDir);
  }

  public saveSession(token: string | null, userJson: string | null): void {
    if (!token && !userJson) {
      this.clearSession();
      return;
    }

    const record: StoredSessionData = {
      token,
      userJson,
      updatedAt: new Date().toISOString(),
    };
    const serialized = JSON.stringify(record);
    const usePrimary = Boolean(this.primaryCipher && this.primaryCipher.isEncryptionAvailable());
    const activeCipher = usePrimary ? this.primaryCipher! : this.fallbackCipher;
    const prefix = Buffer.from([usePrimary ? 0x01 : 0x02]);
    const encrypted = activeCipher.encryptString(serialized);

    fs.mkdirSync(path.dirname(this.vaultFilePath), { recursive: true });
    fs.writeFileSync(this.vaultFilePath, Buffer.concat([prefix, encrypted]), { mode: 0o600 });
  }

  public loadSession(): StoredSessionData | null {
    try {
      if (!fs.existsSync(this.vaultFilePath)) {
        return null;
      }
      const raw = fs.readFileSync(this.vaultFilePath);
      if (raw.length < 2) {
        return null;
      }
      const mode = raw[0];
      const body = raw.subarray(1);
      let jsonStr: string;

      if (mode === 0x01) {
        if (!this.primaryCipher || !this.primaryCipher.isEncryptionAvailable()) {
          return null;
        }
        jsonStr = this.primaryCipher.decryptString(body);
      } else if (mode === 0x02) {
        jsonStr = this.fallbackCipher.decryptString(body);
      } else {
        return null;
      }

      const parsed = JSON.parse(jsonStr) as StoredSessionData;
      if (!parsed || typeof parsed !== 'object') {
        return null;
      }
      return {
        token: typeof parsed.token === 'string' ? parsed.token : null,
        userJson: typeof parsed.userJson === 'string' ? parsed.userJson : null,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      };
    } catch {
      return null;
    }
  }

  public clearSession(): void {
    try {
      if (fs.existsSync(this.vaultFilePath)) {
        fs.unlinkSync(this.vaultFilePath);
      }
    } catch {
      // Ignore unlink race
    }
  }
}

/**
 * Proxy-level Production Auth Guard:
 * In APP_ENV=production, blocks:
 * 1. Any call to /api/auth/rootadmin (prevents automatic creation of default admin/admin123456).
 * 2. Any login request tagged as an automatic startup demo login (x-smartcampus-auto-demo: 1).
 */
export function createProductionApiGuard(
  configManager: ConfigManager,
): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
  return (req, res) => {
    if (configManager.get().appEnv !== 'production') {
      return false;
    }

    const rawUrl = (req.url || '/').split('?')[0];
    if (rawUrl === '/api/auth/rootadmin') {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          detail: 'Tự động khởi tạo rootadmin đã bị khóa trong chế độ Production Desktop.',
        }),
      );
      return true;
    }

    if (
      (rawUrl === '/api/auth/login' || rawUrl === '/auth/login') &&
      req.headers['x-smartcampus-auto-demo'] === '1'
    ) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          detail: 'Auto-login demo bị vô hiệu hóa ở chế độ Production. Vui lòng đăng nhập thủ công.',
        }),
      );
      return true;
    }

    return false;
  };
}

/**
 * Evaluates incoming Backend WebSocket frames for critical campus events
 * (`system_alert`, `EMERGENCY` / `SUSPECTED` FSM transitions, critical AI recommendations)
 * and deduplicates bursts within `cooldownMs`.
 */
export class AlertDeduplicator {
  private readonly seenAt = new Map<string, number>();

  constructor(private readonly cooldownMs = 5000) {}

  public evaluate(
    msg: Record<string, unknown>,
    nowMs = Date.now(),
  ): DesktopAlertNotification | null {
    const candidate = extractDesktopAlert(msg);
    if (!candidate) {
      return null;
    }

    // Cleanup expired entries
    for (const [key, ts] of this.seenAt.entries()) {
      if (nowMs - ts >= this.cooldownMs) {
        this.seenAt.delete(key);
      }
    }

    const lastSeen = this.seenAt.get(candidate.dedupeKey);
    if (lastSeen !== undefined && nowMs - lastSeen < this.cooldownMs) {
      return null;
    }

    this.seenAt.set(candidate.dedupeKey, nowMs);
    return candidate;
  }
}

export function extractDesktopAlert(
  msg: Record<string, unknown>,
): DesktopAlertNotification | null {
  const type = String(msg.type || '');

  if (type === 'system_alert') {
    const alertObj =
      msg.alert && typeof msg.alert === 'object'
        ? (msg.alert as Record<string, unknown>)
        : msg;
    const id = String(alertObj.id || alertObj.recommendation_id || 'sys-alert');
    const levelRaw = String(alertObj.level || 'warning').toLowerCase();
    const severity: 'info' | 'warning' | 'critical' =
      levelRaw === 'critical' ? 'critical' : levelRaw === 'info' ? 'info' : 'warning';
    const message = String(
      alertObj.message || alertObj.reason || 'Cảnh báo vận hành từ SmartCampus AI Agent',
    );
    const roomId = alertObj.room_id ? String(alertObj.room_id) : undefined;

    return {
      dedupeKey: `system_alert:${id}`,
      title:
        severity === 'critical'
          ? 'SmartCampus KHẨN CẤP · Cảnh báo AI'
          : 'SmartCampus · Cảnh báo vận hành',
      body: message,
      severity,
      roomId,
    };
  }

  if (
    type === 'room_mode_changed' ||
    type === 'room_state_change' ||
    type === 'fsm_transition'
  ) {
    const inner =
      msg.data && typeof msg.data === 'object'
        ? (msg.data as Record<string, unknown>)
        : {};
    const mode = String(msg.mode || inner.mode || inner.room_mode || '').toUpperCase();
    const roomId = String(msg.room_id || inner.room_id || 'Campus');

    if (mode === 'EMERGENCY') {
      return {
        dedupeKey: `fsm:${roomId}:EMERGENCY`,
        title: 'BÁO ĐỘNG KHẨN CẤP (EMERGENCY)',
        body: `Phòng ${roomId.slice(0, 8)} vừa chuyển sang chế độ EMERGENCY — cửa thoát hiểm đã tự động mở chốt!`,
        severity: 'critical',
        roomId,
      };
    }

    if (mode === 'SUSPECTED') {
      return {
        dedupeKey: `fsm:${roomId}:SUSPECTED`,
        title: 'Cảnh báo nghi ngờ sự cố (SUSPECTED)',
        body: `Phát hiện khói/nhiệt bất thường tại phòng ${roomId.slice(0, 8)}. Vui lòng kiểm tra ngay!`,
        severity: 'warning',
        roomId,
      };
    }
  }

  if (type === 'ai_recommendation' || type === 'recommendation_created') {
    const urgency = String(msg.urgency || '').toLowerCase();
    const toolName = String(msg.tool_name || '');
    if ((urgency === 'critical' || urgency === 'high') && toolName.toLowerCase() !== 'send_alert') {
      const recId = String(msg.id || msg.recommendation_id || toolName);
      const reason = String(msg.reason || `AI đề xuất thực thi công cụ ${toolName}`);
      return {
        dedupeKey: `rec:${recId}`,
        title: `Đề xuất AI ưu tiên cao · ${toolName}`,
        body: reason,
        severity: urgency === 'critical' ? 'critical' : 'warning',
        roomId: msg.room_id ? String(msg.room_id) : undefined,
      };
    }
  }

  return null;
}
