import {
  app,
  clipboard,
  dialog,
  Menu,
  nativeImage,
  Notification,
  Tray,
  type BrowserWindow,
  type NativeImage,
} from 'electron';
import type { ConfigManager } from './config';
import type { DesktopAlertNotification, SecureSessionVault } from './security';

/**
 * Generates a crisp 16x16 RGBA SmartCampus BMS icon in-memory so the System Tray
 * always renders cleanly without external native image dependencies.
 */
export function createSmartCampusTrayIcon(): NativeImage {
  const size = 16;
  const rgba = Buffer.alloc(size * size * 4, 0);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const inRoundedBox =
        x >= 1 &&
        x <= 14 &&
        y >= 1 &&
        y <= 14 &&
        !((x === 1 || x === 14) && (y === 1 || y === 14));

      if (!inRoundedBox) continue;

      // White building glyph inside SmartCampus Royal Blue (#2770E8) badge
      const isPillar =
        (y >= 4 && y <= 12 && (x === 4 || x === 5 || x === 10 || x === 11)) ||
        (y >= 3 && y <= 12 && (x === 7 || x === 8)) ||
        (y === 12 && x >= 3 && x <= 12);

      if (isPillar) {
        rgba[idx] = 255;
        rgba[idx + 1] = 255;
        rgba[idx + 2] = 255;
        rgba[idx + 3] = 255;
      } else {
        rgba[idx] = 39;
        rgba[idx + 1] = 112;
        rgba[idx + 2] = 232;
        rgba[idx + 3] = 255;
      }
    }
  }

  return nativeImage.createFromBitmap(rgba, { width: size, height: size });
}

export interface DesktopTrayOptions {
  configManager: ConfigManager;
  vault: SecureSessionVault;
  getWindow: () => BrowserWindow | null;
  onShowWindow: () => void;
  onClearRendererStorage: () => Promise<void>;
  onQuit: () => void;
}

export class DesktopTrayController {
  private tray: Tray | null = null;

  constructor(private readonly opts: DesktopTrayOptions) {}

  public init(): Tray {
    const icon = createSmartCampusTrayIcon();
    this.tray = new Tray(icon);
    this.tray.setToolTip('SmartCampus BMS · 3D Digital Twin & AI Operations');
    this.tray.on('double-click', () => this.opts.onShowWindow());
    this.refreshMenu();
    return this.tray;
  }

  public refreshMenu(): void {
    if (!this.tray) return;
    const cfg = this.opts.configManager.get();

    const menu = Menu.buildFromTemplate([
      {
        label: 'Mở Bàn điều hành SmartCampus 3D',
        click: () => this.opts.onShowWindow(),
      },
      { type: 'separator' },
      {
        label: `Backend hiện tại: ${cfg.apiUrl}`,
        enabled: false,
      },
      {
        label: 'Kiểm tra sức khỏe hệ thống (/api/system/health)',
        click: () => {
          void this.runHealthCheckDialog();
        },
      },
      {
        label: 'Cấu hình địa chỉ Backend Server',
        submenu: [
          {
            label: 'Mặc định Local Docker (http://localhost:8001)',
            type: 'radio',
            checked: cfg.apiUrl === 'http://localhost:8001',
            click: () => this.applyServerUrl('http://localhost:8001'),
          },
          {
            label: 'Local Loopback IPv4 (http://127.0.0.1:8001)',
            type: 'radio',
            checked: cfg.apiUrl === 'http://127.0.0.1:8001',
            click: () => this.applyServerUrl('http://127.0.0.1:8001'),
          },
          { type: 'separator' },
          {
            label: 'Dán URL Backend từ Clipboard...',
            click: () => {
              const clip = clipboard.readText().trim();
              if (!clip) {
                dialog.showErrorBox(
                  'Clipboard trống',
                  'Hãy sao chép URL máy chủ (ví dụ http://192.168.1.50:8001) vào Clipboard rồi chọn lại mục này.',
                );
                return;
              }
              this.applyServerUrl(clip);
            },
          },
        ],
      },
      {
        label: 'Chế độ bảo mật (APP_ENV)',
        submenu: [
          {
            label: 'Development (Cho phép Demo Auto-Login)',
            type: 'radio',
            checked: cfg.appEnv === 'development',
            click: () => this.switchEnv('development'),
          },
          {
            label: 'Production (Chặn rootadmin & buộc đăng nhập thật)',
            type: 'radio',
            checked: cfg.appEnv === 'production',
            click: () => this.switchEnv('production'),
          },
        ],
      },
      { type: 'separator' },
      {
        label: 'Đăng xuất & Xóa phiên mã hóa (DPAPI Vault)',
        click: () => {
          this.opts.vault.clearSession();
          void this.opts.onClearRendererStorage();
        },
      },
      { type: 'separator' },
      {
        label: 'Thoát SmartCampus BMS',
        click: () => this.opts.onQuit(),
      },
    ]);

    this.tray.setContextMenu(menu);
  }

  public notifyAlert(alert: DesktopAlertNotification): void {
    if (!Notification.isSupported()) return;

    const notif = new Notification({
      title: alert.title,
      body: alert.body,
      urgency: alert.severity === 'critical' ? 'critical' : 'normal',
    });

    notif.on('click', () => {
      this.opts.onShowWindow();
    });

    notif.show();
  }

  public destroy(): void {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }

  private applyServerUrl(rawUrl: string): void {
    try {
      const updated = this.opts.configManager.update({ apiUrl: rawUrl });
      this.refreshMenu();
      const win = this.opts.getWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.reload();
      }
      this.notifyAlert({
        dedupeKey: `cfg:${updated.apiUrl}`,
        title: 'Đã cập nhật máy chủ SmartCampus',
        body: `REST: ${updated.apiUrl} | WS: ${updated.wsUrl}`,
        severity: 'info',
      });
    } catch (err) {
      dialog.showErrorBox(
        'Địa chỉ máy chủ không hợp lệ',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private switchEnv(env: 'development' | 'production'): void {
    this.opts.configManager.update({ appEnv: env });
    this.refreshMenu();
    const win = this.opts.getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.reload();
    }
  }

  private async runHealthCheckDialog(): Promise<void> {
    const { apiUrl } = this.opts.configManager.get();
    try {
      const resp = await fetch(`${apiUrl}/api/system/health`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as Record<string, { status?: string; port?: number }>;
      const lines = [
        `Server: ${apiUrl}`,
        `• Edge Gateway (:${data.edge_gateway?.port ?? 8000}): ${data.edge_gateway?.status ?? 'unknown'}`,
        `• AI & Central API (:${data.ai_service?.port ?? 8001}): ${data.ai_service?.status ?? 'unknown'}`,
        `• Mosquitto MQTT (:${data.mqtt_broker?.port ?? 1883}): ${data.mqtt_broker?.status ?? 'unknown'}`,
        `• Database: ${data.database?.status ?? 'unknown'}`,
      ];
      const win = this.opts.getWindow();
      const boxOpts = {
        type: 'info' as const,
        title: 'Trạng thái Sức khỏe Hệ thống SmartCampus',
        message: 'Kết nối Central Backend thành công',
        detail: lines.join('\n'),
      };
      if (win && !win.isDestroyed()) {
        await dialog.showMessageBox(win, boxOpts);
      } else {
        await dialog.showMessageBox(boxOpts);
      }
    } catch (err) {
      dialog.showErrorBox(
        'Không thể kết nối Backend',
        `Không truy cập được ${apiUrl}/api/system/health.\nChi tiết: ${
          err instanceof Error ? err.message : String(err)
        }\n\nHãy đảm bảo Docker container smartcampus-ai đang chạy trên cổng 8001.`,
      );
    }
  }
}

export function configureAppIdentity(): void {
  if (process.platform === 'win32') {
    app.setAppUserModelId('vn.edu.kma.smartcampus.desktop');
  }
}
