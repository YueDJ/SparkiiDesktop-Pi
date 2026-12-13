/**
 * 图类型（导出高度档位）的**唯一**语义：引用名 + `DiagramSpec.type` → `FigureKind`。
 *
 * 设计 §5 的最后一行：`ipc.ts` 的 `figureKindOf` 是「从 spec 解语义」的第二处实现，
 * 要并入共享解析层。这里的边界写死成一条：
 *  - 本文件只做**纯函数**（不认识文件系统、不认识 IPC）：给引用名，给已经解析出来的
 *    `spec.type`，返回档位；
 *  - 「读 `output/figures/<name>.json`」这一步留在主进程（导出链路本来就在读字节），
 *    读完把 `type` 传进来。两个调用点（导出编译、素材占位）因此不可能各有一套映射。
 *
 * 档位表本身仍由 `shared/figure-size.ts` 持有（高度上限、字号下限都在那儿）：
 * 这里只是把「怎么从引用与 spec 认出档位」这件事收进共享解析层，不复制那张表。
 */
import { figureKindOfRef, figureKindOfSpecType, type FigureKind } from '../figure-size.js';

/** 图引用里的文件名（去目录、去 `.png`）。认不出来就空串。 */
export function figureBaseNameOf(ref: unknown): string {
  return String(ref ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/\.png$/i, '') ?? '';
}

/**
 * 引用 → 档位。
 *
 * - `pending-*.png`：素材占位（导出时按需重画），不看 spec；
 * - 其余：看 spec 的 `type`（`undefined` / 读不到 / 解析失败一律 `unknown`，
 *   对认不出来源的图不擅自缩）。
 */
export function figureKindOf(ref: unknown, specType?: unknown): FigureKind {
  const fromName = figureKindOfRef(ref);
  if (fromName === 'pending') return 'pending';
  if (!figureBaseNameOf(ref)) return 'unknown';
  return figureKindOfSpecType(specType);
}
