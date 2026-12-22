/** The Jira Source on a SourceContext: translation, the assigned poll and its cursor, the mirror, the channel, health. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Engine, key, type Ticket, type Trigger } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { apply as applyJira, jiraKind, pollRound } from '../src/sources/jira.ts'
import { commentTrigger, issueTrigger, JiraCommentSchema, JiraIssueSchema, jiraChannel, jiraPage, SOURCE } from '../src/sources/jira-trigger.ts'
import { sendJira } from '../src/sources/jira-channel.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { Commands } from '../src/infra/commands.ts'
import { CliError } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const issue = (key: string, fields: Record<string, unknown> = {}): unknown => ({
  key, id: key, fields: { summary: `Fix ${key}`, description: 'Do it.', reporter: { accountId: 'carol-1' },
    creator: { accountId: 'carol-1' }, created: '2026-12-22T00:00:00.000Z', updated: '2026-12-22T00:00:00.000Z',
    status: { name: 'To Do', statusCategory: { key: 'new' } }, ...fields } })
const comment = (id: string, fields: Record<string, unknown> = {}): unknown => ({ id, body: `Note ${id}`,
  author: { accountId: 'carol-1' }, created: '2026-12-22T12:00:00.000Z', updated: '2026-12-22T12:00:00.000Z', ...fields })
const settings = () => SettingsSchema.parse({ eval: { mode: 'auto' },
  policy: { sources: { jira: { allowed: [{ id: 'carol-1', name: 'Carol' }] } } },
  sources: { jira: { enabled: true, config: { baseUrl: 'https://jira.example.com', email: 'agent@example.com',
    watchAssigned: true, doneTransition: 'Done' } } } })

function host(overrides: Partial<SourceContextDeps> = {}, bare = false) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'jira-')), 'db.sqlite'))
  store.saveSettings(settings())
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  if (!bare) sources.register(jiraKind)
  const deployment = testDeployment()
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const sent: { id: string; text: string; channel: { source: string; thread: string; address: Record<string, string> } }[] = []
  const parts: SourceContextDeps = { store, engine, outbox: { send: message => { sent.push(message); store.receipts.add(message) } },
    commands, sources, deployment, ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  const value = { ...parts, context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(parts, kind) }
  const context = sourceContextOf(parts, jiraKind)
  return { ...value, ...context, health: board.all, board, store, engine, sources, receive, sent, commands }
}

/** Stubs global `fetch` with a route table; each call returns one queued JSON answer per URL prefix. */
function jira(h: ReturnType<typeof host>, routes: Record<string, unknown>): string[] {
  const paths: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const path = url.replace('https://jira.example.com/', '').replace(/\?.*$/, '').replace(/^(.+)\/(.+)$/, (_all, head, tail) =>
      /rest\/api\/2\/(?:issue|search)/.test(head) ? `${head}/${tail}` : url.replace('https://jira.example.com/', ''))
    paths.push(path)
    const matched = Object.entries(routes).find(([prefix]) => url.includes(prefix))
    if (!matched) return new Response(JSON.stringify({ errorMessages: [`no route ${path}`] }), { status: 404 })
    if (init?.method === 'POST') return new Response('{}', { status: 200 })
    return new Response(JSON.stringify(matched[1]), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch)
  return paths
}

beforeEach(() => { vi.stubEnv('JIRA_TOKEN', 'token-1') })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('Jira translation', () => {
  it('builds the trigger of an assigned issue from its reporter, with a stable id and its own thread', () => {
    const parsed = JiraIssueSchema.parse(issue('WEB-12'))
    const trigger = issueTrigger(parsed, 'https://jira.example.com')!
    expect(trigger.id).toBe(key('jira-issue', 'WEB-12'))
    expect(trigger.source).toBe('jira')
    expect(trigger.threads).toEqual([{ source: 'jira', id: 'WEB-12' }])
    expect(trigger.actor).toEqual({ source: 'jira', id: 'carol-1' })
    expect(trigger.human).toBe(true)
    expect(trigger.addressed).toBeUndefined()
    expect(trigger.channel).toEqual(jiraChannel('WEB-12', jiraPage('https://jira.example.com', 'WEB-12')))
    expect(trigger.meta).toMatchObject({ issue: 'WEB-12', kind: 'assigned', summary: 'Fix WEB-12' })
    expect(issueTrigger(JiraIssueSchema.parse(issue('WEB-13', { reporter: null, creator: {} })), ''), 'no requester, no trigger').toBeUndefined()
  })
  it('drops the agent\'s own comments and comments without an identity or text', () => {
    const parsed = JiraIssueSchema.parse(issue('WEB-12'))
    expect(commentTrigger(JiraCommentSchema.parse(comment('c1')), parsed, 'agent@example.com', 'https://jira.example.com'), 'the reporter speaks').toBeTruthy()
    expect(commentTrigger(JiraCommentSchema.parse(comment('c2', { author: { accountId: 'agent-1', emailAddress: 'agent@example.com' } })), parsed, 'agent@example.com', '')).toBeUndefined()
    expect(commentTrigger(JiraCommentSchema.parse(comment('c3', { body: '' })), parsed, 'agent@example.com', '')).toBeUndefined()
  })
})

describe('Jira poll', () => {
  it('ingests assigned issues once, then their new comments once, and moves the cursors', async () => {
    const h = host()
    const paths = jira(h, { 'rest/api/2/search': { issues: [issue('WEB-12')], total: 1 },
      'rest/api/2/issue/WEB-12?fields': issue('WEB-12', { updated: '2026-12-22T00:00:00.000Z' }),
      'rest/api/2/issue/WEB-12/comment': { startAt: 0, maxResults: 100, total: 1, issues: [], values: [comment('c1')] } })
    await pollRound(h, new AbortController().signal)
    expect(await h.receive.mock.results[0]!.value).toBe('stored')
    const first = h.receive.mock.calls[0]![0]!
    expect(first.meta).toMatchObject({ kind: 'assigned' })
    expect(h.store.get(KV.jira.issues('WEB-12'))).toEqual({ updated: '2026-12-22T00:00:00.000Z' })
    expect(h.health.jira).toMatchObject({ state: 'ready' })
    expect(paths.length).toBeGreaterThan(0)
    // A second round polls the followed issue: its thread now has a subscription, and the new comment arrives once.
    h.store.threads.save({ key: 'jira:WEB-12', ref: { source: 'jira', id: 'WEB-12' }, createdAt: '2026-12-22T00:00:00.000Z',
      subscriptions: ['k1'], correlated: [], pending: [], meta: { issue: 'WEB-12' } })
    await pollRound(h, new AbortController().signal)
    expect(h.receive).toHaveBeenCalledTimes(2)
    const second = h.receive.mock.calls[1]![0]!
    expect(second.meta).toMatchObject({ issue: 'WEB-12', kind: 'comment', commentId: 'c1' })
    expect(h.store.get(KV.jira.comments('WEB-12'))).toBe('2026-12-22T11:59:55.000Z')
    h.store.close()
  })
  it('filters an unknown event and receives comments only where the issue is followed', async () => {
    const h = host()
    jira(h, { 'rest/api/2/search': { issues: [], total: 0 }, 'rest/api/2/issue/WEB-12?fields': issue('WEB-12'),
      'rest/api/2/issue/WEB-12/comment': { startAt: 0, maxResults: 100, total: 0, issues: [], values: [] } })
    h.store.threads.save({ key: 'jira:WEB-12', ref: { source: 'jira', id: 'WEB-12' }, createdAt: '2026-12-01T00:00:00.000Z',
      subscriptions: [], correlated: [], pending: [], meta: {} })
    expect(h.sources.scope({ source: 'jira', meta: { kind: 'assigned' } })).toEqual({ listened: true, observed: true, row: 'assigned' })
    expect(h.sources.scope({ source: 'jira', meta: { kind: 'comment' } })).toEqual({ listened: true, observed: true, row: 'comments' })
    expect(h.sources.scope({ source: 'jira', meta: {} })).toEqual({ listened: false, reason: 'unknown_jira_event' })
    await pollRound(h, new AbortController().signal)
    expect(h.receive).not.toHaveBeenCalled()
    h.store.close()
  })
})

describe('Jira mirror', () => {
  const ticket = (id: string, ticket: Partial<Ticket> = {}): Ticket => ({ id, title: `Fix ${id}`, decisionId: `d-${id}`,
    mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'jira', id: 'carol-1' }, scope: '' },
    channels: [jiraChannel('WEB-12', jiraPage('https://jira.example.com', 'WEB-12'))], assignments: [], inputs: [], undelivered: [],
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', origin: { triggerId: 't0', triggerIds: [] }, ...ticket })

  it('posts the claim comment once per ticket and stops after it ends', async () => {
    const h = host()
    jira(h, { 'rest/api/2/search': { issues: [], total: 0 } })
    h.store.tickets.save(ticket('k1'))
    await pollRound(h, new AbortController().signal)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]!.text).toContain('Fix k1')
    expect(h.store.get(KV.jira.claimed)).toMatchObject({ k1: expect.any(String) })
    await pollRound(h, new AbortController().signal)
    expect(h.sent).toHaveLength(1)
    h.store.close()
  })
  it('transitions the issue to the configured status once its ticket ends completed, and records it once', async () => {
    const h = host()
    const paths = jira(h, { 'rest/api/2/search': { issues: [], total: 0 },
      'rest/api/2/issue/WEB-12/transitions': { transitions: [{ id: '31', name: 'Done' }] },
      'rest/api/2/issue/WEB-12?fields': issue('WEB-12') })
    h.store.tickets.save(ticket('k1', { ended: { at: '2026-12-03T00:00:00.000Z', by: 'executor', outcome: 'completed' } }))
    h.store.threads.save({ key: 'jira:WEB-12', ref: { source: 'jira', id: 'WEB-12' }, createdAt: '2026-12-22T00:00:00.000Z',
      subscriptions: ['k1'], correlated: [], pending: [], meta: {} })
    await pollRound(h, new AbortController().signal)
    expect(paths.filter(path => path.includes('/transitions')).length).toBeGreaterThanOrEqual(1)
    expect(h.store.get(KV.jira.done)).toMatchObject({ 'WEB-12': expect.any(String) })
    await pollRound(h, new AbortController().signal)
    expect(h.receive).not.toHaveBeenCalled()
    h.store.close()
  })
  it('queues the completion comment through the end notices, and none for a stopped ticket', () => {
    const ended = (outcome: Ticket['ended'] extends undefined ? never : 'completed' | 'merged' | 'stopped'): Ticket =>
      ticket('k1', { ended: { at: '2026-12-03T00:00:00.000Z', by: 'executor', outcome } })
    const notices = (state: Ticket) => jiraKind.endNotice!(state, '修复回归', testDeployment())
    expect(notices(ended('completed'))).toHaveLength(1)
    expect(notices(ended('completed'))[0]!.channel).toEqual(jiraChannel('WEB-12', jiraPage('https://jira.example.com', 'WEB-12')))
    expect(notices(ended('merged'))).toHaveLength(1)
    expect(notices(ended('stopped'))).toEqual([])
    const viaRegistry = new SourceRegistry(() => settings())
    const stop = viaRegistry.register(jiraKind); viaRegistry.register(jiraKindOfGithub())
    expect(viaRegistry.endNotices(ended('completed'), '修复回归', testDeployment())).toHaveLength(1)
    stop()
  })
})

describe('Jira channel', () => {
  it('posts a comment once, answers sent for a stored marker, and gone for a deleted issue', async () => {
    const h = host()
    const config = jiraKind.schema.parse({ baseUrl: 'https://jira.example.com', email: 'agent@example.com' })
    const message = { id: 'm1', channel: jiraChannel('WEB-12'), text: 'Done.', kind: 'notice' as const }
    const posts: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (init?.method === 'POST') { posts.push(url); return new Response(JSON.stringify({ id: 'new', body: 'Done.' }), { status: 201 }) }
      const body = { startAt: 0, maxResults: 100, total: posts.length ? 1 : 0, issues: [], values: posts.length ? [comment('c9', { body: 'Done.\n\n<!-- dsh-superagent:m1 -->' })] : [] }
      return new Response(JSON.stringify(url.includes('/comment') ? body : {}), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch)
    const host2 = { commands: h.commands, config }
    await expect(sendJira(host2, message)).resolves.toBe('sent')
    expect(posts).toHaveLength(1)
    await expect(sendJira(host2, message)).resolves.toBe('sent')
    expect(posts).toHaveLength(1)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"errorMessages":["Issue does not exist"]}', { status: 404 })))
    await expect(sendJira(host2, { ...message, id: 'm2' })).resolves.toBe('gone')
    h.store.close()
  })
})

describe('Jira plugin', () => {
  it('registers the kind, waits for setup, and unregisters on disposal', async () => {
    const h = host({ configured: () => false }, true)
    const ctx = { effect: (work: () => unknown) => work(), orchestrator: { sources: h.sources, context: h.context } }
    applyJira(ctx as never)
    expect(h.sources.kind('jira')).toBeDefined()
    await vi.waitFor(() => expect(h.health.jira).toMatchObject({ state: 'paused' }))
    expect(h.health.jira).toMatchObject({ state: 'paused', code: 'setupPending' })
    expect(jiraKind.find?.('web-12')).toEqual({ threads: ['jira:WEB-12'], terms: [] })
    expect(jiraKind.environment?.values({ deployment: testDeployment(), config: jiraKind.schema.parse({ baseUrl: 'https://jira.example.com' }),
      trigger: { id: 't', source: 'jira', threads: [{ source: 'jira', id: 'WEB-12' }], actor: { source: 'jira', id: 'c' }, human: true,
        at: '', text: '', meta: { issue: 'WEB-12', summary: 'Fix it' } } })).toEqual({ DSH_SUPERAGENT_JIRA_KEY: 'WEB-12',
      DSH_SUPERAGENT_JIRA_SUMMARY: 'Fix it', DSH_SUPERAGENT_JIRA_URL: jiraPage('https://jira.example.com', 'WEB-12') })
  })
})

/** A stand-in registration that proves end notices collect across kinds without importing the GitHub kind. */
function jiraKindOfGithub(): typeof jiraKind {
  return { ...jiraKind, kind: 'github-standin', health: ['github-standin'], endNotice: () => [] }
}
