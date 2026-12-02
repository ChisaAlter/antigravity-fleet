/**
 * Native captain service plugin: an in-memory captain registry, model-facing
 * crew tools, and real in-process crew dispatch over the host subagent seam.
 * @module dsh-captain
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SubagentActivation, SubagentResult } from '@deepseek-ai/dsh-subagent'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** In-memory captain registry and native crew dispatcher. */
    captain: CaptainService
  }
}

/** Terminal/intermediate states a crew member may report to its captain. */
export type CaptainReportState = 'final' | 'blocked' | 'progress'

/** Wire states accepted by `report_to_captain`, as a runtime set for narrowing. */
const REPORT_STATES: readonly CaptainReportState[] = ['final', 'blocked', 'progress']
const DELIVERIES = ['parent', 'caller'] as const

type CrewDelivery = typeof DELIVERIES[number]

/** One crew member nested inside a captain view. */
export interface CrewMemberView {
  id: string
  role: string
  state: string
  sessionId?: string
  name?: string
  delivery?: CrewDelivery
  updatedAt?: string
  summary?: string
}

/** Optional appearance and sidebar ordering fields shared across captain records and views. */
export interface CaptainAppearanceFields {
  avatar?: string
  accentColor?: string
  pinned?: boolean
  sortOrder?: number
  groupTag?: string
  archived?: boolean
}

/** Public captain view returned by the RPC projection and the `crew_list` tool. */
export interface CaptainView extends CaptainAppearanceFields {
  id: string
  name: string
  hostSessionId: string | null
  createdAt: string
  crew: CrewMemberView[]
  reports: number
}

/** Result of the `captain/list` RPC endpoint. */
export interface CaptainListResult {
  captains: CaptainView[]
}

/** One report a crew member filed through `report_to_captain` or native completion tracking. */
export interface CaptainReportRecord {
  id: string
  captainId: string | null
  state: CaptainReportState
  summary: string
  at: string
}

/** Result of the `captain/reports` RPC endpoint. */
export interface CaptainReportsResult {
  reports: CaptainReportRecord[]
}

/** Mutable in-memory captain entity: metadata plus the owning host Session id. */
interface CaptainRecord extends CaptainAppearanceFields {
  id: string
  name: string
  hostSessionId: string | null
  createdAt: string
  crew: CrewMemberView[]
}

function applyOptionalStringField(
  record: CaptainRecord,
  key: 'avatar' | 'accentColor' | 'groupTag',
  value: string | undefined,
): void {
  if (value === undefined) return
  if ((value as unknown) === null) {
    delete record[key]
    return
  }
  if (typeof value !== 'string') {
    throw new TypeError(`${key} must be a string`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    delete record[key]
  } else {
    record[key] = trimmed
  }
}

function applyOptionalBooleanField(
  record: CaptainRecord,
  key: 'pinned' | 'archived',
  value: boolean | undefined,
): void {
  if (value === undefined) return
  if ((value as unknown) === null) {
    delete record[key]
    return
  }
  if (typeof value !== 'boolean') {
    throw new TypeError(`${key} must be a boolean`)
  }
  record[key] = value
}

function applyOptionalSortOrder(record: CaptainRecord, value: number | undefined): void {
  if (value === undefined) return
  if ((value as unknown) === null) {
    delete record.sortOrder
    return
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('sortOrder must be a finite number')
  }
  record.sortOrder = value
}

function applyCaptainAppearance(
  record: CaptainRecord,
  avatar?: string,
  accentColor?: string,
  pinned?: boolean,
  sortOrder?: number,
  groupTag?: string,
  archived?: boolean,
): void {
  applyOptionalStringField(record, 'avatar', avatar)
  applyOptionalStringField(record, 'accentColor', accentColor)
  applyOptionalBooleanField(record, 'pinned', pinned)
  applyOptionalSortOrder(record, sortOrder)
  applyOptionalStringField(record, 'groupTag', groupTag)
  applyOptionalBooleanField(record, 'archived', archived)
}

function textOf(blocks: readonly ContentBlock[]): string {
  return blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
}

function clip(text: string, max = 600): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`
}

function crewPrompt(role: string, brief: string): ContentBlock[] {
  return [{
    type: 'text',
    text: `You are crew member "${role}" dispatched by the captain. Complete this brief independently and concisely:\n\n${brief}\n\nReturn the concrete result as your final answer.`,
  }]
}

/**
 * In-memory captain registry. Registered under the Cordis service key
 * `captain`, which Typert Gateway also uses as the wire namespace.
 */
export default class CaptainService extends TypertRemoteService {
  static inject = ['tools', 'subagents']

  private readonly captains = new Map<string, CaptainRecord>()
  private readonly reportLog: CaptainReportRecord[] = []

  constructor(ctx: Context) {
    super(ctx, 'captain')
    const service = this
    ctx.tools.register(defineTool({
      name: 'crew_list',
      description: 'List the captains known to the captain registry and their crew members. '
        + 'Optionally filter to a single captain by id.',
      parameters: {
        captainId: {
          type: 'string',
          description: 'Optional captain id. When given, only that captain is listed.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            captains: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  name: { type: 'string', required: true },
                  hostSessionId: { type: 'string' },
                  avatar: { type: 'string' },
                  accentColor: { type: 'string' },
                  pinned: { type: 'boolean' },
                  sortOrder: { type: 'number' },
                  groupTag: { type: 'string' },
                  archived: { type: 'boolean' },
                  createdAt: { type: 'string', required: true },
                  reports: { type: 'integer', required: true },
                  crew: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        id: { type: 'string', required: true },
                        role: { type: 'string', required: true },
                        state: { type: 'string', required: true },
                        sessionId: { type: 'string' },
                        name: { type: 'string' },
                        delivery: { type: 'string', enum: [...DELIVERIES] },
                        updatedAt: { type: 'string' },
                        summary: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.captains.length === 0
            ? 'No captains are registered.'
            : `Captains: ${value.captains.map(captain =>
              `${captain.name} (${captain.id}, crew: ${captain.crew.length}, reports: ${captain.reports})`).join('; ')}`,
        }],
      },
      execute(args, exec) {
        if (!exec.agent) {
          throw new ToolContextUnavailableError('crew_list requires an owning agent session')
        }
        const records = args.captainId === undefined
          ? service.allCaptains()
          : service.allCaptains().filter(captain => captain.id === args.captainId)
        return Promise.resolve({ captains: records.map(record => service.toolView(record)) })
      },
    }))
    ctx.tools.register(defineTool({
      name: 'report_to_captain',
      description: 'Report crew progress back to the captain. State is final (work complete), '
        + 'blocked (cannot proceed), or progress (intermediate update). The summary is recorded '
        + 'in the captain registry memory.',
      parameters: {
        state: {
          type: 'string',
          required: true,
          enum: [...REPORT_STATES],
          description: 'final (work complete) | blocked (cannot proceed) | progress (intermediate update).',
        },
        summary: {
          type: 'string',
          required: true,
          description: 'Short human-readable summary of the outcome or current status.',
        },
        captainId: {
          type: 'string',
          description: 'Optional captain id the report belongs to.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            recorded: { type: 'boolean', required: true },
            reportId: { type: 'string', required: true },
            state: { type: 'string', required: true, enum: [...REPORT_STATES] },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Report ${value.reportId} recorded (state: ${value.state}).`,
        }],
      },
      execute(args, exec) {
        if (!exec.agent) {
          throw new ToolContextUnavailableError('report_to_captain requires an owning agent session')
        }
        const record = service.recordReport(
          args.state,
          args.summary,
          args.captainId,
        )
        return Promise.resolve({ recorded: true, reportId: record.id, state: record.state })
      },
    }))
    ctx.tools.register(defineTool({
      name: 'crew_dispatch',
      description: 'Dispatch one in-process crew member through the native spawn subagent provider. '
        + 'The child starts immediately in the background. With parent delivery the captain is woken '
        + 'by the native completion notice; caller delivery only settles the activation result for the service.',
      parameters: {
        role: {
          type: 'string',
          required: true,
          description: 'Crew role or specialization, for example researcher, coder, or reviewer.',
        },
        brief: {
          type: 'string',
          required: true,
          description: 'Self-contained task brief for the crew member.',
        },
        captainId: {
          type: 'string',
          description: 'Optional captain id. Required only when the calling session is not bound to exactly one captain.',
        },
        name: {
          type: 'string',
          description: 'Optional child agent name: lowercase letters, digits, and hyphens, starting with a letter.',
        },
        delivery: {
          type: 'string',
          enum: [...DELIVERIES],
          description: 'parent uses the native completion notice to wake the captain; caller only settles the service result promise. Default parent.',
        },
        agentPreset: {
          type: 'string',
          description: 'Optional independent child agent preset id supported by spawn-in-process.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            started: { type: 'boolean', required: true },
            captainId: { type: 'string', required: true },
            crewId: { type: 'string', required: true },
            sessionId: { type: 'string', required: true },
            name: { type: 'string', required: true },
            delivery: { type: 'string', required: true, enum: [...DELIVERIES] },
            state: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Crew ${value.name} started (session ${value.sessionId}, delivery ${value.delivery}).`,
        }],
      },
      async execute(args, exec) {
        if (!exec.agent) {
          throw new ToolContextUnavailableError('crew_dispatch requires an owning agent session')
        }
        return service.dispatchCrew(ctx, exec.agent, {
          role: args.role,
          brief: args.brief,
          ...args.captainId === undefined ? {} : { captainId: args.captainId },
          ...args.name === undefined ? {} : { name: args.name },
          ...args.delivery === undefined ? {} : { delivery: args.delivery },
          ...args.agentPreset === undefined ? {} : { agentPreset: args.agentPreset },
          signal: exec.signal,
        })
      },
    }))
  }

  /** All captain records in insertion order. */
  private allCaptains(): CaptainRecord[] {
    return [...this.captains.values()]
  }

  /** Report count attributed to one captain. */
  private reportCount(captainId: string): number {
    return this.reportLog.filter(report => report.captainId === captainId).length
  }

  /** Public wire view of one record. */
  private view(record: CaptainRecord): CaptainView {
    return {
      id: record.id,
      name: record.name,
      hostSessionId: record.hostSessionId,
      ...record.avatar === undefined ? {} : { avatar: record.avatar },
      ...record.accentColor === undefined ? {} : { accentColor: record.accentColor },
      ...record.pinned === undefined ? {} : { pinned: record.pinned },
      ...record.sortOrder === undefined ? {} : { sortOrder: record.sortOrder },
      ...record.groupTag === undefined ? {} : { groupTag: record.groupTag },
      ...record.archived === undefined ? {} : { archived: record.archived },
      createdAt: record.createdAt,
      crew: record.crew.map(member => ({ ...member })),
      reports: this.reportCount(record.id),
    }
  }

  /** Tool-shaped view: optional null fields are omitted to satisfy the output schema. */
  private toolView(record: CaptainRecord): Omit<CaptainView, 'hostSessionId'> & { hostSessionId?: string } {
    const { hostSessionId, ...rest } = this.view(record)
    return {
      ...rest,
      ...hostSessionId === null ? {} : { hostSessionId },
    }
  }

  private captainForAgent(agent: Agent, captainId?: string): CaptainRecord {
    if (captainId !== undefined) {
      const captain = this.captains.get(captainId)
      if (captain === undefined) throw new Error(`unknown captain id ${JSON.stringify(captainId)}`)
      if (captain.hostSessionId !== null && captain.hostSessionId !== agent.id) {
        throw new Error(`captain ${captainId} is bound to session ${captain.hostSessionId}, not ${agent.id}`)
      }
      return captain
    }
    const matches = this.allCaptains().filter(captain => captain.hostSessionId === agent.id)
    if (matches.length === 1) return matches[0]!
    if (matches.length === 0) throw new Error(`no captain is bound to agent session ${agent.id}`)
    throw new Error(`multiple captains are bound to agent session ${agent.id}; pass captainId`)
  }

  private async dispatchCrew(ctx: Context, parent: Agent, request: {
    role: string
    brief: string
    captainId?: string
    name?: string
    delivery?: CrewDelivery
    agentPreset?: string
    signal: AbortSignal
  }): Promise<{
    started: true
    captainId: string
    crewId: string
    sessionId: string
    name: string
    delivery: CrewDelivery
    state: string
  }> {
    if (typeof request.role !== 'string' || request.role.trim().length === 0) throw new TypeError('crew role must be a non-empty string')
    if (typeof request.brief !== 'string' || request.brief.trim().length === 0) throw new TypeError('crew brief must be a non-empty string')
    const delivery = request.delivery ?? 'parent'
    if (!DELIVERIES.includes(delivery)) throw new TypeError(`delivery must be one of ${DELIVERIES.join(', ')}`)
    const captain = this.captainForAgent(parent, request.captainId)
    const activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: `crew:${request.role}`,
      ...request.name === undefined ? {} : { name: request.name },
      prompt: crewPrompt(request.role, request.brief),
      parent,
      signal: request.signal,
      delivery,
      maxDepth: 1,
      ...request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset },
    })
    const member: CrewMemberView = {
      id: randomUUID(),
      role: request.role,
      state: 'running',
      sessionId: activation.childId,
      name: activation.name,
      delivery,
      updatedAt: new Date().toISOString(),
    }
    captain.crew.push(member)
    this.trackActivation(captain.id, member, activation)
    return {
      started: true,
      captainId: captain.id,
      crewId: member.id,
      sessionId: activation.childId,
      name: activation.name,
      delivery,
      state: member.state,
    }
  }

  private trackActivation(captainId: string, member: CrewMemberView, activation: SubagentActivation): void {
    void activation.result.then(result => {
      member.state = result.stopReason
      member.updatedAt = new Date().toISOString()
      member.summary = clip(textOf(result.output) || result.diagnostic || '(no closing output)')
      this.recordCompletionReport(captainId, member, result)
    }, (error: unknown) => {
      member.state = 'error'
      member.updatedAt = new Date().toISOString()
      member.summary = clip(error instanceof Error ? error.message : String(error))
      this.recordReport('blocked', `Crew ${member.name ?? member.id} infrastructure failure: ${member.summary}`, captainId)
    })
  }

  private recordCompletionReport(captainId: string, member: CrewMemberView, result: SubagentResult): void {
    const state: CaptainReportState = result.stopReason === 'completed' ? 'final' : 'blocked'
    const summary = `Crew ${member.name ?? member.id} (${member.role}) ${result.stopReason}: ${member.summary ?? '(no closing output)'}`
    this.recordReport(state, summary, captainId)
  }

  /** Append one crew report to the in-memory log. */
  recordReport(state: CaptainReportState, summary: string, captainId?: string): CaptainReportRecord {
    if (!REPORT_STATES.includes(state)) {
      throw new Error(`report state must be one of ${REPORT_STATES.join(', ')}`)
    }
    if (typeof summary !== 'string' || summary.trim().length === 0) {
      throw new Error('report summary must be a non-empty string')
    }
    if (captainId !== undefined && !this.captains.has(captainId)) {
      throw new Error(`unknown captain id ${JSON.stringify(captainId)}`)
    }
    const record: CaptainReportRecord = {
      id: randomUUID(),
      captainId: captainId ?? null,
      state,
      summary,
      at: new Date().toISOString(),
    }
    this.reportLog.push(record)
    return record
  }

  /** RPC `captain/create`: register one captain in memory. */
  @Remote('create')
  create(
    name: string,
    hostSessionId?: string,
    avatar?: string,
    accentColor?: string,
    pinned?: boolean,
    sortOrder?: number,
    groupTag?: string,
    archived?: boolean,
  ): CaptainView {
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new TypeError('captain name must be a non-empty string')
    }
    const record: CaptainRecord = {
      id: randomUUID(),
      name,
      hostSessionId: typeof hostSessionId === 'string' && hostSessionId.length > 0 ? hostSessionId : null,
      createdAt: new Date().toISOString(),
      crew: [],
    }
    applyCaptainAppearance(record, avatar, accentColor, pinned, sortOrder, groupTag, archived)
    this.captains.set(record.id, record)
    return this.view(record)
  }

  /** RPC `captain/update`: mutate a registered captain's name, appearance, or ordering fields. */
  @Remote('update')
  update(
    captainId: string,
    name?: string,
    avatar?: string,
    accentColor?: string,
    pinned?: boolean,
    sortOrder?: number,
    groupTag?: string,
    archived?: boolean,
  ): CaptainView {
    if (typeof captainId !== 'string' || captainId.trim().length === 0) {
      throw new TypeError('captainId must be a non-empty string')
    }
    const record = this.captains.get(captainId)
    if (record === undefined) {
      throw new Error(`unknown captain id ${JSON.stringify(captainId)}`)
    }
    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length === 0) {
        throw new TypeError('captain name must be a non-empty string')
      }
      record.name = name
    }
    applyCaptainAppearance(record, avatar, accentColor, pinned, sortOrder, groupTag, archived)
    return this.view(record)
  }

  /** RPC `captain/list`: list every registered captain. */
  @Remote('list')
  list(): CaptainListResult {
    return { captains: this.allCaptains().map(record => this.view(record)) }
  }

  /** RPC `captain/reports`: list every report crew members filed. */
  @Remote('reports')
  reports(): CaptainReportsResult {
    return { reports: this.reportLog.map(report => ({ ...report })) }
  }
}
