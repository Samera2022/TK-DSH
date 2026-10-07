/** CCR model/integration bridge with MRLC Infra-backed formal history. */
import type { Context } from '@deepseek-ai/cordis'
import { resolveAdapterOptions, registerDeepSeekProvider } from '@deepseek-ai/dsh-llm-deepseek'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'project-continuity': {
      kind: 'project-continuity'
      form: 'snapshot'
      sections: readonly [{ name: 'project-continuity'; text: string }]
    }
  }
}

export const name = 'ccr'
export const inject = ['sessions', 'llm', 'tools']
export const CCR_PROVIDER_ID = 'ccr'
export const CCR_ROUTER_MANAGED_MODEL_ID = 'router-managed'

const ccrToolParameters = {
  model: { type: 'string', required: true, description: 'Exact CCR model id.' },
  reason: { type: 'string', required: true, description: 'Why this task needs the requested model.' },
} as const

const ccrBudgetConfirmParameters = {
  action: { type: 'string', required: true, description: 'One of continue, switch, or stop.' },
  model: { type: 'string', required: true, description: 'Model whose budget was exceeded.' },
  targetModel: { type: 'string', description: 'Replacement model when action is switch.' },
  reason: { type: 'string', description: 'Why the task still needs the replacement model.' },
} as const

const ccrRoleParameters = {
  taskDescription: { type: 'string', required: true, description: 'Task to classify into a configured CCR role.' },
} as const

export interface CcrClientOptions {
  readonly baseUrl: string
  readonly token?: string
  readonly client?: string
  readonly fetch?: typeof globalThis.fetch
}

export interface InfraHistoryClientOptions {
  readonly baseUrl: string
  readonly projectId: string
  readonly fetch?: typeof globalThis.fetch
}

interface CcrRequestOptions {
  method?: string
  body?: unknown
  signal?: AbortSignal
  headers?: Record<string, string>
  allowStatuses?: readonly number[]
}

export interface CcrIntegrationSnapshot {
  readonly skills: readonly Record<string, unknown>[]
  readonly mcpServers: readonly Record<string, unknown>[]
}

export interface ProjectCheckpoint {
  readonly id: string
  readonly projectDirectory: string
  readonly client: string
  readonly gitBranch: string | null
  readonly gitHeadSha: string | null
  readonly gitDirty: boolean
  readonly objective: string | null
  readonly completed: readonly string[]
  readonly blockers: readonly string[]
  readonly nextSteps: readonly string[]
  readonly modifiedFiles: readonly string[]
  readonly verificationStatus: 'passed' | 'pending' | 'failed' | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface CreateCheckpointInput {
  readonly projectId: string
  readonly sessionId: string
  readonly projectDirectory: string
  readonly client?: string
  readonly gitBranch?: string | null
  readonly gitHeadSha?: string | null
  readonly gitDirty?: boolean
  readonly objective?: string | null
  readonly completed?: readonly string[]
  readonly blockers?: readonly string[]
  readonly nextSteps?: readonly string[]
  readonly modifiedFiles?: readonly string[]
  readonly verificationStatus?: 'passed' | 'pending' | 'failed' | null
}

export function resolveCcrBaseUrl(value = process.env.CCR_BASE_URL): string | undefined {
  const trimmed = value?.trim().replace(/\/+$/, '')
  return trimmed === '' ? undefined : trimmed
}

export type CcrLlmAdapter = 'messages' | 'pi-ai'

export function resolveCcrLlmAdapter(value = process.env.DSH_CCR_LLM_ADAPTER): CcrLlmAdapter {
  const normalized = value?.trim() || 'messages'
  if (normalized === 'messages' || normalized === 'pi-ai') return normalized
  throw new Error(`unsupported DSH CCR LLM adapter: ${normalized}`)
}

export function resolveInfraBaseUrl(value = process.env.MRLC_INFRA_BASE_URL): string | undefined {
  const trimmed = value?.trim().replace(/\/+$/, '')
  return trimmed === '' ? undefined : trimmed
}

export class InfraHistoryClient {
  private readonly requestFetch: typeof globalThis.fetch

  constructor(private readonly options: InfraHistoryClientOptions) {
    this.requestFetch = options.fetch ?? globalThis.fetch
  }

  async appendMessage(sessionId: string, event: SessionEvent, signal?: AbortSignal): Promise<void> {
    if (event.type !== 'user/message' && event.type !== 'assistant/message') return
    const message = event.type === 'user/message' ? event.data : event.data.message
    const response = await this.requestFetch(`${this.options.baseUrl}/history`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        project_id: this.options.projectId,
        session_id: sessionId,
        actor: message.role,
        content: JSON.stringify(message.content),
        occurred_at: new Date().toISOString(),
      }),
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) {
      throw new Error(`Infra history request failed (${String(response.status)}): ${await response.text()}`)
    }
  }
}

export class InfraContinuityClient {
  private readonly requestFetch: typeof globalThis.fetch

  constructor(private readonly options: InfraHistoryClientOptions) {
    this.requestFetch = options.fetch ?? globalThis.fetch
  }

  async createCheckpoint(input: CreateCheckpointInput, signal?: AbortSignal): Promise<ProjectCheckpoint> {
    const payload = await this.request('/continuity/checkpoints', {
      method: 'POST',
      body: {
        project_id: input.projectId, session_id: input.sessionId, project_directory: input.projectDirectory,
        client: input.client ?? 'deepseek-harness', git_branch: input.gitBranch ?? null,
        git_head_sha: input.gitHeadSha ?? null, git_dirty: input.gitDirty ?? false,
        objective: input.objective ?? null, completed: input.completed ?? [], blockers: input.blockers ?? [],
        next_steps: input.nextSteps ?? [], modified_files: input.modifiedFiles ?? [],
        verification_status: input.verificationStatus ?? null, created_at: new Date().toISOString(),
      },
      ...(signal === undefined ? {} : { signal }),
    }) as { checkpoint: Record<string, unknown> }
    return checkpointFromWire(payload.checkpoint)
  }

  async getLatestCheckpoint(gitBranch?: string, signal?: AbortSignal): Promise<ProjectCheckpoint | null> {
    const params = new URLSearchParams({ project_id: this.options.projectId })
    if (gitBranch) params.set('git_branch', gitBranch)
    const payload = await this.request(`/continuity/checkpoints/latest?${params.toString()}`,
      signal === undefined ? {} : { signal }) as { checkpoint: Record<string, unknown> | null }
    return payload.checkpoint === null ? null : checkpointFromWire(payload.checkpoint)
  }

  private async request(path: string, init: CcrRequestOptions): Promise<unknown> {
    const response = await this.requestFetch(`${this.options.baseUrl}${path}`, {
      method: init.method ?? 'GET', headers: { accept: 'application/json', 'content-type': 'application/json' },
      ...(init.signal === undefined ? {} : { signal: init.signal }),
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`Infra continuity request failed (${String(response.status)}): ${text}`)
    return text === '' ? {} : JSON.parse(text)
  }
}

export function resolveCcrRequestHeaders(
  token = process.env.CCR_TOKEN,
  client = process.env.CCR_CLIENT ?? 'dsh',
  sessionId = process.env.CCR_SESSION_ID,
): Record<string, string> {
  return {
    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    'x-cc-switch-client': client,
    ...(sessionId === undefined ? {} : { 'x-ccr-session-id': sessionId }),
  }
}

export class CcrClient {
  private readonly requestFetch: typeof globalThis.fetch

  constructor(private readonly options: CcrClientOptions) {
    this.requestFetch = options.fetch ?? globalThis.fetch
  }

  async getIntegrations(signal?: AbortSignal): Promise<CcrIntegrationSnapshot> {
    const result = await this.request('/__ccr/integrations/v1', signal === undefined ? {} : { signal }) as Partial<CcrIntegrationSnapshot>
    return {
      skills: Array.isArray(result.skills) ? result.skills.filter(isRecord) : [],
      mcpServers: Array.isArray(result.mcpServers) ? result.mcpServers.filter(isRecord) : [],
    }
  }

  async getModels(sessionId?: string): Promise<unknown[]> {
    const result = await this.request('/__ccr/model-control/v1/models', {
      headers: this.modelControlHeaders(sessionId),
    }) as { models?: unknown[] }
    return Array.isArray(result.models) ? result.models : []
  }

  async switchModel(model: string, reason: string, sessionId?: string): Promise<unknown> {
    return this.request('/__ccr/model-control/v1/switch', {
      method: 'POST',
      headers: this.modelControlHeaders(sessionId),
      body: { sessionKey: this.sessionKey(sessionId), targetModel: model, reason },
      allowStatuses: [404],
    })
  }

  async getBudget(sessionId?: string): Promise<unknown> {
    return this.request(`/__ccr/model-control/v1/budget/${encodeURIComponent(this.sessionKey(sessionId))}`, {
      headers: this.modelControlHeaders(sessionId),
      allowStatuses: [404],
    })
  }

  async confirmBudget(action: string, model: string, targetModel?: string, reason?: string, sessionId?: string): Promise<unknown> {
    return this.request('/__ccr/model-control/v1/budget-confirm', {
      method: 'POST',
      headers: this.modelControlHeaders(sessionId),
      body: {
        action,
        model,
        sessionKey: this.sessionKey(sessionId),
        ...(targetModel === undefined ? {} : { targetModel }),
        ...(reason === undefined ? {} : { reason }),
      },
    })
  }

  async selectRole(taskDescription: string, sessionId?: string): Promise<unknown> {
    return this.request('/__ccr/orchestra/v1/select-role', {
      method: 'POST',
      headers: this.modelControlHeaders(sessionId),
      body: { sessionKey: this.sessionKey(sessionId), taskDescription },
    })
  }

  private sessionKey(sessionId?: string): string {
    return `${this.options.client ?? 'deepseek-harness'}:${sessionId ?? 'default'}`
  }

  private modelControlHeaders(sessionId?: string): Record<string, string> {
    return {
      'x-cc-switch-client': this.options.client ?? 'deepseek-harness',
      'x-ccr-session-id': sessionId ?? 'default',
    }
  }

  private async request(path: string, init: CcrRequestOptions): Promise<unknown> {
    const headers = new Headers({ accept: 'application/json' })
    for (const [key, value] of Object.entries(init.headers ?? {})) headers.set(key, value)
    if (init.body !== undefined) headers.set('content-type', 'application/json')
    if (this.options.token) headers.set('authorization', `Bearer ${this.options.token}`)
    const response = await this.requestFetch(`${this.options.baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers,
      ...(init.signal === undefined ? {} : { signal: init.signal }),
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
    const text = await response.text()
    let payload: unknown = {}
    if (text !== '') {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = text
      }
    }
    if (!response.ok && response.status !== 409 && !init.allowStatuses?.includes(response.status)) {
      throw new Error(`CCR request failed (${response.status}): ${JSON.stringify(payload)}`)
    }
    return payload
  }
}

export function apply(ctx: Context): void {
  const baseUrl = resolveCcrBaseUrl()
  if (baseUrl === undefined) return
  const llmAdapter = resolveCcrLlmAdapter()
  const token = process.env.CCR_TOKEN
  const infraBaseUrl = resolveInfraBaseUrl()
  const projectId = process.env.MRLC_PROJECT_ID
  const historyClient = infraBaseUrl === undefined || projectId === undefined
    ? undefined
    : new InfraHistoryClient({ baseUrl: infraBaseUrl, projectId })
  const continuityClient = infraBaseUrl === undefined || projectId === undefined
    ? undefined
    : new InfraContinuityClient({ baseUrl: infraBaseUrl, projectId })

  ctx.tools.register(defineTool({
    name: 'ccr_switch_model',
    description: 'Switch the current CCR model. If the model does not exist, returns every available CCR model. A concrete reason is required.',
    parameters: ccrToolParameters,
    output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
    execute: async (args, execution) => {
      const response = await new CcrClient({ baseUrl, ...(token === undefined ? {} : { token }), client: 'dsh' }).switchModel(args.model, args.reason, execution.agent?.id)
      return JSON.stringify(response)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'ccr_get_budget',
    description: 'Read the current CCR model budget state for this DSH session.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
    execute: async (_args, execution) => JSON.stringify(await new CcrClient({ baseUrl, ...(token === undefined ? {} : { token }), client: 'dsh' }).getBudget(execution.agent?.id)),
  }))

  ctx.tools.register(defineTool({
    name: 'ccr_budget_confirm',
    description: 'Respond to a CCR budget prompt: continue, switch, or stop.',
    parameters: ccrBudgetConfirmParameters,
    output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
    execute: async (args, execution) => {
      const targetModel = typeof args.targetModel === 'string' ? args.targetModel : undefined
      const reason = typeof args.reason === 'string' ? args.reason : undefined
      return JSON.stringify(await new CcrClient({ baseUrl, ...(token === undefined ? {} : { token }), client: 'dsh' }).confirmBudget(args.action, args.model, targetModel, reason, execution.agent?.id))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'ccr_select_role',
    description: 'Ask enabled CCR orchestra mode to select a configured role for the current task.',
    parameters: ccrRoleParameters,
    output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
    execute: async (args, execution) => JSON.stringify(await new CcrClient({ baseUrl, ...(token === undefined ? {} : { token }), client: 'dsh' }).selectRole(args.taskDescription, execution.agent?.id)),
  }))

  ctx.tools.register(defineTool({
    name: 'ccr_list_models',
    description: 'List all models currently available through CCR.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
    execute: async (_args, execution) => JSON.stringify(await new CcrClient({ baseUrl, ...(token === undefined ? {} : { token }), client: 'dsh' }).getModels(execution.agent?.id)),
  }))

  if (llmAdapter === 'messages') {
    registerDeepSeekProvider(ctx, CCR_PROVIDER_ID, {
      providerName: 'CCR Provider',
      discoverModels: provider => Promise.resolve([{
        provider,
        id: CCR_ROUTER_MANAGED_MODEL_ID,
        name: 'Router managed',
        description: 'CCR selects the target provider and model for every request.',
        inputModalities: ['text', 'image'],
      }]),
      options: () => resolveAdapterOptions({
        baseURL: baseUrl,
        models: [{
          id: CCR_ROUTER_MANAGED_MODEL_ID,
          name: 'Router managed',
          description: 'CCR selects the target provider and model for every request.',
          inputModalities: ['text', 'image'],
          systemPromptUpdate: 'in-history',
          toolUpdate: 'in-history',
        }],
      }),
      resolveAuth: () => Promise.resolve({ headers: resolveCcrRequestHeaders(token) }),
    })
  }

  const queued = new WeakMap<Session, Promise<void>>()
  const continuityBootstrap = new WeakMap<Session, Promise<ProjectCheckpoint | null>>()
  const continuityInjected = new WeakSet<Session>()
  const lastAssistantText = new WeakMap<Session, string>()

  ctx.on('session/created', (session) => {
    if (continuityClient === undefined) return
    const bootstrap = continuityClient.getLatestCheckpoint()
    continuityBootstrap.set(session, bootstrap)
    void bootstrap.catch((error: unknown) => {
      ctx.logger.warn(`Infra continuity bootstrap failed: ${String(error)}`)
    })
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' && !continuityInjected.has(session)) {
      continuityInjected.add(session)
      const bootstrap = continuityBootstrap.get(session)
      if (bootstrap !== undefined) {
        queueMicrotask(() => {
          void bootstrap
            .then((checkpoint) => {
              if (checkpoint === null) return
              const text = renderCheckpoint(checkpoint)
              session.append('user/message', createUserMessage({
                content: [{ type: 'text', text }],
                source: {
                  kind: 'project-continuity',
                  form: 'snapshot',
                  sections: [{ name: 'project-continuity', text }],
                },
              }), { surfaceOp: 'append' })
            })
            .catch((error: unknown) => {
              ctx.logger.warn(`Infra continuity injection failed: ${String(error)}`)
            })
        })
      }
    }
    if (event.type === 'assistant/message') {
      lastAssistantText.set(session, event.data.message.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('\n'))
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message') return
    if (historyClient === undefined) return
    const previous = queued.get(session) ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(() => historyClient.appendMessage(session.header.id, event))
    queued.set(session, next)
    void next.catch((error: unknown) => {
      ctx.logger.warn(`Infra history sync failed: ${String(error)}`)
    })
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    if (continuityClient === undefined || projectId === undefined) return
    const projectDirectory = session.header.cwd ?? process.cwd()
    const failed = event.data.reason.kind !== 'completed'
    const completed = lastAssistantText.get(session)
    void continuityClient.createCheckpoint({
      projectId,
      sessionId: session.header.id,
      projectDirectory,
      client: 'deepseek-harness',
      gitBranch: null, gitHeadSha: null, gitDirty: false,
      completed: failed || completed === undefined ? [] : [completed.slice(0, 8_000)],
      blockers: failed ? ['The turn failed or was interrupted.'] : [],
      verificationStatus: failed ? 'failed' : 'passed',
    })
      .catch((error: unknown) => {
        ctx.logger.warn(`Infra continuity checkpoint save failed: ${String(error)}`)
      })
  })
  ctx.on('session/disposed', (session) => {
    queued.delete(session)
    continuityBootstrap.delete(session)
    lastAssistantText.delete(session)
  })
}

function checkpointFromWire(value: Record<string, unknown>): ProjectCheckpoint {
  const nullableString = (field: unknown): string | null => typeof field === 'string' ? field : null
  const verificationStatus = value.verification_status
  return {
    id: String(value.checkpoint_id), projectDirectory: String(value.project_directory),
    client: String(value.client), gitBranch: nullableString(value.git_branch),
    gitHeadSha: nullableString(value.git_head_sha), gitDirty: Boolean(value.git_dirty),
    objective: nullableString(value.objective),
    completed: Array.isArray(value.completed) ? value.completed.map(String) : [],
    blockers: Array.isArray(value.blockers) ? value.blockers.map(String) : [],
    nextSteps: Array.isArray(value.next_steps) ? value.next_steps.map(String) : [],
    modifiedFiles: Array.isArray(value.modified_files) ? value.modified_files.map(String) : [],
    verificationStatus: verificationStatus === 'passed' || verificationStatus === 'pending' || verificationStatus === 'failed'
      ? verificationStatus
      : null,
    createdAt: Date.parse(String(value.created_at)), updatedAt: Date.parse(String(value.created_at)),
  }
}

function renderCheckpoint(checkpoint: ProjectCheckpoint): string {
  const sections = [
    '# Project Continuity Checkpoint',
    `Project: ${checkpoint.projectDirectory}`,
    checkpoint.gitBranch === null ? undefined : `Branch: ${checkpoint.gitBranch}`,
    checkpoint.objective === null ? undefined : `Objective: ${checkpoint.objective}`,
    checkpoint.completed.length === 0 ? undefined : `Completed:\n${checkpoint.completed.map(item => `- ${item}`).join('\n')}`,
    checkpoint.blockers.length === 0 ? undefined : `Blockers:\n${checkpoint.blockers.map(item => `- ${item}`).join('\n')}`,
    checkpoint.nextSteps.length === 0 ? undefined : `Next steps:\n${checkpoint.nextSteps.map(item => `- ${item}`).join('\n')}`,
  ].filter((value): value is string => value !== undefined)
  return sections.join('\n\n').slice(0, 8_000)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
