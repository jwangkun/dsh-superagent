/** Jira source kind definition, assigned-issue polling, ticket mirroring, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type OutboundMessage, type Ticket, type Trigger } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks, Localized, SourceKind } from './kind.ts'
import { JiraHttp, TransitionSchema, jiraAuth } from './jira-rest.ts'
import { commentTrigger, isSelf, issueTrigger, JiraCommentSchema, JiraIssueSchema, jiraPage, SOURCE, type JiraIssue } from './jira-trigger.ts'
import { sendJira } from './jira-channel.ts'
import { cursorAt, pause, pollThreads as pollEach } from './poll.ts'

/**
 * The Jira Source reads REST v2 with the operator's token from an environment variable, so the token never enters the
 * stored configuration or a command line. Its proactive intake is the issues assigned to the agent's account
 * (`watchAssigned`), which become inferred candidates the Policy's admission table and the assessment decide on, the way
 * a tracker hands out work: nobody has to @ the agent. Comments on issues this Source follows arrive the same way.
 */
const JiraConfigSchema = z.object({
  baseUrl: z.string().trim().regex(/^https:\/\//, 'An https:// site URL').default(''),
  // The user the token belongs to (Cloud API token); empty sends a Server or Data Center PAT as Bearer.
  email: z.string().trim().default(''),
  tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'The name of an environment variable').default('JIRA_TOKEN'),
  // Pull the issues assigned to the agent that are not done, so the team's tracker is a task queue and not a chat.
  watchAssigned: z.boolean().default(false),
  // Appended to the assigned-issues JQL, such as `AND project = "WEB"`.
  jqlExtra: z.string().default(''),
  // Transition an issue to after its ticket ends as completed or merged, by name or id; empty changes nothing.
  doneTransition: z.string().default(''),
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
}).strict()
export type JiraConfig = z.infer<typeof JiraConfigSchema>

/** The search of the issues assigned to the agent that are not done, optionally scoped further by `jqlExtra`. */
const assignedJql = (extra: string): string =>
  `assignee = currentUser() AND statusCategory != Done${extra ? ` AND (${extra})` : ''} ORDER BY created ASC`
const ASSIGNED_FIELDS = 'key,summary,description,creator,reporter,assignee,created,updated,status,issuetype'
/** One row of the Source's part of the Policy: the issues assigned to the agent, and the comments on followed issues. */
const ROWS = { assigned: 'assigned', comments: 'comments' } as const

export const jiraKind: SourceKind<JiraConfig> = {
  kind: SOURCE,
  title: { zh: 'Jira', en: 'Jira' },
  description: { zh: '智能体的 Jira 账号；主动读取指派给它的未完成工单，并接收已关注工单上的评论。', en: 'The agent\'s Jira account; reads the unresolved issues assigned to it proactively and the comments on the issues it follows.' },
  schema: JiraConfigSchema,
  fields: [
    { key: 'baseUrl', type: 'text', pattern: 'https://[^\\s]+', label: { zh: 'Jira 站点', en: 'Jira site' },
      hint: { zh: '例如 https://jira.example.com 或 https://acme.atlassian.net。令牌放在 tokenEnv 命名的环境变量里，保存后重启 dsh-superagent。', en: 'For example https://jira.example.com or https://acme.atlassian.net. The token lives in the environment variable tokenEnv names; saving restarts dsh-superagent.' } },
    { key: 'email', type: 'text', label: { zh: '智能体的 Jira 账号', en: 'Agent Jira user' },
      hint: { zh: 'Cloud 填登录邮箱，令牌用 API token，按 Basic 发送；Server/Data Center 可留空，令牌用 PAT，按 Bearer 发送。留空时，智能体自己写的评论不算候选。', en: 'On Cloud the login email with an API token, sent as Basic auth; on Server or Data Center leave empty and use a PAT, sent as Bearer. While empty, comments the agent itself wrote cannot be told apart.' } },
    { key: 'tokenEnv', type: 'text', pattern: '[A-Z][A-Z0-9_]*', label: { zh: '令牌的环境变量', en: 'Token environment variable' },
      hint: { zh: '保存 Jira API token 或 PAT 的环境变量名（默认 JIRA_TOKEN）。令牌只放在环境里，不进配置。', en: 'The environment variable that holds the Jira API token or PAT (JIRA_TOKEN by default). The token lives only in the environment, never in the configuration.' } },
    { key: 'watchAssigned', type: 'switch', label: { zh: '读取指派给智能体的工单', en: 'Read issues assigned to the agent' },
      hint: { zh: '打开后，每隔一个轮询间隔读取指派给智能体且未完成的工单，作为主动候选交给评估；由策略的接收表「指派给智能体」一行决定是否成为候选，评估在自动模式下接单。@ 不再是唯一入口。', en: 'While on, every poll reads the unresolved issues assigned to the agent as proactive candidates for an assessment: the Policy\'s admission row Assigned to the agent decides candidacy, and the assessment accepts under the auto mode. No mention is needed.' } },
    { key: 'jqlExtra', type: 'text', advanced: true, label: { zh: '额外的 JQL 条件', en: 'Extra JQL' },
      hint: { zh: '追加到指派工单的 JQL 后，例如 project = "WEB" AND labels = agent。留空读全部项目。', en: 'Appended to the assigned-issues JQL, for example project = "WEB" AND labels = agent. Empty reads every project.' } },
    { key: 'doneTransition', type: 'text', advanced: true, label: { zh: '完成后的状态流转', en: 'Transition on completion' },
      hint: { zh: '工单以完成或合并结束后，把 Jira 工单流转到这个状态（按名字或 id，如 Done 或 31）。留空不改状态。', en: 'After a ticket ends completed or merged, the Jira issue transitions to this status, by name or id (Done or 31). Empty changes no status.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' },
      hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } }],
  // Assignments are observed only where the switch is on; comments arrive on issues this Source already follows.
  scope: ({ meta }, config) => meta.kind === 'assigned'
    ? { listened: true, observed: config.watchAssigned, row: ROWS.assigned }
    : meta.kind === 'comment' ? { listened: true, observed: true, row: ROWS.comments }
    : { listened: false, reason: 'unknown_jira_event' },
  health: ['jira'],
  channel: { send: sendJira, link: jiraLinkOf },
  threadContext: {
    messageId: trigger => String(trigger.meta.commentId ?? ''),
    read: async (_commands, trigger, _part, cursor, config) => {
      const http = jiraHttp(config)
      const issue = String(trigger.meta.issue ?? '')
      const comments = await readComments(http, issue, cursor)
      return { messages: comments.map(comment => ({ id: comment.id, from: authorId(comment), at: comment.created ?? '',
        text: comment.body ?? '', ...(isSelf(comment.author, jiraAuth(config, process.env).me) ? { bot: true as const } : {}) })),
        body: { comments } }
    },
  },
  // A Jira issue key, with or without a site, names one Thread; a ticket id names its messages too.
  find: query => {
    const issue = (/^([A-Z][A-Z0-9]+-\d+)$/i.exec(query.trim()) ?? /atlassian\.net\/browse\/([A-Z][A-Z0-9]+-\d+)/i.exec(query))?.[1]
    return { threads: issue ? [`jira:${issue.toUpperCase()}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1), name: z.string().trim().max(100).optional() }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().min(1) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 Jira 账号', en: 'Jira accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' } },
        { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' } }] }],
    explicit: { zh: '名单里的账号在工单描述或评论里 @ 智能体的账号；指派给智能体的工单经由「指派给智能体」一行成为候选。', en: 'An account on the list mentions the agent\'s account in the issue description or a comment; an issue assigned to the agent becomes a candidate through the Assigned row.' },
    rows(stored) {
      const config = JiraConfigSchema.partial().parse(stored)
      return [
        { id: ROWS.assigned, label: { zh: '指派给智能体', en: 'Assigned to the agent' },
          note: config.watchAssigned ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: !!config.watchAssigned, unlistedAddressed: true, unlistedUnaddressed: !!config.watchAssigned } },
        { id: ROWS.comments, label: { zh: '工单评论', en: 'Issue comments' }, note: { zh: '已关注工单', en: 'Followed issues' },
          cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_JIRA_KEY', description: { zh: '接下工单的 Jira 工单键（如 WEB-12）；工单不是从 Jira 来的时为空', en: 'The Jira issue key that started the ticket (WEB-12); empty when the ticket did not start on Jira' } },
      { key: 'DSH_SUPERAGENT_JIRA_SUMMARY', description: { zh: '该 Jira 工单的标题', en: 'The summary of that Jira issue' } },
      { key: 'DSH_SUPERAGENT_JIRA_URL', description: { zh: '该 Jira 工单的页面地址', en: 'The page URL of that Jira issue' } }],
    values: ({ config, trigger }) => {
      const origin = trigger?.source === SOURCE ? trigger : undefined
      const issue = origin ? String(origin.meta.issue ?? '') : ''
      return { DSH_SUPERAGENT_JIRA_KEY: issue, DSH_SUPERAGENT_JIRA_SUMMARY: origin ? String(origin.meta.summary ?? '') : '',
        DSH_SUPERAGENT_JIRA_URL: issue && config ? jiraPage(config.baseUrl, issue) : '' }
    },
  },
  /** Posts one completion comment on the issue when the ticket ends with its work: the write-back a tracker expects. */
  endNotice(ticket, request) {
    const outcome = ticket.ended?.outcome
    const channels = ticket.channels.filter(channel => channel.source === SOURCE)
    if ((outcome !== 'completed' && outcome !== 'merged') || !channels.length) return []
    const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
    const text = chinese
      ? outcome === 'merged' ? '改动已合并，实际做法与验证结论见后续回复；如需调整请直接评论。' : '已完成，实际做法与验证结论见后续回复；如需调整请直接评论。'
      : outcome === 'merged' ? 'The change has merged; the following replies state what was done. Comment here to adjust it.'
        : 'The work is complete; the following replies state what was done. Comment here to adjust it.'
    return channels.map(channel => ({ id: key('jira-complete', ticket.id, outcome, JSON.stringify(channel.address)), channel, text,
      kind: 'notice', ticketId: ticket.id }))
  },
}

/** The write-side link of a Jira reply; the address carries the issue's page. */
function jiraLinkOf(address: Record<string, string>, _links: ChannelLinks): ChannelLink {
  const issue = address.issue ?? ''
  return { url: address.url ?? '', label: { zh: `Jira ${issue}`, en: `Jira ${issue}` } }
}

export const name = 'dsh-superagent-jira'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(jiraKind), 'jira: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, jiraKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('jira', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}

/** Builds the REST client of one round from the stored configuration; undefined while the token is unset. */
function jiraHttp(config: JiraConfig, signal?: AbortSignal): JiraHttp {
  return new JiraHttp(() => jiraAuth(config, process.env), signal ?? AbortSignal.timeout(120_000))
}

/** Returns an error health once `failures` consecutive polls fail, or undefined so a single network interruption stays quiet. */
function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}

async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('jira', health('paused', 'setupPending')); return }
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<JiraConfig>(SOURCE)
    try {
      if (config) await pollRound(ctx, signal)
      else ctx.report('jira', health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('jira', failed)
    }
    await pause((config?.pollSeconds ?? 60) * 1000, signal)
  }
}

interface Round { started: string; assigned: number; comments: number; failures: string[]; tally: { skipped: number } }
const newRound = (started: string): Round => ({ started, assigned: 0, comments: 0, failures: [], tally: { skipped: 0 } })

/**
 * One polling round: the assigned issues (when watched), the comments of the issues this Source follows, and the
 * mirror of claim and completion onto Jira. Each part fails independently so all parts run before the round fails.
 */
export async function pollRound(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  const config = ctx.config<JiraConfig>(SOURCE)
  if (!config) return
  const round = newRound(new Date().toISOString())
  const http = jiraHttp(config, signal)
  if (config.watchAssigned) {
    try { await pollAssigned(ctx, round, http, config) }
    catch (error) { if (!signal.aborted) round.failures.push(`assigned: ${String(error)}`) }
  } else {
    // Switched off: forget the per-issue records so switching on starts from then, as the other Sources' streams do.
    for (const name of ctx.state.keys(KV.jira.issues as never)) ctx.state.set(KV.jira.issues(name), undefined)
  }
  try { await pollComments(ctx, round, http, config, signal) }
  catch (error) { if (!signal.aborted) round.failures.push(`comments: ${String(error)}`) }
  try { await mirrorTickets(ctx, round, http, config, signal) }
  catch (error) { if (!signal.aborted) round.failures.push(`mirror: ${String(error)}`) }
  if (round.failures.length) throw new Error(`${round.failures.length} Jira reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const scans = [...config.watchAssigned ? ['assigned issues'] : [], ...ctx.threads.subscribed(SOURCE).length ? ['followed issues'] : []]
  ctx.report('jira', { state: 'ready',
    detail: `${round.assigned} assigned, ${round.comments} comments${scans.length ? `; also reading ${scans.join(', ')}` : ''}; next poll ≥ ${config.pollSeconds}s${round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : ''}`,
    at: round.started })
}

/** Reads the issues assigned to the agent, ingesting each once and keeping the record of what has been seen. */
async function pollAssigned(ctx: SourceContext, round: Round, http: JiraHttp, config: JiraConfig): Promise<void> {
  const jql = encodeURIComponent(assignedJql(config.jqlExtra))
  const page = await http.get(`rest/api/2/search?jql=${jql}&fields=${ASSIGNED_FIELDS}&maxResults=50`, JiraSearchSchema)
  const issues = validIssues(page.issues, round)
  for (const issue of issues) {
    const stored = ctx.state.get(KV.jira.issues(issue.key))
    if (!stored) {
      const trigger = issueTrigger(issue, config.baseUrl)
      if (trigger) {
        await ctx.receive(trigger)
        ctx.threads.describe(`jira:${issue.key}`, { label: `${issue.key} ${issue.fields.summary ?? ''}`,
          url: jiraPage(config.baseUrl, issue.key), facts: { status: { label: { zh: '状态', en: 'Status' }, value: issue.fields.status?.name ?? '' } } })
        round.assigned += 1
      }
    }
    ctx.state.set(KV.jira.issues(issue.key), { updated: issue.fields.updated ?? '' })
  }
}

const JiraSearchSchema = z.looseObject({ issues: z.array(z.unknown()), total: z.number().int().default(0) })
const TransitionsSchema = z.looseObject({ transitions: z.array(TransitionSchema) })

/** Parses the issues of one search page, counting the malformed ones and continuing. */
function validIssues(list: readonly unknown[], round: Round): JiraIssue[] {
  return list.flatMap(value => { const parsed = JiraIssueSchema.safeParse(value); if (parsed.success) return [parsed.data]; round.tally.skipped += 1; return [] })
}

/** Reads the new comments of every subscribed Jira issue not already read this round, oldest first. */
async function pollComments(ctx: SourceContext, round: Round, http: JiraHttp, config: JiraConfig, signal: AbortSignal): Promise<void> {
  await pollEach(ctx, SOURCE, () => signal.aborted || !ctx.config(SOURCE), async thread => {
    const issue = String(thread.ref.id)
    const stored = ctx.state.get(KV.jira.issues(issue))
    const details = await http.get(`rest/api/2/issue/${encodeURIComponent(issue)}?fields=summary,status,updated`, JiraIssueSchema)
    ctx.threads.describe(thread.key, { label: `${issue} ${details.fields.summary ?? ''}`, url: jiraPage(config.baseUrl, issue),
      facts: { status: { label: { zh: '状态', en: 'Status' }, value: details.fields.status?.name ?? '' } } })
    const cursor = ctx.state.get(KV.jira.comments(issue)) ?? thread.createdAt
    const comments = (await readComments(http, issue, cursor)).filter(comment => comment.created
      && Date.parse(comment.created) >= Date.parse(cursor) && !isSelf(comment.author, config.email))
    for (const comment of comments) {
      if (signal.aborted) throw new Error('The Jira Source stopped during the poll')
      const trigger = commentTrigger(comment, details, config.email, config.baseUrl)
      if (trigger) { await ctx.receive(trigger); round.comments += 1 }
    }
    if (comments.length) {
      const newest = comments.map(comment => comment.updated ?? comment.created ?? '').sort().at(-1)!
      ctx.state.set(KV.jira.comments(issue), cursorAt(newest))
    }
    if (!stored) ctx.state.set(KV.jira.issues(issue), { updated: details.fields.updated ?? '' })
  })
}

/** Reads the comments of one issue after a cursor, oldest first; empty answers parse as none. */
async function readComments(http: JiraHttp, issue: string, cursor: string | undefined): Promise<z.infer<typeof JiraCommentSchema>[]> {
  const comments = await http.pages(`rest/api/2/issue/${encodeURIComponent(issue)}/comment`, JiraCommentSchema)
  return comments.filter(comment => !cursor || Date.parse(comment.created ?? '') >= Date.parse(cursor))
}

/** The account id a comment's author answers with, empty when the comment has no usable identity. */
function authorId(comment: z.infer<typeof JiraCommentSchema>): string {
  return [comment.author.accountId, comment.author.name, comment.author.key, comment.author.emailAddress].find(Boolean) ?? ''
}

/**
 * Mirrors the tracker's own conventions onto Jira: a claim comment the moment a Ticket of this Source starts, and the
 * status transition after it ends completed or merged. Each happens once per ticket or issue, retried by the next round.
 */
async function mirrorTickets(ctx: SourceContext, round: Round, http: JiraHttp, config: JiraConfig, signal: AbortSignal): Promise<void> {
  const claimed = ctx.state.get(KV.jira.claimed) ?? {}
  for (const ticket of ctx.tickets.open()) {
    const channel = ticket.channels.find(channel => channel.source === SOURCE)
    if (!channel || claimed[ticket.id]) continue
    if (signal.aborted) return
    const chinese = /\p{Script=Han}/u.test(ticket.title) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ticket.title)
    const text = chinese
      ? `已认领：${ticket.title}。按接单范围处理，完成后会在此回复实际做法。`
      : `Claimed: ${ticket.title}. Worked per its scope; the replies here state what was done once it finishes.`
    ctx.notify({ id: key('jira-claim', ticket.id, ticket.updatedAt), channel, text, kind: 'notice', ticketId: ticket.id })
    claimed[ticket.id] = round.started
  }
  ctx.state.set(KV.jira.claimed, claimed)
  if (!config.doneTransition) return
  const done = ctx.state.get(KV.jira.done) ?? {}
  for (const thread of ctx.threads.subscribed(SOURCE)) {
    const issue = String(thread.ref.id)
    if (done[issue]) continue
    const ended = thread.subscriptions.map(id => ctx.tickets.get(id)).find(ticket => !!ticket?.ended
      && (ticket.ended.outcome === 'completed' || ticket.ended.outcome === 'merged'))
    if (!ended || !ended.ended) continue
    if (signal.aborted) return
    await transitionToDone(ctx, round, http, issue, config.doneTransition, ended.ended.outcome)
    done[issue] = round.started
  }
  ctx.state.set(KV.jira.done, done)
}

/** Transitions an issue to the status `doneTransition` names, matching by name or id; a failed match records nothing. */
async function transitionToDone(ctx: SourceContext, round: Round, http: JiraHttp, issue: string, done: string, outcome: string): Promise<void> {
  try {
    const transitions = await http.get(`rest/api/2/issue/${encodeURIComponent(issue)}/transitions`, TransitionsSchema)
    const wanted = transitions.transitions.find(item => item.id === done || item.name.toLowerCase() === done.toLowerCase())
    if (!wanted) throw new CliError(`No Jira transition named ${done} on ${issue}`)
    await http.post(`rest/api/2/issue/${encodeURIComponent(issue)}/transitions`, { transition: { id: wanted.id } }, z.looseObject({}))
    ctx.threads.describe(`jira:${issue}`, { facts: { status: { label: { zh: '状态', en: 'Status' }, value: done } } })
  } catch (error) {
    round.failures.push(`transition ${issue} (${outcome}): ${String(error)}`)
  }
}
