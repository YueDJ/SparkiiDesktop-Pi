/**
 * 正文图引用解析（P1b）。
 *
 * 渲染层只认两种引用形态：成品图 `figures/<name>.png`（字节在 `output/figures/`）
 * 与素材占位 `pending:<name>`（写作阶段盘上没有字节）。这里把「正文里写了什么」
 * 归一成 `(name, workspacePath)`，供状态快照查表与按版本读字节用；**不做**任何
 * 编号 / 图目录语义（那是 P2 的 `resolveStructure`）。
 *
 * 为什么单独成模块：`wysiwyg.tsx` 的 markdown `img` 覆写、章内图节点计数、
 * 失败清单都要用同一份映射。三处各写一遍正则就会出现「屏幕上 7 张、状态里 6 张」。
 */
import { isPendingRef } from '../../../shared/figures/figure-placeholder.js';

export type FigureRefKind = 'figure' | 'pending' | 'asset' | 'external';

export interface FigureRef {
  /** 正文里的原始 src（删除引用 / 编辑图源回传时逐字使用）。 */
  src: string;
  /** 供 pipeline 快照查表的名字（成品图 = 文件名去扩展名）。 */
  name: string;
  /** 字节读取的 workspace 相对路径；`pending:` / 外链为 null。 */
  path: string | null;
  kind: FigureRefKind;
}

const IMAGE_RE = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

function decodeRef(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** 单条 src → 引用。不是图（空串）返回 null。 */
export function parseFigureRef(src: string): FigureRef | null {
  const raw = String(src ?? '').trim();
  if (!raw) return null;
  if (isPendingRef(raw)) {
    // `pending:` 的字节由导出链路生成，写作阶段不去请求；名字交给占位块展示。
    return { src: raw, name: raw, path: null, kind: 'pending' };
  }
  if (/^(?:https?:|data:|blob:)/i.test(raw)) {
    return { src: raw, name: raw, path: null, kind: 'external' };
  }
  const decoded = decodeRef(raw).replace(/\\/g, '/').replace(/^\.\//, '');
  const clean = decoded.replace(/\?.*$/, '').replace(/#.*$/, '');
  const base = clean.split('/').pop() ?? clean;
  const name = base.replace(/\.[^.]+$/, '') || base;
  if (clean.startsWith('figures/')) {
    return { src: raw, name, path: `output/${clean}`, kind: 'figure' };
  }
  if (clean.startsWith('output/figures/')) {
    return { src: raw, name, path: clean, kind: 'figure' };
  }
  return { src: raw, name, path: `output/manuscript/${clean}`, kind: 'asset' };
}

/** 从 markdown 源里按出现顺序取出全部图引用（同一 src 出现几次就返回几次）。 */
export function collectFigureRefs(markdowns: readonly string[]): FigureRef[] {
  const refs: FigureRef[] = [];
  for (const markdown of markdowns) {
    IMAGE_RE.lastIndex = 0;
    for (const match of String(markdown ?? '').matchAll(IMAGE_RE)) {
      const src = match[1] ?? match[2] ?? '';
      const ref = parseFigureRef(src);
      if (ref) refs.push(ref);
    }
  }
  return refs;
}

/** 去重后的字节路径（保序，首个出现为准）。 */
export function uniqueFigurePaths(refs: readonly FigureRef[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const ref of refs) {
    if (!ref.path || seen.has(ref.path)) continue;
    seen.add(ref.path);
    paths.push(ref.path);
  }
  return paths;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 从 markdown 里删掉一条图引用（「删除引用」出口）。
 *
 * 只删这一条的 `![]()` 语法，不动图源文件与其它正文；删完把连续空行压回两行
 * 以内，避免正文里留下一个越来越大的空洞。
 */
export function removeFigureRef(markdown: string, src: string): string {
  const target = String(src ?? '').trim();
  if (!target) return markdown;
  const pattern = new RegExp(
    `!\\[[^\\]]*\\]\\(\\s*(?:<)?${escapeRegExp(target)}(?:>)?\\s*(?:(?:"[^"]*"|'[^']*'))?\\s*\\)`,
    'g',
  );
  const next = String(markdown ?? '').replace(pattern, '');
  return next
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s+$/, '\n');
}
