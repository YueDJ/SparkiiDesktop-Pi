import { describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { probePdf } from '../src/document/native-markdown.js';
import { ConnectorError } from '../src/types.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../apps/desktop/test/fixtures');

describe('real probePdf (no pdfjs mock)', () => {
  it('surfaces encrypted PDF as ConnectorError ENCRYPTED', async () => {
    await expect(probePdf(join(fixtures, 'encrypted.pdf'))).rejects.toBeInstanceOf(ConnectorError);
    await expect(probePdf(join(fixtures, 'encrypted.pdf'))).rejects.toMatchObject({
      code: 'ENCRYPTED',
      message: 'document is encrypted',
    });
  });

  it('extracts text from a real selectable PDF', async () => {
    const result = await probePdf(join(fixtures, 'electronic.pdf'));
    expect(result.pageCount).toBeGreaterThanOrEqual(1);
    expect(result.textLayer).toContain('selectable electronic contract');
    expect(result.pages[0]).toContain('Payment terms');
  });

  it('maps a corrupt PDF to the generic unreadable ConnectorError', async () => {
    await expect(probePdf(join(fixtures, 'corrupt.pdf'))).rejects.toBeInstanceOf(ConnectorError);
    await expect(probePdf(join(fixtures, 'corrupt.pdf'))).rejects.toMatchObject({
      code: 'CONNECTOR_IO',
      message: '无法读取该文件。',
    });
  });
});
