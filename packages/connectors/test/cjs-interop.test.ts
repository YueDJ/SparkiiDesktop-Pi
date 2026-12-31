import { describe, expect, it } from 'vitest';
import { unwrapCjsDefaultExport } from '../src/document/cjs-interop.js';

describe('unwrapCjsDefaultExport (source shape helper)', () => {
  it('unwraps a default-only ESM namespace produced by esbuild splitting', () => {
    const cjs = { read: () => 'ok', images: { imgElement: () => 'img' } };
    const ns = { default: cjs } as unknown as typeof cjs | { default: typeof cjs };
    const resolved = unwrapCjsDefaultExport(ns);
    expect(resolved).toBe(cjs);
    expect(typeof resolved.read).toBe('function');
    expect(typeof resolved.images.imgElement).toBe('function');
  });

  it('keeps a bare CJS object / namespace with named exports as-is', () => {
    const named = { read: () => 'named', convertToHtml: () => 'html' };
    expect(unwrapCjsDefaultExport(named)).toBe(named);
    const withUndefinedDefault = { default: undefined, read: () => 'undefined-default' };
    expect(unwrapCjsDefaultExport(withUndefinedDefault)).toBe(withUndefinedDefault);
  });
});
