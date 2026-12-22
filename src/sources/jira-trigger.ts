/** Normalizes Jira issues and issue comments into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { sameName } from '../infra/text.ts'

export const SOURCE = 'jira'

/** Jira reply address: one issue. */
export const jiraChannel = (issue: string, url?: string): ChannelRef =>
  ({ source: SOURCE, thread: `jira:${issue}`, address: { issue, ...(url ? { url } : {}) } })

/** The issue's page on the Jira site. */
export const jiraPage = (baseUrl: string, issue: string): string => `${baseUrl.replace(/\/+$/, '')}/browse/${issue}`

/** A Jira user as REST v2 returns it: Cloud gives `accountId`, Server gives `name`; every field may be absent. */
export const JiraUserSchema = z.looseObject({
  accountId: z.string().nullish(), name: z.string().nullish(), key: z.string().nullish(), emailAddress: z.string().nullish(),
}).transform(user => user ?? {})
export type JiraUser = z.infer<typeof JiraUserSchema>

/** A Jira comment; `id` is stable per comment and `updated` moves when it is edited. */
export const JiraCommentSchema = z.looseObject({
  id: z.string(), body: z.string().nullish(), author: JiraUserSchema.nullish().transform(user => user ?? {}),
  created: z.string().nullish(), updated: z.string().nullish(),
})
export type JiraComment = z.infer<typeof JiraCommentSchema>

/** An issue as the search endpoint and `issue/<key>` return it; REST v2 bodies are wiki markup text. */
export const JiraIssueSchema = z.looseObject({
  key: z.string(), id: z.string().nullish(),
  fields: z.looseObject({
    summary: z.string().nullish(), description: z.string().nullish(),
    creator: JiraUserSchema.nullish().transform(user => user ?? {}), reporter: JiraUserSchema.nullish().transform(user => user ?? {}),
    assignee: JiraUserSchema.nullish().transform(user => user ?? {}), created: z.string().nullish(), updated: z.string().nullish(),
    status: z.looseObject({ name: z.string().nullish(), statusCategory: z.looseObject({ key: z.string().nullish() }).nullish() }).nullish(),
    issuetype: z.looseObject({ name: z.string().nullish() }).nullish(),
  }),
})
export type JiraIssue = z.infer<typeof JiraIssueSchema>

/** Every identifier REST v2 gives a user, for matching the account the agent signs in as. */
const namesOf = (user: JiraUser): string[] => [user.accountId, user.name, user.key, user.emailAddress].filter(value => typeof value === 'string') as string[]

/** True when `user` is the account the Jira Source signs in as, whose own writes produce no Triggers. */
export const isSelf = (user: JiraUser, me: string): boolean => !!me && namesOf(user).some(value => sameName(value, me))

/** The person to attribute an issue to: its reporter, else its creator. */
const requester = (issue: JiraIssue): JiraUser => {
  const fields = issue.fields
  const reporter = namesOf(fields.reporter ?? {})
  return reporter.length ? fields.reporter! : fields.creator!
}

/** Reads a wiki-markup body as text; empty bodies stay empty. */
const bodyText = (body: string | null | undefined): string => (body ?? '').trim()

/**
 * Builds the Trigger of one Jira issue the agent sees through an assigned-task read. Nothing is addressed: a Jira
 * assignment is a proactive request whose candidacy the Policy's admission table decides, like every other proactive read.
 * @returns the Trigger, or undefined when the issue names no requester at all.
 */
export function issueTrigger(issue: JiraIssue, baseUrl: string): Trigger | undefined {
  const user = requester(issue)
  const id = namesOf(user)[0]
  if (!id) return undefined
  const url = jiraPage(baseUrl, issue.key)
  return { id: key('jira-issue', issue.key), source: SOURCE, threads: [{ source: SOURCE, id: issue.key }],
    actor: { source: SOURCE, id }, human: true, at: issue.fields.created ?? new Date().toISOString(),
    text: [issue.fields.summary ?? '', bodyText(issue.fields.description)].filter(Boolean).join('\n\n'),
    channel: jiraChannel(issue.key, url), url,
    meta: { issue: issue.key, kind: 'assigned', summary: issue.fields.summary ?? '', status: issue.fields.status?.name ?? '' } }
}

/**
 * Builds the Trigger of one Jira comment on an issue this Source follows.
 * @returns the Trigger, or undefined when the comment has no text, no author identity, or the author is the agent.
 */
export function commentTrigger(comment: JiraComment, issue: JiraIssue, me: string, baseUrl: string): Trigger | undefined {
  const user = comment.author
  if (isSelf(user, me)) return undefined
  const id = namesOf(user)[0]
  const body = bodyText(comment.body)
  if (!id || !body) return undefined
  const url = jiraPage(baseUrl, issue.key)
  return { id: key('jira-comment', issue.key, comment.id, comment.updated ?? comment.created ?? ''), source: SOURCE,
    threads: [{ source: SOURCE, id: issue.key }], actor: { source: SOURCE, id }, human: true, at: comment.created ?? new Date().toISOString(),
    text: body, channel: jiraChannel(issue.key, url), ...(url ? { url } : {}),
    meta: { issue: issue.key, kind: 'comment', commentId: comment.id, status: issue.fields.status?.name ?? '' } }
}
