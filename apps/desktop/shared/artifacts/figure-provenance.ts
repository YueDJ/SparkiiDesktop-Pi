/**
 * PNG / draw.io 的**派生键与出处**（设计 I6 / §3.3 / 附录 B4）。
 *
 * PNG：在 IHDR 之后插一个 `tEXt` chunk，keyword `sparkii`，值是一段 JSON
 *   `{ specHash, printProfile, renderer }`
 * `mxfile`（draw.io 可编辑源）是另一段 tEXt，两者并存、互不覆盖：`mxfile` 保证图能
 * 回 draw.io 编辑，`sparkii` 保证管线能判断「这张图是谁画的、从哪一版 spec 来的」。
 *
 * 判定口径（P1 任务 §2，定死）：
 *  - **有 `sparkii`**：管线自己的图。`specHash` 与当前 spec 不符 ⇒ `stale`，自动重编并原子提升；
 *  - **没有 `sparkii`**：`manual`，**永不被自动覆盖**（不论还有没有 `mxfile`）；
 *  - `.drawio` 的出处是一行 XML 注释 `<!-- sparkii-provenance: {...} -->`，
 *    没有它的既有 `.drawio` 同样不许被管线覆盖。
 *
 * 纯字节/纯字符串：不读盘、不认 electron、不认识 markdown，可直接在渲染进程与测试里用。
 */
/** tEXt 关键字（PNG 规范：1–79 字节 Latin-1）。 */
export const PROVENANCE_KEYWORD = 'sparkii';
/** draw.io 源的 tEXt 关键字（保持历史口径，draw.io 认得它）。 */
export const DRAWIO_KEYWORD = 'mxfile';

export interface FigureProvenance {
  /** `sha256(spec 字节)` 前 16 位（与 artifact 事件的 version 同一口径）。 */
  specHash: string;
  /** 打印口径身份（`PRINT_PROFILE`，如 `1803px@300dpi`）。 */
  printProfile: string;
  /** 渲染器标识（主进程 `electron-offscreen`；占位图是 `placeholder`）。 */
  renderer: string;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 是不是一个结构上能读的 PNG（签名 + 至少一个 IHDR）。 */
export function isPng(bytes: Uint8Array | null | undefined): bytes is Uint8Array {
  if (!bytes || bytes.length < 33) return false;
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) return false;
  }
  return true;
}

interface PngChunk {
  type: string;
  dataStart: number;
  dataEnd: number;
}

function chunksOf(png: Uint8Array): PngChunk[] | null {
  if (!isPng(png)) return null;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: PngChunk[] = [];
  let offset = 8;
  while (offset + 8 <= png.length) {
    const length = view.getUint32(offset);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.length) return null;
    const type = String.fromCharCode(png[offset + 4], png[offset + 5], png[offset + 6], png[offset + 7]);
    chunks.push({ type, dataStart, dataEnd });
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }
  return chunks;
}

/** CRC32（PNG chunk 校验；与 `render-diagram-service` 的 mxfile 写入同一实现）。 */
function crc32(buf: Buffer): number {
  let c = ~0;
  for (let index = 0; index < buf.length; index += 1) {
    c ^= buf[index];
    for (let bit = 0; bit < 8; bit += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/**
 * 读一段 `tEXt` chunk 的文本值（keyword 命中且以 NUL 分隔）。
 * 结构不合法 / 没有该 keyword ⇒ `null`（保守：宁可当 manual，也不猜）。
 */
export function readTextChunk(png: Uint8Array | null | undefined, keyword: string): string | null {
  if (!png) return null;
  const chunks = chunksOf(png);
  if (!chunks) return null;
  const keywordBytes = Buffer.from(keyword, 'latin1');
  for (const chunk of chunks) {
    if (chunk.type !== 'tEXt') continue;
    const length = chunk.dataEnd - chunk.dataStart;
    if (length <= keywordBytes.length) continue;
    let matches = true;
    for (let index = 0; index < keywordBytes.length && matches; index += 1) {
      matches = png[chunk.dataStart + index] === keywordBytes[index];
    }
    if (!matches || png[chunk.dataStart + keywordBytes.length] !== 0) continue;
    return Buffer.from(png.subarray(chunk.dataStart + keywordBytes.length + 1, chunk.dataEnd)).toString('latin1');
  }
  return null;
}

/** 在 IHDR 之后插一段 `tEXt`（已有同名 keyword 时先不删，读侧取第一段；写入方保证不重复）。 */
export function embedTextChunk(png: Uint8Array, keyword: string, value: string): Buffer {
  const source = Buffer.from(png);
  const type = Buffer.from('tEXt', 'ascii');
  const data = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0]),
    Buffer.from(value, 'latin1'),
  ]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
  const chunk = Buffer.concat([length, type, data, crc]);
  // PNG signature(8) + IHDR 长度(4)+类型(4)+数据(13)+CRC(4) = 33。
  const insertAt = 33;
  if (source.length < insertAt) throw new Error('not a png');
  return Buffer.concat([source.subarray(0, insertAt), chunk, source.subarray(insertAt)]);
}

/** 把派生键写进 PNG（`sparkii` tEXt，JSON）。 */
export function embedFigureProvenance(png: Uint8Array, provenance: FigureProvenance): Buffer {
  return embedTextChunk(png, PROVENANCE_KEYWORD, JSON.stringify(provenance));
}

/**
 * 读 PNG 里的派生键。没有 `sparkii` / JSON 坏了 / 字段不全都返回 `null`
 * ——「没有可判定的出处」与「manual」是同一处置（永不被自动覆盖）。
 */
export function readFigureProvenance(png: Uint8Array | null | undefined): FigureProvenance | null {
  const raw = readTextChunk(png, PROVENANCE_KEYWORD);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<FigureProvenance> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const { specHash, printProfile, renderer } = parsed;
    if (typeof specHash !== 'string' || !specHash) return null;
    if (typeof printProfile !== 'string' || !printProfile) return null;
    if (typeof renderer !== 'string' || !renderer) return null;
    return { specHash, printProfile, renderer };
  } catch {
    return null;
  }
}

/** 是否带 draw.io 可编辑源（`mxfile` tEXt）。只用于兼容/诊断，不参与 manual 判定。 */
export function hasDrawioSource(png: Uint8Array | null | undefined): boolean {
  const raw = readTextChunk(png, DRAWIO_KEYWORD);
  return raw !== null && raw.length > 0;
}

/* ── .drawio：一行 XML 注释当出处 ─────────────────────────────────────── */

const DRAWIO_PROVENANCE_RE = /<!--\s*sparkii-provenance:\s*(\{[^]*?\})\s*-->/;

/** 读 `.drawio` 的出处；没有/坏了 ⇒ `null`（= 无出处的既有源，不许被管线覆盖）。 */
export function readDrawioProvenance(xml: string | null | undefined): { specHash: string } | null {
  if (typeof xml !== 'string' || !xml) return null;
  const match = DRAWIO_PROVENANCE_RE.exec(xml);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]) as { specHash?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return typeof parsed.specHash === 'string' && parsed.specHash ? { specHash: parsed.specHash } : null;
  } catch {
    return null;
  }
}

/** 给 `.drawio` 打出处标记（P1 不写 drawio，写者由 P2/P3 接入时用这一条）。 */
export function withDrawioProvenance(xml: string, provenance: { specHash: string }): string {
  const marker = `<!-- sparkii-provenance: ${JSON.stringify(provenance)} -->`;
  const stripped = xml.replace(DRAWIO_PROVENANCE_RE, '').trimStart();
  return `${marker}\n${stripped}`;
}
