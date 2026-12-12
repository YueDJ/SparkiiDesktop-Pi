/**
 * 聊天面板 fork 白名单检查器（招标雷达 × 标书写作）。
 *
 * 两份对话区是**物理副本**（agents 各自独立，不许 import 平台组件），所以正文必须逐字
 * 一致；而真正的、用户可见的差异 100% 发生在**宿主接线层**（哪个宿主给组件接了哪几根
 * 线）。历史教训：把雷达宿主的 `sanitizeOutgoing={redactContactData}` 删掉，全仓库测试
 * 仍然全绿 —— 正文一致不等于产品一致。
 *
 * 因此这里检查两层：
 *   1. **正文结构**：按「声明块」比较，而不是按行号；差异报"哪个声明块不同"；
 *   2. **props 契约**：类型里的每个 prop 都必须在 fixtures/chat-fork-allowlist.json 里
 *      登记（必在 / 可选 / 禁止 / 谁接线），每条都带理由。
 * 外加导出面、导入图、安全绑定，以及防止白名单退化的一组合规闸（antiVacuity）。
 *
 * ── 先读这一条：**检查器绿 ≠ 接线对** ─────────────────────────────────────
 * 本检查器比对的是 **prop 名与接线**，**不比对取值**。除了 `sanitizeOutgoing`
 * （白名单里 `security: true` + `valueIdentifier: 'redactContactData'`，另有
 * `tender-radar-chat-privacy-wiring.test.tsx` 从宿主发一条含手机号的消息做行为兜底）
 * 之外，某个已登记 prop 被传了错的值（传 null、传错函数、含义被改掉）这里**抓不到**。
 * 所以不要把“这个测试绿了”当成“接线是对的”：它只保证“该有的线在、不该有的线没有”。
 *
 * ── antiVacuity 四条（防止白名单退化成“整组件放行”）────────────────────
 * 这四条不是可选的风格题，是这份白名单还能叫白名单的前提：
 *   ①**每个 prop 都必须在白名单里登记**（`everyPropInTypeMustBeListed`）：类型里出现
 *     未登记的 prop 即红 —— 新能力必须做一次显式决策，不能悄悄漏网。
 *   ②**每侧 `required` 条数不低于阈值**（`minRequiredPerSide`）：防人把 required 一条条
 *     改成 optional 就“全放行”；阈值只能上调，下调要走 PR 显式 diff。
 *   ③**每条理由不能是空话**（`reasonMinLength` + `reasonDenylist`）：理由太短或命中
 *     “不同 / 分叉 / fork / 历史原因 / TODO”之类的空话即红 —— 不带理由的例外就是后门。
 *   ④**不许 `debt` 宽限条目**（`debt: []`）：宽限会变永久，今天是“先放过”，明天就是
 *     “为什么不能放过”。要么删掉，要么现在就绿。
 * 没有这四条，白名单可以退化成“整组件放行”（或者把 required 删光、理由写成“历史原因”），
 * 检查器就变成了绿漆：看起来在拦，实际什么都不拦。
 *
 * ── 为什么用 TypeScript 编译器 API 而不是正则 ────────────────────────────────
 * `ts.createSourceFile` + AST，**不做类型检查**（不建 Program，不需要 node_modules 里
 * 的 d.ts）。正则版本在原型阶段踩过的坑，以及本实现已知的**误报 / 漏报**：
 *
 * 1. **JSX 嵌套**：`emptyCopy={{ hint: '…' }}`、`headerExtra={chatHeadExtra}` 这类花括号
 *    里带对象的属性，按行正则会漏或串行（`suggestions={[` 之后数组元素的 `label:` 会被
 *    当成 JSX 属性）；AST 不会。反过来说，本检查器只看 `JsxAttribute` 的**名字**，不看
 *    值，所以把某个 prop 的值改坏（类型错、传 null）它抓不到 —— 那归 tsc 与单元测试。
 * 2. **`{...props}` 透传**：标书的真实调用是 `bid-chat.tsx` 里的
 *    `<StandardChatSurface {...props} onSessionCreated={…} />`，只看这一层会只看到 1 个
 *    属性、把标书的 8 条 required 全判成"没传"。本实现按 `passthrough` 声明把包装层
 *    的属性**并进**宿主的属性集（见 `hostAttributes`）。
 * 3. **条件传参**（`{...(cond ? {a:1} : {})}`）：两侧今天都没有；将来出现时本检查器报
 *    "无法静态判定"而不是静默跳过。
 * 4. **测试文件里的调用点**：`tender-radar-*.test.tsx` 直接渲染组件并传 `api` /
 *    `suggestions`。接线检查只看 `hosts` 声明的**生产**调用点，否则测试会污染结论。
 * 5. **同一组件多次调用**：今天各 1 处；本实现对同一 tag 的多个调用点取**并集**。
 * 6. **注释模板**：FORKED-* 六个键只校验存在 + `ALLOWED-PARAMS` 与白名单一致（所以"注释
 *    写错事实"这一半能抓到），注释正文的其余叙述仍是自由文本，写错了抓不到。
 *    `LAST-SYNCED` 与 git 时间比对会带来时钟/CI 误报，故意不做。
 * 7. **第三副本**：平台 `src/surface/standard-chat.tsx` 不在本条 pair 里。不要改成"通配
 *    某目录下所有 chat 副本"，那会把平台副本的 11 个缺失 props 全算成红。
 * 8. **props 类型本身**：本检查器只认 `StandardChatProps = AgentSurfaceProps & { … }` 这个
 *    形状；如果哪天改成 `interface extends`，`propsInType` 会拿不到成员并直接报错（fail
 *    fast），而不是静默返回空集合。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP = resolve(TEST_DIR, '..');
const REPO = resolve(DESKTOP, '..', '..');
const ALLOWLIST_FILE = join(DESKTOP, 'test', 'fixtures', 'chat-fork-allowlist.json');

type SideName = 'radar' | 'bid';
type Presence = 'both' | SideName | 'none';
type ExportKind = 'value' | 'type' | 'type-reexport' | 'default';

interface SideConfig {
  file: string;
  export: string;
  implExport: string;
  hosts: string[];
  hostTag: string;
  passthrough: string[];
  profile: string;
}
interface ExportEntry {
  name: string;
  kind: ExportKind;
  radar: 'required' | 'forbidden';
  bid: 'required' | 'forbidden';
  importerRequired: boolean;
  structurallyEqual?: boolean;
  usedBy?: string;
  aliasOf?: string;
  reason?: string;
}
interface PropEntry {
  name: string;
  inType: 'both' | SideName;
  passedBy: Presence;
  state: 'required' | 'optional' | 'forbidden';
  action: 'keep' | 'delete';
  pair?: string;
  security?: boolean;
  guard?: string;
  valueIdentifier?: string;
  reason: string;
}
interface ForbiddenEntry { side: SideName; prop: string; why: string }
interface PairConfig {
  id: string;
  sides: Record<SideName, SideConfig>;
  body: {
    rule: string;
    normalizations: string[];
    headerFields: string[];
    requiredDeclarations: string[];
    divergentBlocks: { name: string; reason: string }[];
  };
  exports: ExportEntry[];
  props: PropEntry[];
  forbidden: ForbiddenEntry[];
  antiVacuity: {
    everyPropInTypeMustBeListed: boolean;
    minRequiredPerSide: number;
    reasonMinLength: number;
    reasonDenylist: string[];
    staleEntriesAreRed: boolean;
    debt: { item: string }[];
  };
}
interface Allowlist { version: number; pairs: PairConfig[] }

const allowlist = JSON.parse(readFileSync(ALLOWLIST_FILE, 'utf8')) as Allowlist;
const pair = allowlist.pairs[0];
const SIDES: SideName[] = ['radar', 'bid'];

// ── 路径与源码 ────────────────────────────────────────────────────────────────
const abs = (repoRelPath: string) => resolve(REPO, repoRelPath);
const rel = (absolutePath: string) => relative(REPO, absolutePath).split('\\').join('/');

const sourceCache = new Map<string, ts.SourceFile>();
function sourceOf(repoRelPath: string): ts.SourceFile {
  const file = abs(repoRelPath);
  const cached = sourceCache.get(file);
  if (cached) return cached;
  const parsed = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  sourceCache.set(file, parsed);
  return parsed;
}

/** apps/desktop 下所有 .ts/.tsx（跳过构建产物与依赖）。 */
function desktopSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'dist-electron' || entry.name === 'build' || entry.name === 'native') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(rel(full));
    }
  };
  walk(DESKTOP);
  return out;
}

/** 模块说明符 → 真实文件（TS 里写 `.js`，磁盘上是 `.ts`/`.tsx`；还有 index）。 */
function resolveModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(abs(fromFile)), specifier);
  const candidates = [
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    `${base}.ts`,
    `${base}.tsx`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* next */ }
  }
  return null;
}

// ── 正文：按声明块比较 ────────────────────────────────────────────────────────
interface Block { key: string; text: string }

/**
 * 归一化：只去掉 src 相对深度差异（前导注释靠 AST 天然去掉）。
 *
 * 导出别名不参与正文比较："末尾那个别名"本来就是白名单允许存在的一处差异，名字与存在性
 * 由 C2 按 `exports` 管 —— bid 删掉死别名后两侧别名行数不同，但正文仍须逐字一致，
 * 所以别名声明块直接跳过。
 */
function normalizeBlockText(text: string): string {
  return text.replace(/(?:\.\.\/)+src\//g, 'SRC/');
}

function isAliasBlock(text: string): boolean {
  return /^export const (\w+) = StandardChatSurface;$/.test(text);
}

function declarationBlocks(repoRelPath: string): Block[] {
  const file = sourceOf(repoRelPath);
  const blocks: Block[] = [];
  for (const statement of file.statements) {
    const text = statement.getText(file);
    if (ts.isImportDeclaration(statement)) {
      // key 也要归一化：import 深度是允许的唯一机械差异，否则“哪个声明块不同”会一直报 import。
      blocks.push({ key: `import:${normalizeBlockText(statement.moduleSpecifier.getText(file))}`, text: normalizeBlockText(text) });
    } else if (ts.isExportDeclaration(statement)) {
      blocks.push({ key: `reexport:${text.replace(/\s+/g, ' ')}`, text: normalizeBlockText(text) });
    } else if (ts.isExportAssignment(statement)) {
      blocks.push({ key: 'default', text: normalizeBlockText(text) });
    } else if (ts.isFunctionDeclaration(statement)) {
      blocks.push({ key: statement.name?.text ?? '(anonymous function)', text: normalizeBlockText(text) });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        // 导出别名归 C2 管（名字 / 存在性 / 导入方），正文比较不看它。
        if (isAliasBlock(text)) break;
        blocks.push({ key: declaration.name.getText(file), text: normalizeBlockText(text) });
        break;
      }
    } else if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
      blocks.push({ key: statement.name?.text ?? '(unnamed)', text: normalizeBlockText(text) });
    } else {
      const firstLine = text.split('\n')[0].slice(0, 60);
      blocks.push({ key: `statement:${firstLine}`, text: normalizeBlockText(text) });
    }
  }
  return blocks;
}

/** 顶层声明名（用于 requiredDeclarations）。 */

// ── 导出面 ────────────────────────────────────────────────────────────────────
interface ExportInfo { kind: ExportKind }

function exportsOf(repoRelPath: string): Map<string, ExportInfo> {
  const file = sourceOf(repoRelPath);
  const out = new Map<string, ExportInfo>();
  const isExported = (node: ts.Node) => ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement)) { out.set('default', { kind: 'default' }); continue; }
    if (ts.isExportDeclaration(statement)) {
      // `export type { X }` 走 ExportDeclaration，没有 modifier —— 单独分支，否则会静默漏掉。
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) out.set(element.name.text, { kind: 'type-reexport' });
      }
      continue;
    }
    if (!isExported(statement)) continue;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) out.set(declaration.name.getText(file), { kind: 'value' });
    } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
      if (statement.name) out.set(statement.name.text, { kind: 'value' });
    } else if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      out.set(statement.name.text, { kind: 'type' });
    }
  }
  return out;
}

interface ImportRecord { from: string; target: string; localName: string }

// 解析 apps/desktop 全部源码是件重活（几百个文件）：只算一次，并给调用方留长超时。
let importCache: ImportRecord[] | null = null;

function importsOfDesktop(): ImportRecord[] {
  if (importCache) return importCache;
  const records: ImportRecord[] = [];
  for (const repoRelPath of desktopSources()) {
    const file = sourceOf(repoRelPath);
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const resolved = resolveModule(repoRelPath, node.moduleSpecifier.text);
        if (resolved) {
          const clause = node.importClause;
          if (clause?.name) records.push({ from: repoRelPath, target: resolved, localName: 'default' });
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const element of clause.namedBindings.elements) {
              records.push({ from: repoRelPath, target: resolved, localName: (element.propertyName ?? element.name).getText(file) });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  importCache = records;
  return records;
}

// ── props：类型 + 宿主接线 ────────────────────────────────────────────────────
/** `StandardChatProps = AgentSurfaceProps & { … }` → 成员名（PropertySignature + MethodSignature）。 */
function propsInType(repoRelPath: string): Set<string> {
  const file = sourceOf(repoRelPath);
  const alias = file.statements.find((s): s is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(s) && s.name.text === 'StandardChatProps');
  if (!alias) throw new Error(`${repoRelPath}: 找不到 type StandardChatProps（检查器只认这个形状，fail fast）`);
  const names = new Set<string>();
  const collectRefs: string[] = [];
  const walk = (node: ts.TypeNode) => {
    if (ts.isIntersectionTypeNode(node)) { for (const part of node.types) walk(part); return; }
    if (ts.isTypeLiteralNode(node)) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) || ts.isMethodSignature(member)) names.add(member.name.getText(file));
      }
      return;
    }
    if (ts.isTypeReferenceNode(node)) { collectRefs.push(node.typeName.getText(file)); }
  };
  walk(alias.type);
  // AgentSurfaceProps 来自 contract.ts：把它也算进"类型里的 prop"，否则基线 6 条会绕过全量登记。
  for (const refName of collectRefs) {
    const contract = 'apps/desktop/src/surface/contract.ts';
    const contractFile = sourceOf(contract);
    const aliasNode = contractFile.statements.find((s): s is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(s) && s.name.text === refName);
    if (aliasNode) { walk(aliasNode.type); continue; }
    const interfaceNode = contractFile.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === refName);
    if (!interfaceNode) throw new Error(`${repoRelPath}: props 引用的 ${refName} 在 contract.ts 里找不到`);
    for (const member of interfaceNode.members) {
      if (ts.isPropertySignature(member) || ts.isMethodSignature(member)) names.add(member.name.getText(contractFile));
    }
  }
  return names;
}

interface HostWiring {
  attributes: Set<string>;
  /** 属性名 → 初始化表达式文本（用于安全绑定检查）。 */
  initializers: Map<string, string>;
  unresolvedSpreads: string[];
}

function hostAttributes(sideName: SideName, side: SideConfig): HostWiring {
  const attributes = new Set<string>();
  const initializers = new Map<string, string>();
  const unresolvedSpreads: string[] = [];
  const readElement = (repoRelPath: string, tag: string) => {
    const file = sourceOf(repoRelPath);
    const spreads: string[] = [];
    const visit = (node: ts.Node) => {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(file) === tag) {
        for (const property of node.attributes.properties) {
          if (ts.isJsxAttribute(property)) {
            const name = property.name.getText(file);
            attributes.add(name);
            if (property.initializer) initializers.set(name, property.initializer.getText(file));
          } else {
            // `{...props}` → "props"；`{...(cond ? {a:1} : {})}` 这种会留在名单里被报红。
            spreads.push(property.getText(file).replace(/[{}]|\s/g, '').replace(/^\.\.\./, ''));
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return spreads;
  };

  const hostSpreads = side.hosts.flatMap((host) => readElement(host, side.hostTag));
  // `{...props}` 透传：真实属性集在包装层的那次调用上（见文件头“漏报清单”第 2 条）。
  // 标书宿主自身没有 spread（spread 在 bid-chat.tsx），所以只要声明了 passthrough 就要读。
  const wrapperSpreads = side.passthrough.flatMap((wrapper) => readElement(wrapper, side.implExport));
  for (const spread of [...hostSpreads, ...wrapperSpreads]) {
    if (spread !== 'props') unresolvedSpreads.push(`${sideName}: 调用点上有无法静态判定的 {...${spread}}`);
  }
  if (hostSpreads.length > 0 && side.passthrough.length === 0) {
    unresolvedSpreads.push(`${sideName}: ${side.hostTag} 上有 {...spread} 但没有声明 passthrough`);
  }
  return { attributes, initializers, unresolvedSpreads };
}

/** 权限方式的静态值：字面量，或同文件里的 `const X = '…'`。 */
function staticStringValue(repoRelPath: string, expressionText: string): string | null {
  const literal = expressionText.match(/^['"]([^'"]+)['"]$/);
  if (literal) return literal[1];
  const identifier = expressionText.match(/^\{?\s*([A-Za-z_$][\w$]*)\s*\}?$/);
  if (!identifier) return null;
  const file = sourceOf(repoRelPath);
  let found: string | null = null;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === identifier[1] && node.initializer && ts.isStringLiteral(node.initializer)) {
      found = node.initializer.text;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** profile YAML 里的 allowedPermissionModes（只有一个行内数组，不需要 YAML 解析器）。 */
function allowedPermissionModes(profilePath: string): string[] {
  const raw = readFileSync(abs(profilePath), 'utf8');
  const match = raw.match(/^allowedPermissionModes:\s*\[([^\]]*)\]/m);
  if (!match) throw new Error(`${profilePath}: 没有 allowedPermissionModes 行内数组（检查器依赖这个写法）`);
  return match[1].split(',').map((value) => value.trim()).filter(Boolean);
}

function headerField(source: string, field: string): string | null {
  const match = source.match(new RegExp(`^ \\* ${field}:\\s*(.+)$`, 'm'));
  return match ? match[1].trim() : null;
}

// ── 报告工具 ──────────────────────────────────────────────────────────────────
function format(problems: string[]): string {
  return problems.length === 0 ? '' : `\n${problems.map((problem) => `  - ${problem}`).join('\n')}\n`;
}

function expectClean(rule: string, problems: string[]) {
  expect(problems, `${rule} 有 ${problems.length} 处不符合白名单：${format(problems)}`).toEqual([]);
}

// ── C1 正文结构 ───────────────────────────────────────────────────────────────
describe('C1 正文：两条 fork 副本按声明块一致', () => {
  it('白名单自身是合法结构（拼错字段名即红，fail fast）', () => {
    expect(allowlist.version).toBe(1);
    expect(pair.id).toBe('chat-surface/radar-vs-bid');
    expect(pair.body.rule).toBe('declarations-identical');
    for (const side of SIDES) expect(pair.sides[side].file, side).toMatch(/\.tsx$/);
    expect(new Set(pair.props.map((prop) => prop.name)).size).toBe(pair.props.length);
  });

  it('归一化后两侧的声明块序列完全相同', () => {
    const problems: string[] = [];
    const blocks = { radar: declarationBlocks(pair.sides.radar.file), bid: declarationBlocks(pair.sides.bid.file) };
    const divergent = new Set(pair.body.divergentBlocks.map((block) => block.name));
    const max = Math.max(blocks.radar.length, blocks.bid.length);
    for (let index = 0; index < max; index += 1) {
      const radar = blocks.radar[index];
      const bid = blocks.bid[index];
      if (!radar || !bid) {
        problems.push(`第 ${index + 1} 个声明块只在一侧存在：${radar?.key ?? bid?.key}`);
        continue;
      }
      if (radar.key !== bid.key) {
        problems.push(`第 ${index + 1} 个声明块的名字不同：radar=${radar.key} bid=${bid.key}`);
        continue;
      }
      if (divergent.has(radar.key)) continue;
      if (radar.text !== bid.text) problems.push(`声明块 ${radar.key} 两侧正文不同（这是复制粘贴漂移，不是接线差异）`);
    }
    expectClean('C1', problems);
  });

  it('requiredDeclarations 两侧都在（防止白名单宽到"整块功能允许消失"）', () => {
    const problems: string[] = [];
    const known = new Set(pair.body.requiredDeclarations);
    for (const side of SIDES) {
      const blocks = declarationBlocks(pair.sides[side].file);
      const names = new Set<string>();
      for (const block of blocks) {
        if (block.key.startsWith('import:') || block.key.startsWith('statement:') || block.key === 'default' || block.key === 'CHAT_ALIAS') continue;
        if (block.key.startsWith('reexport:')) {
          // `export type { AssistantChatEntry }` —— 再导出也算“该在的一侧在”。
          for (const name of block.key.match(/\{([^}]*)\}/g)?.[0].replace(/[{}]/g, '').split(',').map((part) => part.trim()) ?? []) {
            if (name) names.add(name);
          }
          continue;
        }
        names.add(block.key);
      }
      for (const required of pair.body.requiredDeclarations) {
        if (!names.has(required)) problems.push(`${side} 缺少必需的声明块 ${required}`);
      }
      // 反向：两侧共有的每个声明块都要登记，否则新增一块功能可以悄悄溜过白名单。
      for (const name of names) {
        if (!known.has(name)) problems.push(`${side} 的声明块 ${name} 没有登记进 requiredDeclarations`);
      }
    }
    expectClean('C1 requiredDeclarations', problems);
  });

  it('顶部 FORKED 六个字段都在，且 ALLOWED-PARAMS 与白名单一致', () => {
    const problems: string[] = [];
    const divergence = pair.props
      .filter((prop) => prop.action === 'keep' && (prop.passedBy === 'radar' || prop.passedBy === 'bid'))
      .map((prop) => prop.name)
      .sort();
    for (const side of SIDES) {
      const raw = readFileSync(abs(pair.sides[side].file), 'utf8');
      const values = new Map<string, string | null>();
      for (const field of pair.body.headerFields) {
        const value = headerField(raw, field);
        values.set(field, value);
        if (!value) problems.push(`${side} 的 FORKED 注释缺少字段 ${field}`);
      }
      const declared = values.get('ALLOWED-PARAMS');
      if (declared) {
        const declaredSet = declared.split(',').map((name) => name.trim()).filter(Boolean).sort();
        if (declaredSet.join(',') !== divergence.join(',')) {
          problems.push(`${side} 的 ALLOWED-PARAMS 与白名单不一致：注释=${declaredSet.join(',')} 白名单=${divergence.join(',')}`);
        }
      }
    }
    expectClean('C1 FORKED 注释模板', problems);
  });
});

// ── C2 导出面 + 导入图 ────────────────────────────────────────────────────────
describe('C2 导出面：该有的一侧有，该禁的一侧禁，别名必须有人用', () => {
  // 导入图要 AST 解析 apps/desktop 的几百个文件（不做字符串 grep），首次约 2–3s；
  // 全仓套件并行时给宽一点，避免被 vitest 的 5s 默认超时误杀。
  it('导出集合与白名单逐条对齐', () => {
    const problems: string[] = [];
    const imports = importsOfDesktop();
    for (const side of SIDES) {
      const actual = exportsOf(pair.sides[side].file);
      const expected = new Map(pair.exports.map((entry) => [entry.name, entry]));
      for (const [name, entry] of expected) {
        const rule = entry[side];
        if (rule === 'required' && !actual.has(name)) problems.push(`${side} 缺少必需的导出 ${name}`);
        if (rule === 'forbidden' && actual.has(name)) {
          const target = abs(pair.sides[side].file);
          const importers = imports.filter((record) => record.target === target && record.localName === name && !record.from.startsWith(`${rel(target)}`));
          problems.push(`${side} 不该导出 ${name}（死导出：导入方 ${importers.length} 个${entry.reason ? `；${entry.reason}` : ''}）`);
        }
      }
      for (const [name, info] of actual) {
        const entry = expected.get(name);
        if (!entry) { problems.push(`${side} 导出了未登记的 ${name}（${info.kind}）——新能力必须显式登记并写理由`); continue; }
        if (entry.kind !== info.kind) problems.push(`${side} 的导出 ${name} 类型是 ${info.kind}，白名单写的是 ${entry.kind}`);
      }
      // "只在一边"的唯一正当理由是有人用它。
      for (const entry of pair.exports) {
        if (!entry.importerRequired) continue;
        const target = abs(pair.sides[side].file);
        const importers = imports.filter((record) => record.target === target && record.localName === entry.name && record.from !== rel(target));
        if (entry[side] === 'required' && importers.length === 0) problems.push(`${side} 的 ${entry.name} 声明为 importerRequired，但没有任何导入方`);
      }
    }
    expectClean('C2', problems);
  }, 30_000);
});

// ── C3 props 契约 ────────────────────────────────────────────────────────────
describe('C3 props 契约：类型里的每个 prop 都要有人接线或写明理由', () => {
  it('props 全量登记、必在项存在、死 prop 不得留在类型里', () => {
    const problems: string[] = [];
    const listed = new Map(pair.props.map((entry) => [entry.name, entry]));
    for (const side of SIDES) {
      const inType = propsInType(pair.sides[side].file);
      if (pair.antiVacuity.everyPropInTypeMustBeListed) {
        for (const name of inType) {
          const entry = listed.get(name);
          if (!entry) problems.push(`${side} 的类型里有未登记的 prop ${name}（新能力必须显式决策：必在/可选/禁止 + 理由）`);
          else if (entry.inType !== 'both' && entry.inType !== side) problems.push(`${side} 的类型里有 ${name}，但白名单写它只在 ${entry.inType} 侧`);
        }
      }
      for (const entry of pair.props) {
        if (entry.inType !== 'both' && entry.inType !== side && inType.has(entry.name)) {
          problems.push(`${side} 不该有 ${entry.name}（白名单 inType=${entry.inType}）`);
        }
      }
    }
    // 死 prop：类型里还在就是红（一次报一条，不按侧重复）。
    for (const entry of pair.props) {
      if (entry.action !== 'delete') continue;
      const stillThere = SIDES.filter((s) => (entry.inType === 'both' || entry.inType === s) && propsInType(pair.sides[s].file).has(entry.name));
      if (stillThere.length > 0) problems.push(`死 prop ${entry.name} 还留在 ${stillThere.join('+')} 的类型与正文里：${entry.reason}`);
    }
    expectClean('C3 props 登记', problems);
  });

  it('antiVacuity：每侧 required ≥ 阈值、每条理由都写实、没有 debt 宽限', () => {
    const problems: string[] = [];
    const { minRequiredPerSide, reasonMinLength, reasonDenylist, debt } = pair.antiVacuity;
    for (const side of SIDES) {
      const required = pair.props.filter((prop) => prop.state === 'required' && (prop.passedBy === 'both' || prop.passedBy === side));
      if (required.length < minRequiredPerSide) {
        problems.push(`${side} 只有 ${required.length} 条 required（阈值 ${minRequiredPerSide}）—— 把整侧改成 optional 就是放行整组件`);
      }
      for (const prop of pair.props) {
        if (prop.state === 'required' && prop.passedBy === 'none') problems.push(`${side}: ${prop.name} 声明为 required 但没有任何宿主接线`);
      }
    }
    const reasons: { label: string; reason?: string }[] = [
      ...pair.props.map((prop) => ({ label: `prop:${prop.name}`, reason: prop.reason })),
      ...pair.exports.map((entry) => ({ label: `export:${entry.name}`, reason: entry.reason })),
      ...pair.forbidden.map((entry) => ({ label: `forbidden:${entry.side}/${entry.prop}`, reason: entry.why })),
      ...pair.body.divergentBlocks.map((entry) => ({ label: `body:${entry.name}`, reason: entry.reason })),
    ];
    for (const { label, reason } of reasons) {
      if (!reason || reason.trim().length < reasonMinLength) problems.push(`${label} 的理由太短或为空（至少 ${reasonMinLength} 字）`);
      else if (reasonDenylist.some((word) => reason.toLowerCase().includes(word.toLowerCase()))) problems.push(`${label} 的理由是空话（命中禁用词）`);
    }
    if (debt.length > 0) problems.push(`不接受 debt 宽限条目（${debt.length} 条）：宽限会变永久，要么删掉，要么现在就绿`);
    expectClean('C3 antiVacuity', problems);
  });

  it('成对参数同进同出（detailLevel / onDetailLevelChange）', () => {
    const problems: string[] = [];
    for (const prop of pair.props.filter((entry) => entry.pair)) {
      const twin = pair.props.find((entry) => entry.name === prop.pair);
      if (!twin) { problems.push(`${prop.name} 的 pair 指向未登记的 ${prop.pair}`); continue; }
      if (twin.pair !== prop.name) problems.push(`${prop.pair} 没有反向声明 pair=${prop.name}`);
      if (twin.passedBy !== prop.passedBy) problems.push(`${prop.name} 与 ${prop.pair} 的 passedBy 不同（${prop.passedBy} vs ${twin.passedBy}），受控与非受控不能混用`);
    }
    expectClean('C3 pair', problems);
  });
});

// ── C4 宿主接线 ──────────────────────────────────────────────────────────────
describe('C4 宿主接线：谁传了哪几根线，就是用户看到的那几处差异', () => {
  it('两侧宿主的 JSX 属性集与 passedBy / forbidden 完全一致', () => {
    const problems: string[] = [];
    const wiring = { radar: hostAttributes('radar', pair.sides.radar), bid: hostAttributes('bid', pair.sides.bid) };
    for (const side of SIDES) {
      for (const spread of wiring[side].unresolvedSpreads) problems.push(`无法静态判定：${spread}`);
      for (const attribute of wiring[side].attributes) {
        if (!pair.props.some((prop) => prop.name === attribute)) problems.push(`${side} 宿主传了未登记的 prop ${attribute}`);
      }
      for (const prop of pair.props) {
        const expected = prop.passedBy === 'both' || prop.passedBy === side;
        const actual = wiring[side].attributes.has(prop.name);
        if (expected && !actual) {
          problems.push(`${side} 宿主没有接 ${prop.name}${prop.state === 'required' ? '（required）' : ''}：${prop.reason}`);
        } else if (!expected && actual) {
          problems.push(`${side} 宿主多接了 ${prop.name}（白名单 passedBy=${prop.passedBy}）：这会把另一条业务线的行为带过来`);
        }
      }
      for (const banned of pair.forbidden.filter((entry) => entry.side === side)) {
        if (wiring[side].attributes.has(banned.prop)) problems.push(`${side} 宿主接了禁止项 ${banned.prop}：${banned.why}`);
      }
    }
    expectClean('C4', problems);
  });
});

// ── C5 安全绑定 ──────────────────────────────────────────────────────────────
describe('C5 安全绑定：允许差异的理由要能落到 profile 上', () => {
  // 变异探针验证过（docs/operations/mutation-audit.md）——重写这个用例后需要重新探针。
  it('外发脱敏必须接上，且接的是脱敏器本体', () => {
    const problems: string[] = [];
    const wiring = { radar: hostAttributes('radar', pair.sides.radar), bid: hostAttributes('bid', pair.sides.bid) };
    for (const prop of pair.props.filter((entry) => entry.security)) {
      for (const side of SIDES) {
        if (!(prop.passedBy === 'both' || prop.passedBy === side)) continue;
        const initializer = wiring[side].initializers.get(prop.name);
        if (!initializer) { problems.push(`${side} 的 ${prop.name} 没有初始化表达式（安全项不能用 {...} 透传）`); continue; }
        if (prop.valueIdentifier) {
          const identifier = initializer.replace(/[{}]/g, '').trim();
          if (identifier !== prop.valueIdentifier) problems.push(`${side} 的 ${prop.name} 接的是 ${identifier}，白名单要求 ${prop.valueIdentifier}`);
        }
      }
    }
    expectClean('C5 脱敏', problems);
  });

  it('permissionMode 的值必须在该 agent 的 profile 允许列表里', () => {
    const problems: string[] = [];
    for (const side of SIDES) {
      const sideConfig = pair.sides[side];
      const wiring = hostAttributes(side, sideConfig);
      const modeProp = pair.props.find((prop) => prop.name === 'permissionMode');
      if (!modeProp || !(modeProp.passedBy === 'both' || modeProp.passedBy === side)) continue;
      const expression = wiring.initializers.get('permissionMode');
      if (!expression) { problems.push(`${side} 声明要接 permissionMode，但宿主里没找到它的值`); continue; }
      const hostFile = sideConfig.hosts[0];
      const value = staticStringValue(hostFile, expression);
      if (!value) { problems.push(`${side} 的 permissionMode 值 ${expression} 无法静态判定`); continue; }
      const allowed = allowedPermissionModes(sideConfig.profile);
      if (!allowed.includes(value)) problems.push(`${side} 传了 permissionMode='${value}'，但 ${sideConfig.profile} 只允许 [${allowed.join(', ')}]`);
    }
    expectClean('C5 permissionMode', problems);
  });
});

// ── 曾经由 chat-surface-parity.test.ts 承担的两条弱断言（保留） ────────────────
describe('同目录 tool-labels：工具名的人话化不另抄一份', () => {
  it('两侧都 import 同目录的 toolLabel，且组件里没有内联映射表', () => {
    for (const side of SIDES) {
      const raw = readFileSync(abs(pair.sides[side].file), 'utf8');
      expect(raw, side).toContain("import { toolLabel } from './tool-labels.js';");
      expect(raw, side).not.toMatch(/const LABELS\s*[:=]/);
    }
  });
});
