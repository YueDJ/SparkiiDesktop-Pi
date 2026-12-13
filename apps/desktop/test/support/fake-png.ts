/**
 * 测试用的合法 PNG（签名 + IHDR + IEND），可带 tEXt。
 *
 * 真实出图（Chromium）30s+/张，P1 的单测只需要"结构上能被 PNG chunk 解析器读"的字节；
 * 渲染器是注入的，规格要求断的是**管线行为**而不是像素。真机出图见交付报告的
 * Electron 探针（真实 Chromium + 真实 workspace）。
 */
import { embedTextChunk } from '../../shared/artifacts/figure-provenance.js';

function crc32(buf: Buffer): number {
  let c = ~0;
  for (let index = 0; index < buf.length; index += 1) {
    c ^= buf[index];
    for (let bit = 0; bit < 8; bit += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  return Buffer.concat([length, typeBuffer, data, crc]);
}

/** 一张 8×8 的结构合法 PNG。 */
export function fakePng(width = 8, height = 8): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type (RGB)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 带 `mxfile`（老管线/批量重渲写的图）：没有 `sparkii`，但仍是"我们自己画的"。 */
export function fakePngWithMxfile(value = 'legacy-drawio-source'): Buffer {
  return embedTextChunk(fakePng(), 'mxfile', value);
}

/** 带 `sparkii` 派生键的 PNG（管线自己的图）。 */
export function fakePngWithProvenance(provenance: {
  specHash: string;
  printProfile: string;
  renderer: string;
}): Buffer {
  return embedTextChunk(fakePng(), 'sparkii', JSON.stringify(provenance));
}
