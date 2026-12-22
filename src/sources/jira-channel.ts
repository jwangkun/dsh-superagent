/** Jira outbound channel: posts issue comments under the account the Source signs in as. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import type { SourceContext } from './host.ts'
import { JiraHttp, jiraAuth } from './jira-rest.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import type { JiraConfig } from './jira.ts'

/** One comment as `issue/<key>/comment` returns it; the body is wiki markup text under REST v2. */
const StoredCommentSchema = z.looseObject({ id: z.string(), body: z.string().nullish() })
/** True when the issue is gone for good: Jira answers 404 for a deleted issue and 410 for a moved one. */
const gone = (error: unknown): boolean => error instanceof CliError && (error.code === 404 || error.code === 410)

/**
 * Posts a comment carrying an embedded HTML marker, so a retry never creates a duplicate: the marker names the message
 * id, and a stored comment with it counts as delivered. Jira answers 404 for a deleted issue, which is permanent here.
 */
export async function sendJira(host: Pick<SourceContext, 'commands'> & { config: JiraConfig }, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const issue = String(message.channel.address.issue ?? '')
  if (!issue) throw new Error('Missing Jira reply target')
  const http = new JiraHttp(() => jiraAuth(host.config, process.env), AbortSignal.timeout(120_000))
  try {
    const marker = `<!-- dsh-superagent:${message.id} -->`
    const comments = await http.pages(`rest/api/2/issue/${encodeURIComponent(issue)}/comment`, StoredCommentSchema)
    if (comments.some(comment => (comment.body ?? '').includes(marker))) return 'sent'
    await http.post(`rest/api/2/issue/${encodeURIComponent(issue)}/comment`, { body: `${message.text}\n\n${marker}` }, StoredCommentSchema)
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}

export function jiraLink(address: Record<string, string>, _links: ChannelLinks): ChannelLink {
  const issue = address.issue ?? ''
  return { url: address.url ?? '', label: { zh: `Jira ${issue}`, en: `Jira ${issue}` } }
}
