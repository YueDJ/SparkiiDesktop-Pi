import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReportDocx, reportConnector, renderReportOutput } from '../src/report/index.js';

describe('report', () => {
  it('returns a valid zip/docx byte buffer', async () => {
    const buf = await buildReportDocx({ title: '风险报告', sections: [{ heading: '结论', body: '通过' }], format: 'docx' });
    expect(buf.length).toBeGreaterThan(100);
    expect(buf.subarray(0, 2).toString()).toBe('PK');
  }, 15_000);
  it('renders optional section tables into the docx', async () => {
    const buf = await buildReportDocx({
      title: '合同审核报告',
      sections: [
        { heading: '结论', body: '关注付款' },
        { heading: '高风险（1）', table: { headers: ['风险项', '位置', '复核'], rows: [['付款周期过长', 'p12', '未处理']] } },
      ],
      format: 'docx',
    });
    const mammoth = await import('mammoth');
    const html = (await mammoth.convertToHtml({ buffer: buf })).value;
    expect(html).toContain('<table');
    expect(html).toContain('风险项');
    expect(html).toContain('p12');
    expect(html).toContain('关注付款');
  }, 15_000);
  it('does not accept html and does not require path schema', () => {
    const tool = reportConnector.tools.find((t) => t.name === 'report.export')!;
    expect((tool.params as { properties?: Record<string, unknown> }).properties?.html).toBeUndefined();
    expect((tool.params as any).required).not.toContain('path');
    expect((tool.params as any).properties?.path).toBeUndefined();
  });
  it('renderReportOutput returns ready-made content bytes without rebuilding', async () => {
    const bytes = Buffer.from('PK ready-docx');
    const out = await renderReportOutput({ title: 'x', format: 'docx', content: bytes.toString('base64') });
    expect(out).toEqual(bytes);
  });
  it('renderReportOutput builds docx buffer for report args', async () => {
    const buf = await renderReportOutput({ title: 'T', format: 'docx', sections: [] });
    expect(buf.subarray(0, 2).toString()).toBe('PK');
  }, 15_000);
  it('reportConnector handler is retired and writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-report-retired-'));
    const out = join(dir, 'x.docx');
    const res = await reportConnector.tools[0]!.handler({ path: out, title: 'T', format: 'docx' }, { profileId: 'p', sessionId: 's', actor: 'u', requestId: 'r' });
    expect(res).toMatchObject({ ok: false, error: { code: 'CONNECTOR_HANDLER_RETIRED' } });
    expect(existsSync(out)).toBe(false);
  });
});
