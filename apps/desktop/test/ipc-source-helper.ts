import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const mainDir = join(testDir, '..', 'electron', 'main');

/** Concatenated IPC implementation source (thin ipc.ts entry + ipc/*.ts domains). */
export function readIpcSource(): string {
  const parts: string[] = [];
  const entry = join(mainDir, 'ipc.ts');
  if (existsSync(entry)) parts.push(readFileSync(entry, 'utf8'));
  const dir = join(mainDir, 'ipc');
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).sort()) {
      if (name.endsWith('.ts')) parts.push(readFileSync(join(dir, name), 'utf8'));
    }
  }
  return parts.join('\n');
}
