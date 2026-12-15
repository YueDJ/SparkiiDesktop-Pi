export type RenderParams = {
  path: string;
  pageStart?: number;
  pageLimit?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
  jpegQuality?: number;
};

export type RenderPage = {
  page: number;
  total: number;
  mimeType: 'image/jpeg';
  data: string;
  width: number;
  height: number;
  bytes: number;
};

export type RenderResultMeta = {
  total: number;
  pageStart: number;
  pageLimit: number;
  renderedPages: Array<{ page: number; width: number; height: number; bytes: number; quality?: number }>;
  truncated: boolean;
  remainingPages: number;
  nextPage?: number | null;
};

export type RenderResult = RenderResultMeta & { pages: RenderPage[] };

export type RpcFrame =
  | { id: string; method: 'parse'; params: { path: string; modules: string[]; total?: number } }
  | { id: string; method: 'render'; params: RenderParams }
  | { id: string; method: 'render_page'; params: RenderPage & { quality?: number } }
  | { id: string; method: 'shutdown' }
  | { id: string; method: 'progress'; params: { page: number; total: number } }
  | { id: string; result: { markdown: string; pages: Array<{ page: number; score: number }> } }
  | { id: string; result: RenderResultMeta }
  | { id: string; error: { code: string; message: string } };

export type ParseParams = { path: string; modules: string[]; total?: number };
export type ParseResult = { markdown: string; pages: Array<{ page: number; score: number }> };
export type ParseProgress = { page: number; total: number };

export type RpcStreams = {
  stdin: { write: (chunk: string) => unknown };
  stdout: { on: (event: 'data', listener: (chunk: Buffer | string) => void) => unknown };
};

export function encodeLine(frame: RpcFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

export function splitLines(buffer: string): { frames: unknown[]; rest: string } {
  const parts = buffer.split('\n');
  const rest = parts.pop() ?? '';
  const frames: unknown[] = [];
  for (const line of parts) {
    if (line.trim().length === 0) continue;
    try {
      frames.push(JSON.parse(line));
    } catch {
      // Malformed complete lines are skipped so one bad frame cannot crash the client.
    }
  }
  return { frames, rest };
}

function chunkToString(chunk: Buffer | string): string {
  return typeof chunk === 'string' ? chunk : chunk.toString('utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export class ParseRpcError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ParseRpcError';
    this.code = code;
  }
}

type PendingParse = {
  kind: 'parse';
  resolve: (result: ParseResult) => void;
  reject: (error: Error) => void;
  onProgress?: (progress: ParseProgress) => void;
};

type PendingRender = {
  kind: 'render';
  resolve: (result: RenderResult) => void;
  reject: (error: Error) => void;
  pages: RenderPage[];
  meta?: RenderResultMeta;
  onPage?: (page: RenderPage) => void;
};

type Pending = PendingParse | PendingRender;

export class DocumentParseClient {
  private rest = '';
  private seq = 0;
  private readonly stdin: RpcStreams['stdin'];
  private readonly pending = new Map<string, Pending>();

  constructor(streams: RpcStreams) {
    this.stdin = streams.stdin;
    streams.stdout.on('data', (chunk) => {
      const split = splitLines(this.rest + chunkToString(chunk));
      this.rest = split.rest;
      for (const frame of split.frames) {
        this.dispatch(frame);
      }
    });
  }

  parse(
    params: ParseParams,
    onProgress?: (progress: ParseProgress) => void,
  ): Promise<ParseResult> {
    const id = this.nextId();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { kind: 'parse', resolve, reject, onProgress });
      this.stdin.write(encodeLine({ id, method: 'parse', params }));
    });
  }

  render(
    params: RenderParams,
    onPage?: (page: RenderPage) => void,
  ): Promise<RenderResult> {
    const id = this.nextId();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { kind: 'render', resolve, reject, pages: [], onPage });
      this.stdin.write(encodeLine({ id, method: 'render', params }));
    });
  }

  shutdown(): Promise<void> {
    const id = this.nextId();
    this.stdin.write(encodeLine({ id, method: 'shutdown' }));
    return Promise.resolve();
  }

  private nextId(): string {
    this.seq += 1;
    return String(this.seq);
  }

  private dispatch(frame: unknown): void {
    if (!isRecord(frame) || typeof frame.id !== 'string') return;
    const pending = this.pending.get(frame.id);
    if (!pending) return;

    if (frame.method === 'progress' && isRecord(frame.params)) {
      if (pending.kind !== 'parse') return;
      const page = frame.params.page;
      const total = frame.params.total;
      if (typeof page === 'number' && typeof total === 'number') {
        pending.onProgress?.({ page, total });
      }
      return;
    }

    if (frame.method === 'render_page' && isRecord(frame.params)) {
      if (pending.kind !== 'render') return;
      const p = frame.params;
      if (
        typeof p.page !== 'number' || typeof p.total !== 'number'
        || typeof p.data !== 'string' || p.mimeType !== 'image/jpeg'
        || typeof p.width !== 'number' || typeof p.height !== 'number'
        || typeof p.bytes !== 'number'
      ) return;
      const page: RenderPage = {
        page: p.page,
        total: p.total,
        mimeType: 'image/jpeg',
        data: p.data,
        width: p.width,
        height: p.height,
        bytes: p.bytes,
      };
      pending.pages.push(page);
      pending.onPage?.(page);
      return;
    }

    if (isRecord(frame.result)) {
      if (pending.kind === 'parse' && typeof frame.result.markdown === 'string' && Array.isArray(frame.result.pages)) {
        this.pending.delete(frame.id);
        pending.resolve({
          markdown: frame.result.markdown,
          pages: frame.result.pages as ParseResult['pages'],
        });
        return;
      }
      if (pending.kind === 'render' && Array.isArray(frame.result.renderedPages) && typeof frame.result.total === 'number') {
        const r = frame.result;
        this.pending.delete(frame.id);
        pending.resolve({
          total: r.total as number,
          pageStart: typeof r.pageStart === 'number' ? r.pageStart : pending.pages[0]?.page ?? 1,
          pageLimit: typeof r.pageLimit === 'number' ? r.pageLimit : pending.pages.length,
          renderedPages: r.renderedPages as RenderResultMeta['renderedPages'],
          truncated: r.truncated === true,
          remainingPages: typeof r.remainingPages === 'number' ? r.remainingPages : 0,
          nextPage: typeof r.nextPage === 'number' ? r.nextPage : null,
          pages: pending.pages,
        });
        return;
      }
    }

    if (isRecord(frame.error)) {
      this.pending.delete(frame.id);
      const message = typeof frame.error.message === 'string' ? frame.error.message : 'document parse failed';
      const code = typeof frame.error.code === 'string' ? frame.error.code : 'PARSE_FAILED';
      pending.reject(new ParseRpcError(code, message));
    }
  }
}
