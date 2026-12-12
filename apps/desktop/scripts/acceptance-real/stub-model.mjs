// Deterministic OpenAI-compatible model stub for the acceptance run. It does
// exactly two things: ask for one knowledge.search call, then answer. This is
// how a real model would behave, without needing a vendor key on the test box.
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';

const PORT = Number(process.env.STUB_PORT || 8899);
const LOG = process.env.STUB_LOG || 'stub-model.log';
const QUERY = process.env.STUB_QUERY || '质量奖罚制度';
const TOOL_NAME = process.env.STUB_TOOL || 'knowledge_search';

function log(rec) {
  appendFileSync(LOG, `${JSON.stringify(rec)}\n`);
}

const sse = (res, chunks, done = true) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  if (done) res.write('data: [DONE]\n\n');
  res.end();
};

const chunkOf = (delta, finish = null, id = 'chatcmpl-stub') => ({
  id,
  object: 'chat.completion.chunk',
  created: Math.floor(Date.now() / 1000),
  model: 'deepseek-v4-flash',
  choices: [{ index: 0, delta, finish_reason: finish }],
});

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-v4-flash', object: 'model' }] }));
      return;
    }
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const sawToolResult = messages.some((m) => m.role === 'tool');
    const tools = (body.tools ?? []).map((t) => t?.function?.name).filter(Boolean);
    log({ at: Date.now(), url: req.url, stream: Boolean(body.stream), messages: messages.map((m) => m.role), tools, sawToolResult });

    if (!sawToolResult && tools.includes(TOOL_NAME)) {
      const args = JSON.stringify({ query: QUERY, topK: 3 });
      if (body.stream) {
        sse(res, [
          chunkOf({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_stub_1', type: 'function', function: { name: TOOL_NAME, arguments: '' } }] }),
          chunkOf({ tool_calls: [{ index: 0, function: { arguments: args } }] }),
          chunkOf({}, 'tool_calls'),
        ]);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-stub',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'deepseek-v4-flash',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: '', tool_calls: [{ id: 'call_stub_1', type: 'function', function: { name: TOOL_NAME, arguments: args } }] },
            finish_reason: 'tool_calls',
          }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
      }
      return;
    }

    const answer = '已按检索到的条款汇总：制度要求按《工程质量奖罚制度》执行奖罚，并坚持施工过程中的“五不施工”。';
    if (body.stream) {
      const parts = answer.match(/.{1,12}/gu) ?? [answer];
      const out = [chunkOf({ role: 'assistant', content: '' })];
      for (const part of parts) out.push(chunkOf({ content: part }));
      out.push(chunkOf({}, 'stop'));
      sse(res, out);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'deepseek-v4-flash',
        choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
      }));
    }
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`stub model on http://127.0.0.1:${PORT}/v1 (log ${LOG})`));
