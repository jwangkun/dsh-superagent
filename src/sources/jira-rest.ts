/**
 * Jira REST v2 client: reads and writes JSON over HTTPS with the operator's token from an environment variable, so the
 * token never reaches a command line or the stored configuration. Every path is validated against the configured site,
 * and failures carry the HTTP status as `CliError.code` like the CLI adapters do.
 */
import { z } from 'zod'
import { CliError } from '../infra/commands.ts'

/** One Jira REST v2 list page: Cloud and Server both return `startAt`, `maxResults` and `total`. */
export const PageSchema = z.looseObject({ startAt: z.number().int(), maxResults: z.number().int(), total: z.number().int(),
  values: z.array(z.unknown()).optional(), issues: z.array(z.unknown()).optional() })
export type JiraPage = z.infer<typeof PageSchema>

/** One search answer: REST v2 search returns issues. */
export const SearchSchema = z.looseObject({ issues: z.array(z.unknown()).default([]), total: z.number().int().default(0) })

/** A status transition the issue may perform, as `issue/<key>/transitions` returns it. */
export const TransitionSchema = z.looseObject({ id: z.string(), name: z.string() })

/** Credentials and site of one Jira Source instance, resolved per call so a token change applies without a restart. */
export interface JiraAuth {
  /** The site's root URL, without a trailing slash. */
  base: string
  headers: Record<string, string>
  /** The identity the Source signs in as when the token is a Cloud API token, else empty (a Server PAT names no user). */
  me: string
}

/**
 * Resolves the auth of a Jira Source instance from its configuration and the process environment. A configured user
 * means a Cloud API token sent as Basic auth over the user plus token, and `me` is that user; an empty user means a
 * Server or Data Center PAT sent as Bearer. A missing token throws at call time, so the Source's health shows it.
 */
export function jiraAuth(config: { baseUrl: string; email: string; tokenEnv: string }, env: Record<string, string | undefined>): JiraAuth {
  const base = config.baseUrl.replace(/\/+$/, '')
  const token = env[config.tokenEnv] ?? ''
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json',
    authorization: config.email
      ? `Basic ${Buffer.from(`${config.email}:${token}`, 'utf8').toString('base64')}`
      : `Bearer ${token}` }
  return { base, headers, me: config.email }
}

/**
 * Performs Jira REST v2 calls with the Source's own `fetch`, so secrets stay in the process environment and every call
 * honors the Source's abort signal with a per-call timeout.
 */
export class JiraHttp {
  constructor(private readonly auth: () => JiraAuth | undefined, private readonly signal: AbortSignal) {}

  /** Runs one authenticated request and parses its JSON response; a non-2xx status raises `CliError` with the status. */
  private async request(path: string, init: RequestInit | undefined, schema: z.ZodType<unknown>): Promise<unknown> {
    const resolved = this.auth()
    if (!resolved) throw new CliError('The Jira token environment variable is unset')
    if (!/^(?:rest\/api\/2\/)?[\w./[\]-]*(?:\?[\w=&%().,!*[\]-]*)?$/.test(path)) throw new Error(`Refusing the Jira path ${path}`)
    const response = await fetch(`${resolved.base}/${path}`, {
      ...init, signal: AbortSignal.any([this.signal, AbortSignal.timeout(90_000)]),
      headers: { ...resolved.headers, ...(init?.headers as Record<string, string> | undefined) },
    })
    const text = await response.text()
    if (!response.ok) throw new CliError(jiraMessage(text, response.status), response.status)
    try { return schema.parse(text ? JSON.parse(text) : {}) } catch (error) { throw new CliError(`Unreadable Jira response: ${String(error)}`) }
  }

  /** Reads one Jira REST v2 resource and validates its JSON. */
  get<T>(path: string, schema: z.ZodType<T>): Promise<T> { return this.request(path, undefined, schema) as Promise<T> }

  /** Writes one Jira REST v2 resource; an empty response parses as `{}`. */
  async post<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    return this.request(path, { method: 'POST', body: JSON.stringify(body) }, schema) as Promise<T>
  }

  /** Reads every page of a Jira list endpoint, following `startAt` until `total`; malformed items are skipped. */
  async pages<T>(path: string, item: z.ZodType<T>, perPage = 100): Promise<T[]> {
    const items: T[] = []
    for (let startAt = 0;; startAt += perPage) {
      const page = await this.get(`${path}${path.includes('?') ? '&' : '?'}startAt=${startAt}&maxResults=${perPage}`, PageSchema)
      const list = page.values ?? page.issues ?? []
      items.push(...list.flatMap(value => { const parsed = item.safeParse(value); return parsed.success ? [parsed.data] : [] }))
      if (list.length < perPage || startAt + list.length >= page.total) break
    }
    return items
  }
}

/** Extracts the readable message of a Jira error response; Cloud returns `errorMessages`/`errors`, Server a plain body. */
export function jiraMessage(text: string, status: number): string {
  try {
    const parsed = JSON.parse(text) as { errorMessages?: string[]; errors?: Record<string, string>; message?: string }
    const parts = [...parsed.errorMessages ?? [], ...Object.values(parsed.errors ?? {}), parsed.message ?? ''].filter(Boolean)
    if (parts.length) return `${parts.join('; ')} (HTTP ${status})`
  } catch { /* Non-JSON error bodies fall through to the status line. */ }
  return `Jira returned HTTP ${status}`
}
