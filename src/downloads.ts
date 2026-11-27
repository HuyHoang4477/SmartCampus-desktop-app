import path from 'node:path';
import type { BrowserWindow, Dialog, Session, Shell } from 'electron';

/**
 * Normalizes and sanitizes CSV export filenames across Windows/macOS/Linux.
 */
export function sanitizeCsvFilename(suggestedFilename?: string, now = new Date()): string {
  const datePart = now.toISOString().slice(0, 10);
  const fallback = `smartcampus_audit_logs_${datePart}.csv`;
  if (!suggestedFilename || !suggestedFilename.trim()) {
    return fallback;
  }

  const base = path.basename(suggestedFilename.trim());
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!cleaned) {
    return fallback;
  }

  return cleaned.toLowerCase().endsWith('.csv') ? cleaned : `${cleaned}.csv`;
}

export interface DownloadHandlerOptions {
  downloadsDir: string;
  isHeadlessSmoke?: boolean;
  onSaved?: (savedFilePath: string) => void;
}

/**
 * Hooks Electron's `will-download` event so `<a download="smartcampus_audit_logs_*.csv">`
 * inside `../frontend/src/services/api.ts` (`downloadAuditCsv`) presents a native OS Save Dialog.
 */
export function registerCsvDownloadHandler(
  getWindow: () => BrowserWindow | null,
  electronSession: Session,
  electronDialog: Dialog,
  electronShell: Shell,
  options: DownloadHandlerOptions,
): void {
  electronSession.on('will-download', (_event, item) => {
    const safeName = sanitizeCsvFilename(item.getFilename());
    const defaultTarget = path.join(options.downloadsDir, safeName);

    if (options.isHeadlessSmoke) {
      item.setSavePath(defaultTarget);
    } else {
      const win = getWindow();
      const chosenPath = win
        ? electronDialog.showSaveDialogSync(win, {
            title: 'Xuất Báo cáo Nhật ký Kiểm toán SmartCampus (CSV)',
            defaultPath: defaultTarget,
            filters: [
              { name: 'CSV Report (*.csv)', extensions: ['csv'] },
              { name: 'All Files (*.*)', extensions: ['*'] },
            ],
          })
        : electronDialog.showSaveDialogSync({
            title: 'Xuất Báo cáo Nhật ký Kiểm toán SmartCampus (CSV)',
            defaultPath: defaultTarget,
            filters: [{ name: 'CSV Report (*.csv)', extensions: ['csv'] }],
          });

      if (!chosenPath) {
        item.cancel();
        return;
      }
      item.setSavePath(chosenPath);
    }

    item.once('done', (_doneEvt, state) => {
      if (state === 'completed') {
        const finalPath = item.getSavePath();
        options.onSaved?.(finalPath);
        if (!options.isHeadlessSmoke && finalPath) {
          electronShell.showItemInFolder(finalPath);
        }
      }
    });
  });
}
