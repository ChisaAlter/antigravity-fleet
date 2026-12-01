/**
 * M3 skeleton of the agy-captain refactor: an in-memory captain registry
 * mounted as a native DSH service plugin. Exposes the `crew_list` and
 * `report_to_captain` model-facing tools and the `captain/list`,
 * `captain/create`, and `captain/reports` RPC projection through Typert
 * Gateway. No model calls, no persistence, no crew spawning.
 * @module dsh-captain
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** In-memory captain registry (M3 skeleton). */
    captain: CaptainService
  }
}

/** Terminal/intermediate states a crew member may report to its captain. */
export type CaptainReportState = 'final' | 'blocked' | 'progress'

/** Wire states accepted by `report_to_captain`, as a runtime set for narrowing. */
const REPORT_STATES: readonly CaptainReportState[] = ['final', 'blocked', 'progress']

/** One crew member nested inside a captain view. Skeleton crews are always empty. */
export interface CrewMemberView {
  id: string
  role: string
  state: string
}

/** Public captain view returned by the RPC projection and the `crew_list` tool. */
export interface CaptainView {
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

/** One report a crew member filed through `report_to_captain`. */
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
interface CaptainRecord {
  id: string
  name: string
  hostSessionId: string | null
  createdAt: string
  crew: CrewMemberView[]
}

/**
 * In-memory captain registry. Registered under the Cordis service key
 * `captain`, which Typert Gateway also uses as the wire namespace, so the
 * decorated methods answer as `captain/list`, `captain/create`, and
 * `captain/reports`.
 */
export default class CaptainService extends TypertRemoteService {
  static inject = ['tools']

  private readonly captains = new Map<string, CaptainRecord>()
  private readonly reportLog: CaptainReportRecord[] = []

  /**
   * Bind the service key and register the two skeleton tools on the shared
   * tool registry. Registrations bind to this plugin fiber through the
   * context-sensitive service proxy, so disposal unregisters them.
   * @param ctx - plugin context carrying the declared `tools` injection.
   */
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
          // Model-facing tool: a non-agent caller has no business reading the
          // crew roster through the tool pipeline. Reject rather than no-op.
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
          args.state as CaptainReportState,
          args.summary,
          args.captainId,
        )
        return Promise.resolve({ recorded: true, reportId: record.id, state: record.state })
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
      createdAt: record.createdAt,
      crew: record.crew.map(member => ({ ...member })),
      reports: this.reportCount(record.id),
    }
  }

  /**
   * Tool-shaped view: `hostSessionId` is omitted when null because the output
   * schema types it as an optional string rather than a nullable one.
   */
  private toolView(record: CaptainRecord): {
    id: string
    name: string
    hostSessionId?: string
    createdAt: string
    reports: number
    crew: CrewMemberView[]
  } {
    const view = this.view(record)
    return {
      id: view.id,
      name: view.name,
      ...view.hostSessionId === null ? {} : { hostSessionId: view.hostSessionId },
      createdAt: view.createdAt,
      reports: view.reports,
      crew: view.crew,
    }
  }

  /**
   * Append one crew report to the in-memory log.
   * @param state - final, blocked, or progress.
   * @param summary - human-readable outcome or status.
   * @param captainId - optional owning captain; must name a registered captain when given.
   * @returns the stored report record.
   */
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

  /**
   * RPC `captain/create`: register one captain in memory.
   * @param name - non-empty captain display name.
   * @param hostSessionId - optional owning host Session id.
   * @returns the stored captain view.
   */
  @Remote('create')
  create(name: string, hostSessionId?: string): CaptainView {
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
    this.captains.set(record.id, record)
    return this.view(record)
  }

  /**
   * RPC `captain/list`: list every registered captain.
   * @returns all captain views in insertion order.
   */
  @Remote('list')
  list(): CaptainListResult {
    return { captains: this.allCaptains().map(record => this.view(record)) }
  }

  /**
   * RPC `captain/reports`: list every report crew members filed.
   * @returns all report records in arrival order.
   */
  @Remote('reports')
  reports(): CaptainReportsResult {
    return { reports: this.reportLog.map(report => ({ ...report })) }
  }
}
