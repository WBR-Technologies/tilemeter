import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// The last readings, kept on this Mac so the next launch has something to show. Losing them only costs a wait.
export function fileStore(path) {
  return {
    load() {
      try {
        const rows = JSON.parse(readFileSync(path, 'utf8'));
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    },
    save(rows) {
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path + '.tmp', JSON.stringify(rows), { mode: 0o600 });
        renameSync(path + '.tmp', path); // never leaves half a file behind
      } catch {
        console.error('Could not remember the last readings.');
      }
    },
  };
}
