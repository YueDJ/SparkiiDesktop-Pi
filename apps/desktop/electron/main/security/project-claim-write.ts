import { open, rename, rm } from 'node:fs/promises';

export interface ProjectClaimTempHandle {
  writeFile(content: string, encoding: 'utf8'): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface ProjectClaimWriteIo {
  open(path: string, flags: string): Promise<ProjectClaimTempHandle>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options?: { force?: boolean }): Promise<void>;
}

const defaultIo: ProjectClaimWriteIo = {
  async open(path, flags) {
    const handle = await open(path, flags);
    return {
      writeFile: async (content, encoding) => { await handle.writeFile(content, encoding); },
      sync: async () => { await handle.sync(); },
      close: async () => { await handle.close(); },
    };
  },
  rename: async (from, to) => { await rename(from, to); },
  rm: async (path, options) => { await rm(path, options); },
};

/**
 * §8.4 N7 专用 fenced 原子写语义（temp `project.json.claim-<uuid>.tmp` + fsync + rename）。
 * 任一步失败：关闭句柄、删除临时文件、保留原文件字节不变；返回 CLAIM_FAILED。
 */
export async function writeProjectClaimAtomic(input: {
  target: string;
  temp: string;
  content: string;
  io?: Partial<ProjectClaimWriteIo>;
}): Promise<{ ok: true } | { ok: false; code: 'CLAIM_FAILED'; reason: string }> {
  const io: ProjectClaimWriteIo = { ...defaultIo, ...(input.io ?? {}) };
  let handle: ProjectClaimTempHandle | undefined;
  try {
    handle = await io.open(input.temp, 'wx');
    await handle.writeFile(input.content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await io.rename(input.temp, input.target);
    return { ok: true };
  } catch (error) {
    try { await handle?.close(); } catch { /* best effort */ }
    try { await io.rm(input.temp, { force: true }); } catch { /* cleanup best effort */ }
    return {
      ok: false,
      code: 'CLAIM_FAILED',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
