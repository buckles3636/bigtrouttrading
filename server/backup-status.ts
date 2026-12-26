import { readFileSync } from 'node:fs';
import { config } from './config.ts';
export function backupStatus() {
  try {
    const data = JSON.parse(readFileSync(config.backupStatusFile!, 'utf8'));
    const healthy =
      data.backupOK === true &&
      data.restoreOK === true &&
      Date.now() - Date.parse(data.lastBackup) < 36 * 3600000 &&
      Date.now() - Date.parse(data.lastRestore) < 9 * 86400000;
    return { healthy, lastBackup: data.lastBackup || null, lastRestore: data.lastRestore || null };
  } catch {
    return { healthy: false, lastBackup: null, lastRestore: null };
  }
}
