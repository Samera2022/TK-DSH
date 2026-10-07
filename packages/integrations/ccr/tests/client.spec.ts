import { describe, expect, it, vi } from 'vitest'
import {
  CCR_PROVIDER_ID,
  CCR_ROUTER_MANAGED_MODEL_ID,
  CcrClient,
  InfraHistoryClient,
  InfraContinuityClient,
  inject,
  resolveInfraBaseUrl,
  resolveCcrRequestHeaders,
  resolveCcrBaseUrl,
  resolveCcrLlmAdapter,
} from '../src/index.ts'

describe('CCR bridge', () => {
  it('declares every service used during activation', () => {
    expect(inject).toContain('tools')
  })

  it('binds provider requests to the DSH CCR session', () => {
    expect(resolveCcrRequestHeaders('secret', 'dsh', 'session-1')).toEqual({
      authorization: 'Bearer secret',
      'x-cc-switch-client': 'dsh',
      'x-ccr-session-id': 'session-1',
    })
  })

  it('exposes one router-managed provider slot', () => {
    expect(CCR_PROVIDER_ID).toBe('ccr')
    expect(CCR_ROUTER_MANAGED_MODEL_ID).toBe('router-managed')
  })

  it('normalizes the configured base URL', () => {
    expect(resolveCcrBaseUrl(' http://127.0.0.1:3456/// ')).toBe('http://127.0.0.1:3456')
    expect(resolveCcrBaseUrl('  ')).toBeUndefined()
  })

  it('selects the protocol-compatible LLM adapter explicitly', () => {
    expect(resolveCcrLlmAdapter(undefined)).toBe('messages')
    expect(resolveCcrLlmAdapter(' pi-ai ')).toBe('pi-ai')
    expect(() => resolveCcrLlmAdapter('other')).toThrow('unsupported DSH CCR LLM adapter')
  })

  it('writes session messages to Infra instead of CCR history', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ stored: true }), { status: 201 }))
    const client = new InfraHistoryClient({ baseUrl: 'http://infra', projectId: 'prj-1', fetch })
    await client.appendMessage('ses-1', {
      type: 'user/message',
      seq: 7,
      data: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    } as never)

    expect(resolveInfraBaseUrl(' http://127.0.0.1:8787/// ')).toBe('http://127.0.0.1:8787')
    expect(fetch.mock.calls[0]?.[0]).toBe('http://infra/history')
    const rawBody = fetch.mock.calls[0]?.[1]?.body
    expect(typeof rawBody).toBe('string')
    if (typeof rawBody !== 'string') throw new TypeError('expected JSON request body')
    const body: unknown = JSON.parse(rawBody)
    expect(body).toMatchObject({
      project_id: 'prj-1',
      session_id: 'ses-1',
      actor: 'user',
    })
    if (body === null || typeof body !== 'object') throw new TypeError('expected object body')
    const record = body as Record<string, unknown>
    const content: unknown = record.content
    const occurredAt: unknown = record.occurred_at
    expect(typeof content).toBe('string')
    if (typeof content !== 'string') throw new TypeError('expected serialized content')
    expect(JSON.parse(content)).toEqual([{ type: 'text', text: 'hello' }])
    expect(typeof occurredAt).toBe('string')
  })

  it('requests the CCR integration snapshot without exposing credentials', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ skills: [{ id: 'review' }], mcpServers: [] }), { status: 200 }))
    const client = new CcrClient({ baseUrl: 'http://ccr', token: 'secret', fetch })
    await expect(client.getIntegrations()).resolves.toEqual({ skills: [{ id: 'review' }], mcpServers: [] })
    const request = fetch.mock.calls[0]?.[0]
    expect(request instanceof Request ? request.url : request).toBe('http://ccr/__ccr/integrations/v1')
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer secret')
  })

  it('creates and reads continuity checkpoints through Infra', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        checkpoint: {
          checkpoint_id: 'chk_1', project_directory: '/tmp/project',
          client: 'deepseek-harness',
          git_branch: 'main', git_head_sha: 'abc', git_dirty: false,
          objective: null,
          completed: [],
          blockers: [],
          next_steps: [], modified_files: [], verification_status: 'passed', created_at: '2026-10-06T00:00:00Z',
        },
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ checkpoint: null }), { status: 200 }))
    const client = new InfraContinuityClient({ baseUrl: 'http://infra', projectId: 'prj-1', fetch })
    await expect(client.createCheckpoint({ projectId: 'prj-1', sessionId: 'ses-1', projectDirectory: '/tmp/project' })).resolves.toMatchObject({
      id: 'chk_1',
    })
    await expect(client.getLatestCheckpoint('main')).resolves.toBeNull()
    expect(fetch.mock.calls[0]?.[0]).toBe('http://infra/continuity/checkpoints')
  })

  it('reports Infra continuity HTTP failures with response details', async () => {
    const client = new InfraContinuityClient({
      baseUrl: 'http://infra', projectId: 'prj-1',
      fetch: async () => new Response('offline', { status: 503 }),
    })
    await expect(client.getLatestCheckpoint()).rejects.toThrow('Infra continuity request failed (503): offline')
  })
})
