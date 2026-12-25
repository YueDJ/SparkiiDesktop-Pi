import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { safeStorage } from 'electron';

/**
 * Keyring 条目的名字就是磁盘上的文件基名（`<name>.enc`）。
 *
 * 名字里**不能有冒号**：Windows 会把它解析成「基名的备用数据流（ADS）」，
 * 于是 `foo:bar.enc` 读写在同机看似正常，目录里却只剩一个 0 字节的 `foo`，
 * 任何不保留流的复制 / 压缩 / 快照都会把凭据丢掉（`update-bootstrap.ts`
 * 的 `UPDATE_HMAC_KEY_NAME` 注释记了实测证据）。这里把它写成校验，而不是
 * 留给调用方自觉。
 */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertKeyringName(name: string): void {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw new Error(`keyring name must match ${NAME.source} (no colon): ${String(name)}`);
  }
}

export interface SafeStorageLike {
  isEncryptionAvailable?: () => boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

export class Keyring {
  constructor(private dir: string, private ss: SafeStorageLike = safeStorage) {}

  private file(name: string): string {
    assertKeyringName(name);
    return join(this.dir, `${name}.enc`);
  }

  /** DPAPI 是否可用。不可用时调用方必须失败关闭，绝不退化成明文落盘。 */
  isEncryptionAvailable(): boolean {
    return this.ss.isEncryptionAvailable?.() !== false;
  }

  async set(name: string, value: string): Promise<void> {
    const file = this.file(name);
    if (!this.isEncryptionAvailable()) throw new Error('DPAPI unavailable: refusing to persist a secret in plaintext');
    await mkdir(this.dir, { recursive: true });
    const enc = this.ss.encryptString(value).toString('base64');
    await writeFile(file, enc);
  }

  async get(name: string): Promise<string | null> {
    const file = this.file(name);
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      // 只有「条目确实不存在」才是 null（首次安装 / 未保存）；其余读失败（权限、路径被占等）必须上抛，
      // 否则调用方会把「Key 在但读不出来」误当成「没有 Key」而静默生成新钥覆盖旧钥。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(`keyring read failed for ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!this.isEncryptionAvailable()) {
      throw new Error(`DPAPI unavailable: cannot decrypt existing keyring entry ${name}`);
    }
    try {
      const enc = Buffer.from(raw, 'base64');
      return this.ss.decryptString(enc);
    } catch (error) {
      throw new Error(`keyring decrypt failed for ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async has(name: string): Promise<boolean> {
    return (await this.get(name)) !== null;
  }

  async delete(name: string): Promise<boolean> {
    return this.deleteFile(name);
  }

  /**
   * 删除一个历史名字（可含冒号）。只用于迁移与 30 天清理：
   * 写出永远走校验过的 {@link set}，读旧名是唯一允许的例外。
   */
  async deleteLegacy(name: string): Promise<boolean> {
    return this.deleteFile(name, true);
  }

  /** 只读旧名（含冒号）。读到了由调用方迁到新名下，落盘仍然走 {@link set}。 */
  async getLegacy(name: string): Promise<string | null> {
    if (!this.isEncryptionAvailable()) return null;
    try {
      const enc = Buffer.from(await readFile(join(this.dir, `${name}.enc`), 'utf8'), 'base64');
      return this.ss.decryptString(enc);
    } catch { return null; }
  }

  /** 列出当前目录里所有 `.enc` 条目的基名（不含扩展名）。 */
  async names(): Promise<string[]> {
    try {
      const entries = await readdir(this.dir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.enc'))
        .map((entry) => entry.name.slice(0, -'.enc'.length));
    } catch { return []; }
  }

  private async deleteFile(name: string, legacy = false): Promise<boolean> {
    const file = legacy ? join(this.dir, `${name}.enc`) : this.file(name);
    try {
      await rm(file, { force: false });
      return true;
    } catch {
      return false;
    }
  }
}
