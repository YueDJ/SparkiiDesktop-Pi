import { declareExternalTool, type ExternalToolDefinition } from '../external-tools.js';
import type { ToolDef } from '../types.js';

export const TENDER_RADAR_SERVICE = 'tender-radar';
const targetId = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' };
const target = {
  type: 'object',
  additionalProperties: false,
  required: ['targetTenderId'],
  properties: { targetTenderId: targetId },
} as const;

/** Platform service registration. No agent id, static tool map, or renderer-provided URL. */
export const TENDER_RADAR_TOOL_DECLARATIONS: readonly ExternalToolDefinition[] = [
  {
    name: 'tender.search',
    description: 'Search current team tenders. Use this only when the radar view snapshot is not enough (rows outside the 30-row window) or the user wants to search off-screen tenders; rows visible in radar.view.get can be read directly by id without searching. Private manual opportunities are never included. Free-text q, category, region and cursor are disabled while private context is enabled; that denial means search is limited, not that the tender does not exist.',
    params: {
      type: 'object', additionalProperties: false,
      properties: {
        q: { type: 'string', maxLength: 200 },
        category: { type: 'string', maxLength: 100 },
        region: { type: 'string', maxLength: 100 },
        status: { type: 'string', enum: ['new', 'following', 'won', 'lost', 'paused'] },
        minScore: { type: 'integer', minimum: 0, maximum: 100 },
        hasDetail: { type: 'boolean' },
        cursor: { type: 'string', maxLength: 500 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    sideEffect: 'read',
    host: 'main',
  },
  {
    name: 'tender.get',
    description: 'Read the current team tender by targetTenderId. Any team tender id shown in the radar.view.get snapshot (`visible[]`) or already recommended/identified in this conversation can be read directly, even when `selected` is null: never ask the user to select a row first. Server-side verification decides access; if reading fails, explain the message honestly without guessing its cause.',
    params: target,
    sideEffect: 'read',
    resourceArgs: ['targetTenderId'],
    host: 'main',
  },
  {
    name: 'analysis.get',
    description: 'Read the current shared team analysis for a team targetTenderId. Use the id from `radar.view.get` `visible[]` or the row recommended/identified in this conversation; `selected` is only the UI selection and is not required (null still allows reading).',
    params: target,
    sideEffect: 'read',
    resourceArgs: ['targetTenderId'],
    host: 'main',
  },
  {
    name: 'news.list',
    description: 'Read the latest team industry news. No private or local records are queried.',
    params: { type: 'object', additionalProperties: false, properties: {} },
    sideEffect: 'read',
    host: 'main',
  },
  {
    name: 'sources.health',
    description: 'Read source health for the current team. Source administration remains server-only.',
    params: { type: 'object', additionalProperties: false, properties: {} },
    sideEffect: 'read',
    host: 'main',
  },
  {
    name: 'tender.generate_analysis',
    description: 'Propose an expensive team analysis for the exact targetTenderId.',
    params: {
      type: 'object', additionalProperties: false,
      required: ['targetTenderId', 'analysisType'],
      properties: {
        targetTenderId: targetId,
        analysisType: { type: 'string', enum: ['team'] },
        tenderVersion: { type: 'integer', minimum: 1 },
        force: { type: 'boolean' },
      },
    },
    sideEffect: 'high-risk',
    resourceArgs: ['targetTenderId'],
    host: 'main',
    approval: {
      summary: '生成团队详评',
      details: ['预计成本 ¥2 · 约 1–3 分钟 · 缓存优先', '额度已用尽时继续生成可能产生超额费用'],
    },
  },
  {
    name: 'tender.status',
    description: 'Propose a team tender status update. targetTenderId is mandatory and revalidated before execution.',
    params: {
      type: 'object', additionalProperties: false,
      required: ['targetTenderId', 'status'],
      properties: {
        targetTenderId: targetId,
        status: { type: 'string', enum: ['new', 'following', 'won', 'lost', 'paused'] },
      },
    },
    sideEffect: 'write',
    resourceArgs: ['targetTenderId'],
    host: 'main',
  },
  {
    name: 'tender.claim',
    description: 'Propose claiming an exact team tender. The target is revalidated before execution.',
    params: target,
    sideEffect: 'write',
    resourceArgs: ['targetTenderId'],
    host: 'main',
  },
  {
    name: 'tender.feedback',
    description: 'Propose feedback for the current shared analysis of an exact team tender.',
    params: {
      type: 'object', additionalProperties: false,
      required: ['targetTenderId', 'verdict'],
      properties: {
        targetTenderId: targetId,
        verdict: { type: 'string', enum: ['worthwhile', 'not_worthwhile'] },
      },
    },
    sideEffect: 'write',
    resourceArgs: ['targetTenderId'],
    host: 'main',
  },
  {
    name: 'personal.notes.get',
    local: true,
    description: 'Read local personal notes only when the current session privacy setting permits personal context.',
    params: {
      type: 'object', additionalProperties: false,
      required: ['targetTenderId'],
      properties: { targetTenderId: { type: 'string', minLength: 1, maxLength: 200 } },
    },
    sideEffect: 'read',
    resourceArgs: ['targetTenderId'],
    host: 'main',
  },
  {
    name: 'personal.notes.save',
    local: true,
    description: 'Save or update a local personal note. Contact details are rejected; nothing is sent to the radar service.',
    params: {
      type: 'object', additionalProperties: false,
      required: ['targetTenderId', 'text'],
      properties: {
        targetTenderId: { type: 'string', minLength: 1, maxLength: 200 },
        noteId: { type: 'string', minLength: 1, maxLength: 200 },
        anchor: { type: 'string', maxLength: 500 },
        text: { type: 'string', minLength: 1, maxLength: 20_000 },
      },
    },
    sideEffect: 'write',
    resourceArgs: ['targetTenderId'],
    host: 'main',
  },
  {
    name: 'personal.manual.update',
    local: true,
    description: 'Update selected business fields of an existing private local opportunity; contacts and attachments are immutable here.',
    params: {
      type: 'object', additionalProperties: false,
      required: ['targetTenderId'],
      properties: {
        targetTenderId: { type: 'string', minLength: 1, maxLength: 200 },
        title: { type: 'string', minLength: 1, maxLength: 300 },
        buyer: { type: 'string', maxLength: 300 },
        region: { type: 'string', maxLength: 100 },
        category: { type: 'string', maxLength: 100 },
        budget: { type: 'number', minimum: 0 },
        deadline: { type: 'string', maxLength: 10 },
        description: { type: 'string', maxLength: 20_000 },
        sourceUrl: { type: 'string', maxLength: 2048 },
      },
    },
    sideEffect: 'write',
    resourceArgs: ['targetTenderId'],
    host: 'main',
  },
  {
    name: 'personal.followup',
    local: true,
    description: 'Change the follow-up state of a private local opportunity without any server request.',
    params: {
      type: 'object', additionalProperties: false,
      required: ['targetTenderId', 'status'],
      properties: {
        targetTenderId: { type: 'string', minLength: 1, maxLength: 200 },
        status: { type: 'string', enum: ['new', 'viewed', 'ignored', 'following'] },
      },
    },
    sideEffect: 'write',
    resourceArgs: ['targetTenderId'],
    host: 'main',
  },
  {
    // Surface projection, not a radar-service capability: `local` keeps it off the
    // HTTP transport and main owns both the store and the privacy re-check.
    name: 'radar.view.get',
    local: true,
    description: 'Read what the user currently sees in the tender radar surface: active scope, filters, counts, the visible window (`visible[]`, at most 30 rows from the currently loaded/filtered list; the screen can show up to 100 rows, so this is only a window, not the full table), `truncated`, `counts.visible` (full matching count), `selected` (UI selection; may be null and is not a prerequisite for reading), `contextMode`, `ageMs`, and persisted privacy switches. Private rows are removed when privacy switches are off, so row order may not match screen row numbers: never refer to screen row numbers or treat the window as the whole list; rows outside the window require the user to select one or narrow filters. `contextMode`: `list` = list context; `tender` = detail context where `visible[]` is still provided and `selected` may be null (then use list context or ask the user for the title; do not assume a recently opened row); `none` = user withheld context, so `visible`/`selected`/`filters` are empty while `counts`/`scope`/`privacy` remain and earlier history is not erased. Call this before answering anything about the current screen/list/this tender. Returns { available: false, reason } when the radar surface is not open: say you could not see the screen and do not guess.',
    params: { type: 'object', additionalProperties: false, properties: {} },
    sideEffect: 'read',
    host: 'main',
  },
  {
    name: 'bid.create_project',
    description: 'Validate the team tender target and open bid-writing with the approved tender context.',
    params: target,
    sideEffect: 'write',
    resourceArgs: ['targetTenderId'],
    host: 'main',
    contextHandoff: { agentId: 'bid-writing', action: 'bid.create_project' },
  },
] as const;

export interface TenderToolBridge {
  invoke(service: 'tender-radar', toolName: string, args: Record<string, unknown>): ReturnType<NonNullable<ToolDef['handler']>>;
}

/** Declarations remain serializable; these executable handlers are installed only in main. */
export function createTenderRadarTools(bridge: TenderToolBridge): ToolDef[] {
  return TENDER_RADAR_TOOL_DECLARATIONS.map((declaration) => declareExternalTool(declaration, (args) =>
    bridge.invoke(TENDER_RADAR_SERVICE, declaration.name, args)));
}
