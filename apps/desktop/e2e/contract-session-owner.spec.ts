import { test, expect, _electron as electron } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const desktopRoot = join(repoRoot, 'apps', 'desktop');
const fixturePdf = join(desktopRoot, 'test', 'fixtures', 'electronic.pdf');

function contractSessionTitle(fileName: string): string {
  const base = fileName.replace(/\.[^./\\]+$/, '').trim().slice(0, 20);
  return base || '合同审核';
}

function jsonlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsonlFiles(full));
    else if (entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

async function startFakePlatform(): Promise<{ server: Server; baseUrl: string }> {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'e2e-request' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/api/v1/client/login/public_key') {
      send(200, { pem });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/client/login') {
      for await (const _chunk of req) { /* drain body */ }
      send(200, {
        code: 0,
        data: {
          token: 'spk_e2e_owner_token',
          session_id: 'sess-e2e',
          expires_at: '2099-01-01T00:00:00.000Z',
          user: { id: 'u-e2e', email: 'e2e@corp.com', display_name: 'E2E User' },
        },
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/client/bootstrap') {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      send(200, {
        code: 0,
        data: {
          contract_version: '1',
          server: { base_url: `http://127.0.0.1:${port}` },
          user: { id: 'u-e2e', email: 'e2e@corp.com', display_name: 'E2E User', roles: [] },
          tenant: {
            knowledge_datasets: [],
            features: { contractReview: true },
            app_configs: { contract_review: { status: 'none' } },
            partial: false,
          },
          session: { session_id: 'sess-e2e', expires_at: '2099-01-01T00:00:00.000Z' },
          policy: {},
        },
      });
      return;
    }
    send(404, { code: 404, message: 'not found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test('logged-in (non-local) contract review: OneDrive/PDF preflight keeps session visible/openable before Pi JSONL exists and after restart', async () => {
  test.setTimeout(240_000);
  const fakePlatform = await startFakePlatform();
  const root = mkdtempSync(join(tmpdir(), 'contract-owner-e2e-'));
  const dataDir = join(root, 'data');
  const userData = join(root, 'userData');
  const oneDriveDir = join(root, 'OneDrive', '合同项目');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(userData, { recursive: true });
  mkdirSync(oneDriveDir, { recursive: true });
  const pdfName = '采购合同（OneDrive·PDF）.pdf';
  const pdfPath = join(oneDriveDir, pdfName);
  copyFileSync(fixturePdf, pdfPath);
  const sessionsDir = join(dataDir, 'pi-agent', 'sessions');
  const expectedTitle = contractSessionTitle(pdfName);

  const launch = () => electron.launch({
    args: [`--user-data-dir=${userData}`, '.'],
    cwd: desktopRoot,
    env: {
      ...process.env,
      SPARKII_DATA_DIR: dataDir,
      SPARKII_E2E_DOCUMENT: pdfPath,
      SPARKII_CONTRACT_KNOWLEDGE_DISABLED: '1',
    },
  });

  let app = await launch();
  try {
    let page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60_000 });

    // 真实非 local 登录态：走登录门 + 本机假平台（public_key/login/bootstrap），拿到平台票。
    await page.fill('input[name=platform-address]', fakePlatform.baseUrl);
    await page.fill('input[name=username]', 'e2e@corp.com');
    await page.fill('input[name=password]', 'e2e-password');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect.poll(async () => page.evaluate(async () => {
      const current = await window.sparkii.platformStatus();
      return current?.state === 'live' && Boolean(current?.baseUrl);
    }), { timeout: 60_000 }).toBe(true);
    const status = await page.evaluate(() => window.sparkii.platformStatus());
    expect(status.state).toBe('live');
    expect(status.baseUrl).toBe(fakePlatform.baseUrl);

    await page.getByTestId('agent-card-contract-review').click({ timeout: 60_000 });
    await page.getByTestId('dropzone').waitFor({ timeout: 60_000 });

    // OneDrive 中文路径 PDF 走 chooser → preflight（尚未发送任何消息，Pi JSONL 不落盘）。
    await page.getByTestId('upload').click();
    await page.getByTestId('confirm-contract-type').waitFor({ timeout: 120_000 });
    await expect(page.getByText(/会话读取失败|无权访问该会话/)).toHaveCount(0);

    const preflightState = await page.evaluate(async () => {
      const rows = await window.sparkii.listChatSessions('contract-review', { includeEmpty: true });
      const row = rows[0];
      const sessionId = row?.id;
      const got = sessionId ? await window.sparkii.getChatSession(sessionId) : null;
      const opened = sessionId ? await window.sparkii.openChatSession(sessionId) : null;
      return {
        rows,
        sessionId,
        gotId: got?.id ?? null,
        openedEntryTypes: (opened?.entries ?? []).map((entry: any) => entry.customType ?? entry.kind ?? entry.type),
      };
    });
    expect(preflightState.rows).toHaveLength(1);
    expect(preflightState.rows[0]).toMatchObject({ profileId: 'contract-review', title: expectedTitle });
    expect(preflightState.gotId).toBe(preflightState.sessionId);
    expect(preflightState.openedEntryTypes).toContain('contract_owner');
    expect(preflightState.rows[0].legacy).toBeUndefined();
    // 会话在侧栏/preflight 阶段可见（不显示读取失败/无权访问）
    await expect(page.getByTestId(`session-${preflightState.sessionId}`)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/会话读取失败|无权访问该会话/)).toHaveCount(0);
    // Pi 延迟持久化：preflight 阶段 JSONL 仍不存在（owner 靠主进程持久记录解析）
    expect(jsonlFiles(sessionsDir)).toEqual([]);

    // 重启后（同账号登录态仍在）会话可列出/读取；JSONL 仍未落盘也不丢 owner/标题。
    const sessionId = preflightState.sessionId as string;
    await app.close().catch(() => undefined);
    app = await launch();
    page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect.poll(async () => page.evaluate(async () => {
      const current = await window.sparkii.platformStatus();
      return current?.state === 'live';
    }), { timeout: 60_000 }).toBe(true);
    await page.getByTestId('agent-card-contract-review').click({ timeout: 60_000 });
    await page.getByTestId('dropzone').waitFor({ timeout: 60_000 });
    await expect(page.getByText(/会话读取失败|无权访问该会话/)).toHaveCount(0);

    const restartState = await page.evaluate(async (id: string) => {
      const rows = await window.sparkii.listChatSessions('contract-review', { includeEmpty: true });
      const got = await window.sparkii.getChatSession(id);
      const opened = await window.sparkii.openChatSession(id);
      return {
        rows,
        gotId: got?.id ?? null,
        entries: opened?.entries?.length ?? -1,
      };
    }, sessionId);
    expect(restartState.rows).toHaveLength(1);
    expect(restartState.rows[0]).toMatchObject({ id: sessionId, title: expectedTitle });
    expect(restartState.gotId).toBe(sessionId);
    expect(restartState.entries).toBe(0);
    expect(jsonlFiles(sessionsDir)).toEqual([]);
  } finally {
    await app.close().catch(() => undefined);
    await new Promise<void>((resolve) => fakePlatform.server.close(() => resolve()));
  }
});
