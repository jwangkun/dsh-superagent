import { _ as key, c as KV, h as sameName, i as pollThreads, l as CliError, n as cursorAt, o as health, r as pause, s as sourceContext } from "./poll-Dvy1z5Ol.js";
import { z } from "zod";
// src/sources/jira-rest.ts
/**
* Jira REST v2 client: reads and writes JSON over HTTPS with the operator's token from an environment variable, so the
* token never reaches a command line or the stored configuration. Every path is validated against the configured site,
* and failures carry the HTTP status as `CliError.code` like the CLI adapters do.
*/
/** One Jira REST v2 list page: Cloud and Server both return `startAt`, `maxResults` and `total`. */
const PageSchema = z.looseObject({
	startAt: z.number().int(),
	maxResults: z.number().int(),
	total: z.number().int(),
	values: z.array(z.unknown()).optional(),
	issues: z.array(z.unknown()).optional()
});
z.looseObject({
	issues: z.array(z.unknown()).default([]),
	total: z.number().int().default(0)
});
/** A status transition the issue may perform, as `issue/<key>/transitions` returns it. */
const TransitionSchema = z.looseObject({
	id: z.string(),
	name: z.string()
});
/**
* Resolves the auth of a Jira Source instance from its configuration and the process environment. A configured user
* means a Cloud API token sent as Basic auth over the user plus token, and `me` is that user; an empty user means a
* Server or Data Center PAT sent as Bearer. A missing token throws at call time, so the Source's health shows it.
*/
function jiraAuth(config, env) {
	const base = config.baseUrl.replace(/\/+$/, "");
	const token = env[config.tokenEnv] ?? "";
	return {
		base,
		headers: {
			accept: "application/json",
			"content-type": "application/json",
			authorization: config.email ? `Basic ${Buffer.from(`${config.email}:${token}`, "utf8").toString("base64")}` : `Bearer ${token}`
		},
		me: config.email
	};
}
/**
* Performs Jira REST v2 calls with the Source's own `fetch`, so secrets stay in the process environment and every call
* honors the Source's abort signal with a per-call timeout.
*/
var JiraHttp = class {
	auth;
	signal;
	constructor(auth, signal) {
		this.auth = auth;
		this.signal = signal;
	}
	/** Runs one authenticated request and parses its JSON response; a non-2xx status raises `CliError` with the status. */
	async request(path, init, schema) {
		const resolved = this.auth();
		if (!resolved) throw new CliError("The Jira token environment variable is unset");
		if (!/^(?:rest\/api\/2\/)?[\w./[\]-]*(?:\?[\w=&%().,!*[\]-]*)?$/.test(path)) throw new Error(`Refusing the Jira path ${path}`);
		const response = await fetch(`${resolved.base}/${path}`, {
			...init,
			signal: AbortSignal.any([this.signal, AbortSignal.timeout(9e4)]),
			headers: {
				...resolved.headers,
				...init?.headers
			}
		});
		const text = await response.text();
		if (!response.ok) throw new CliError(jiraMessage(text, response.status), response.status);
		try {
			return schema.parse(text ? JSON.parse(text) : {});
		} catch (error) {
			throw new CliError(`Unreadable Jira response: ${String(error)}`);
		}
	}
	/** Reads one Jira REST v2 resource and validates its JSON. */
	get(path, schema) {
		return this.request(path, void 0, schema);
	}
	/** Writes one Jira REST v2 resource; an empty response parses as `{}`. */
	async post(path, body, schema) {
		return this.request(path, {
			method: "POST",
			body: JSON.stringify(body)
		}, schema);
	}
	/** Reads every page of a Jira list endpoint, following `startAt` until `total`; malformed items are skipped. */
	async pages(path, item, perPage = 100) {
		const items = [];
		for (let startAt = 0;; startAt += perPage) {
			const page = await this.get(`${path}${path.includes("?") ? "&" : "?"}startAt=${startAt}&maxResults=${perPage}`, PageSchema);
			const list = page.values ?? page.issues ?? [];
			items.push(...list.flatMap((value) => {
				const parsed = item.safeParse(value);
				return parsed.success ? [parsed.data] : [];
			}));
			if (list.length < perPage || startAt + list.length >= page.total) break;
		}
		return items;
	}
};
/** Extracts the readable message of a Jira error response; Cloud returns `errorMessages`/`errors`, Server a plain body. */
function jiraMessage(text, status) {
	try {
		const parsed = JSON.parse(text);
		const parts = [
			...parsed.errorMessages ?? [],
			...Object.values(parsed.errors ?? {}),
			parsed.message ?? ""
		].filter(Boolean);
		if (parts.length) return `${parts.join("; ")} (HTTP ${status})`;
	} catch {}
	return `Jira returned HTTP ${status}`;
}
// src/sources/jira-trigger.ts
/** Normalizes Jira issues and issue comments into domain Triggers. */
const SOURCE = "jira";
/** Jira reply address: one issue. */
const jiraChannel = (issue, url) => ({
	source: SOURCE,
	thread: `jira:${issue}`,
	address: {
		issue,
		...url ? { url } : {}
	}
});
/** The issue's page on the Jira site. */
const jiraPage = (baseUrl, issue) => `${baseUrl.replace(/\/+$/, "")}/browse/${issue}`;
/** A Jira user as REST v2 returns it: Cloud gives `accountId`, Server gives `name`; every field may be absent. */
const JiraUserSchema = z.looseObject({
	accountId: z.string().nullish(),
	name: z.string().nullish(),
	key: z.string().nullish(),
	emailAddress: z.string().nullish()
}).transform((user) => user ?? {});
/** A Jira comment; `id` is stable per comment and `updated` moves when it is edited. */
const JiraCommentSchema = z.looseObject({
	id: z.string(),
	body: z.string().nullish(),
	author: JiraUserSchema.nullish().transform((user) => user ?? {}),
	created: z.string().nullish(),
	updated: z.string().nullish()
});
/** An issue as the search endpoint and `issue/<key>` return it; REST v2 bodies are wiki markup text. */
const JiraIssueSchema = z.looseObject({
	key: z.string(),
	id: z.string().nullish(),
	fields: z.looseObject({
		summary: z.string().nullish(),
		description: z.string().nullish(),
		creator: JiraUserSchema.nullish().transform((user) => user ?? {}),
		reporter: JiraUserSchema.nullish().transform((user) => user ?? {}),
		assignee: JiraUserSchema.nullish().transform((user) => user ?? {}),
		created: z.string().nullish(),
		updated: z.string().nullish(),
		status: z.looseObject({
			name: z.string().nullish(),
			statusCategory: z.looseObject({ key: z.string().nullish() }).nullish()
		}).nullish(),
		issuetype: z.looseObject({ name: z.string().nullish() }).nullish()
	})
});
/** Every identifier REST v2 gives a user, for matching the account the agent signs in as. */
const namesOf = (user) => [
	user.accountId,
	user.name,
	user.key,
	user.emailAddress
].filter((value) => typeof value === "string");
/** True when `user` is the account the Jira Source signs in as, whose own writes produce no Triggers. */
const isSelf = (user, me) => !!me && namesOf(user).some((value) => sameName(value, me));
/** The person to attribute an issue to: its reporter, else its creator. */
const requester = (issue) => {
	const fields = issue.fields;
	return namesOf(fields.reporter ?? {}).length ? fields.reporter : fields.creator;
};
/** Reads a wiki-markup body as text; empty bodies stay empty. */
const bodyText = (body) => (body ?? "").trim();
/**
* Builds the Trigger of one Jira issue the agent sees through an assigned-task read. Nothing is addressed: a Jira
* assignment is a proactive request whose candidacy the Policy's admission table decides, like every other proactive read.
* @returns the Trigger, or undefined when the issue names no requester at all.
*/
function issueTrigger(issue, baseUrl) {
	const user = requester(issue);
	const id = namesOf(user)[0];
	if (!id) return void 0;
	const url = jiraPage(baseUrl, issue.key);
	return {
		id: key("jira-issue", issue.key),
		source: SOURCE,
		threads: [{
			source: SOURCE,
			id: issue.key
		}],
		actor: {
			source: SOURCE,
			id
		},
		human: true,
		at: issue.fields.created ?? (/* @__PURE__ */ new Date()).toISOString(),
		text: [issue.fields.summary ?? "", bodyText(issue.fields.description)].filter(Boolean).join("\n\n"),
		channel: jiraChannel(issue.key, url),
		url,
		meta: {
			issue: issue.key,
			kind: "assigned",
			summary: issue.fields.summary ?? "",
			status: issue.fields.status?.name ?? ""
		}
	};
}
/**
* Builds the Trigger of one Jira comment on an issue this Source follows.
* @returns the Trigger, or undefined when the comment has no text, no author identity, or the author is the agent.
*/
function commentTrigger(comment, issue, me, baseUrl) {
	const user = comment.author;
	if (isSelf(user, me)) return void 0;
	const id = namesOf(user)[0];
	const body = bodyText(comment.body);
	if (!id || !body) return void 0;
	const url = jiraPage(baseUrl, issue.key);
	return {
		id: key("jira-comment", issue.key, comment.id, comment.updated ?? comment.created ?? ""),
		source: SOURCE,
		threads: [{
			source: SOURCE,
			id: issue.key
		}],
		actor: {
			source: SOURCE,
			id
		},
		human: true,
		at: comment.created ?? (/* @__PURE__ */ new Date()).toISOString(),
		text: body,
		channel: jiraChannel(issue.key, url),
		...url ? { url } : {},
		meta: {
			issue: issue.key,
			kind: "comment",
			commentId: comment.id,
			status: issue.fields.status?.name ?? ""
		}
	};
}
// src/sources/jira-channel.ts
/** Jira outbound channel: posts issue comments under the account the Source signs in as. */
/** One comment as `issue/<key>/comment` returns it; the body is wiki markup text under REST v2. */
const StoredCommentSchema = z.looseObject({
	id: z.string(),
	body: z.string().nullish()
});
/** True when the issue is gone for good: Jira answers 404 for a deleted issue and 410 for a moved one. */
const gone = (error) => error instanceof CliError && (error.code === 404 || error.code === 410);
/**
* Posts a comment carrying an embedded HTML marker, so a retry never creates a duplicate: the marker names the message
* id, and a stored comment with it counts as delivered. Jira answers 404 for a deleted issue, which is permanent here.
*/
async function sendJira(host, message) {
	const issue = String(message.channel.address.issue ?? "");
	if (!issue) throw new Error("Missing Jira reply target");
	const http = new JiraHttp(() => jiraAuth(host.config, process.env), AbortSignal.timeout(12e4));
	try {
		const marker = `<!-- dsh-superagent:${message.id} -->`;
		if ((await http.pages(`rest/api/2/issue/${encodeURIComponent(issue)}/comment`, StoredCommentSchema)).some((comment) => (comment.body ?? "").includes(marker))) return "sent";
		await http.post(`rest/api/2/issue/${encodeURIComponent(issue)}/comment`, { body: `${message.text}\n\n${marker}` }, StoredCommentSchema);
		return "sent";
	} catch (error) {
		if (gone(error)) return "gone";
		throw error;
	}
}
// src/sources/jira.ts
/**
* The Jira Source reads REST v2 with the operator's token from an environment variable, so the token never enters the
* stored configuration or a command line. Its proactive intake is the issues assigned to the agent's account
* (`watchAssigned`), which become inferred candidates the Policy's admission table and the assessment decide on, the way
* a tracker hands out work: nobody has to @ the agent. Comments on issues this Source follows arrive the same way.
*/
const JiraConfigSchema = z.object({
	baseUrl: z.string().trim().regex(/^https:\/\//, "An https:// site URL").default(""),
	email: z.string().trim().default(""),
	tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/, "The name of an environment variable").default("JIRA_TOKEN"),
	watchAssigned: z.boolean().default(false),
	jqlExtra: z.string().default(""),
	doneTransition: z.string().default(""),
	pollSeconds: z.number().int().min(60).max(3600).default(60),
	failuresBeforeError: z.number().int().min(1).max(20).default(3)
}).strict();
/** The search of the issues assigned to the agent that are not done, optionally scoped further by `jqlExtra`. */
const assignedJql = (extra) => `assignee = currentUser() AND statusCategory != Done${extra ? ` AND (${extra})` : ""} ORDER BY created ASC`;
const ASSIGNED_FIELDS = "key,summary,description,creator,reporter,assignee,created,updated,status,issuetype";
/** One row of the Source's part of the Policy: the issues assigned to the agent, and the comments on followed issues. */
const ROWS = {
	assigned: "assigned",
	comments: "comments"
};
const jiraKind = {
	kind: SOURCE,
	title: {
		zh: "Jira",
		en: "Jira"
	},
	description: {
		zh: "智能体的 Jira 账号；主动读取指派给它的未完成工单，并接收已关注工单上的评论。",
		en: "The agent's Jira account; reads the unresolved issues assigned to it proactively and the comments on the issues it follows."
	},
	schema: JiraConfigSchema,
	fields: [
		{
			key: "baseUrl",
			type: "text",
			pattern: "https://[^\\s]+",
			label: {
				zh: "Jira 站点",
				en: "Jira site"
			},
			hint: {
				zh: "例如 https://jira.example.com 或 https://acme.atlassian.net。令牌放在 tokenEnv 命名的环境变量里，保存后重启 dsh-superagent。",
				en: "For example https://jira.example.com or https://acme.atlassian.net. The token lives in the environment variable tokenEnv names; saving restarts dsh-superagent."
			}
		},
		{
			key: "email",
			type: "text",
			label: {
				zh: "智能体的 Jira 账号",
				en: "Agent Jira user"
			},
			hint: {
				zh: "Cloud 填登录邮箱，令牌用 API token，按 Basic 发送；Server/Data Center 可留空，令牌用 PAT，按 Bearer 发送。留空时，智能体自己写的评论不算候选。",
				en: "On Cloud the login email with an API token, sent as Basic auth; on Server or Data Center leave empty and use a PAT, sent as Bearer. While empty, comments the agent itself wrote cannot be told apart."
			}
		},
		{
			key: "tokenEnv",
			type: "text",
			pattern: "[A-Z][A-Z0-9_]*",
			label: {
				zh: "令牌的环境变量",
				en: "Token environment variable"
			},
			hint: {
				zh: "保存 Jira API token 或 PAT 的环境变量名（默认 JIRA_TOKEN）。令牌只放在环境里，不进配置。",
				en: "The environment variable that holds the Jira API token or PAT (JIRA_TOKEN by default). The token lives only in the environment, never in the configuration."
			}
		},
		{
			key: "watchAssigned",
			type: "switch",
			label: {
				zh: "读取指派给智能体的工单",
				en: "Read issues assigned to the agent"
			},
			hint: {
				zh: "打开后，每隔一个轮询间隔读取指派给智能体且未完成的工单，作为主动候选交给评估；由策略的接收表「指派给智能体」一行决定是否成为候选，评估在自动模式下接单。@ 不再是唯一入口。",
				en: "While on, every poll reads the unresolved issues assigned to the agent as proactive candidates for an assessment: the Policy's admission row Assigned to the agent decides candidacy, and the assessment accepts under the auto mode. No mention is needed."
			}
		},
		{
			key: "jqlExtra",
			type: "text",
			advanced: true,
			label: {
				zh: "额外的 JQL 条件",
				en: "Extra JQL"
			},
			hint: {
				zh: "追加到指派工单的 JQL 后，例如 project = \"WEB\" AND labels = agent。留空读全部项目。",
				en: "Appended to the assigned-issues JQL, for example project = \"WEB\" AND labels = agent. Empty reads every project."
			}
		},
		{
			key: "doneTransition",
			type: "text",
			advanced: true,
			label: {
				zh: "完成后的状态流转",
				en: "Transition on completion"
			},
			hint: {
				zh: "工单以完成或合并结束后，把 Jira 工单流转到这个状态（按名字或 id，如 Done 或 31）。留空不改状态。",
				en: "After a ticket ends completed or merged, the Jira issue transitions to this status, by name or id (Done or 31). Empty changes no status."
			}
		},
		{
			key: "pollSeconds",
			type: "number",
			advanced: true,
			min: 60,
			max: 3600,
			label: {
				zh: "轮询间隔 / 秒",
				en: "Polling interval / seconds"
			}
		},
		{
			key: "failuresBeforeError",
			type: "number",
			advanced: true,
			min: 1,
			max: 20,
			label: {
				zh: "连续失败几次后报告异常",
				en: "Failed polls before reporting an error"
			},
			hint: {
				zh: "单次网络中断会在下一次轮询时自动重试，不必报告。",
				en: "A single network interruption is retried on the next poll and need not be reported."
			}
		}
	],
	scope: ({ meta }, config) => meta.kind === "assigned" ? {
		listened: true,
		observed: config.watchAssigned,
		row: ROWS.assigned
	} : meta.kind === "comment" ? {
		listened: true,
		observed: true,
		row: ROWS.comments
	} : {
		listened: false,
		reason: "unknown_jira_event"
	},
	health: ["jira"],
	channel: {
		send: sendJira,
		link: jiraLinkOf
	},
	threadContext: {
		messageId: (trigger) => String(trigger.meta.commentId ?? ""),
		read: async (_commands, trigger, _part, cursor, config) => {
			const comments = await readComments(jiraHttp(config), String(trigger.meta.issue ?? ""), cursor);
			return {
				messages: comments.map((comment) => ({
					id: comment.id,
					from: authorId(comment),
					at: comment.created ?? "",
					text: comment.body ?? "",
					...isSelf(comment.author, jiraAuth(config, process.env).me) ? { bot: true } : {}
				})),
				body: { comments }
			};
		}
	},
	find: (query) => {
		const issue = (/^([A-Z][A-Z0-9]+-\d+)$/i.exec(query.trim()) ?? /atlassian\.net\/browse\/([A-Z][A-Z0-9]+-\d+)/i.exec(query))?.[1];
		return {
			threads: issue ? [`jira:${issue.toUpperCase()}`] : [],
			terms: []
		};
	},
	policy: {
		schema: z.object({
			allowed: z.array(z.object({
				id: z.string().min(1),
				name: z.string().trim().max(100).optional()
			}).strict()).default([]),
			bots: z.array(z.object({ id: z.string().min(1) }).strict()).optional()
		}).strict(),
		fields: [{
			key: "allowed",
			type: "rows",
			label: {
				zh: "能发起工作的 Jira 账号",
				en: "Jira accounts that may originate work"
			},
			columns: [{
				key: "id",
				type: "text",
				label: {
					zh: "账号",
					en: "Account"
				}
			}, {
				key: "name",
				type: "text",
				label: {
					zh: "名字",
					en: "Name"
				},
				optional: true
			}]
		}, {
			key: "bots",
			type: "rows",
			label: {
				zh: "评论可以成为候选的机器人",
				en: "Bots whose comments may become candidates"
			},
			columns: [{
				key: "id",
				type: "text",
				label: {
					zh: "账号",
					en: "Account"
				}
			}]
		}],
		explicit: {
			zh: "名单里的账号在工单描述或评论里 @ 智能体的账号；指派给智能体的工单经由「指派给智能体」一行成为候选。",
			en: "An account on the list mentions the agent's account in the issue description or a comment; an issue assigned to the agent becomes a candidate through the Assigned row."
		},
		rows(stored) {
			const config = JiraConfigSchema.partial().parse(stored);
			return [{
				id: ROWS.assigned,
				label: {
					zh: "指派给智能体",
					en: "Assigned to the agent"
				},
				note: config.watchAssigned ? {
					zh: "接收",
					en: "Received"
				} : {
					zh: "不接收",
					en: "Not received"
				},
				cells: {
					listedUnaddressed: !!config.watchAssigned,
					unlistedAddressed: true,
					unlistedUnaddressed: !!config.watchAssigned
				}
			}, {
				id: ROWS.comments,
				label: {
					zh: "工单评论",
					en: "Issue comments"
				},
				note: {
					zh: "已关注工单",
					en: "Followed issues"
				},
				cells: {
					listedUnaddressed: true,
					unlistedAddressed: true,
					unlistedUnaddressed: true
				}
			}];
		}
	},
	environment: {
		variables: [
			{
				key: "DSH_SUPERAGENT_JIRA_KEY",
				description: {
					zh: "接下工单的 Jira 工单键（如 WEB-12）；工单不是从 Jira 来的时为空",
					en: "The Jira issue key that started the ticket (WEB-12); empty when the ticket did not start on Jira"
				}
			},
			{
				key: "DSH_SUPERAGENT_JIRA_SUMMARY",
				description: {
					zh: "该 Jira 工单的标题",
					en: "The summary of that Jira issue"
				}
			},
			{
				key: "DSH_SUPERAGENT_JIRA_URL",
				description: {
					zh: "该 Jira 工单的页面地址",
					en: "The page URL of that Jira issue"
				}
			}
		],
		values: ({ config, trigger }) => {
			const origin = trigger?.source === "jira" ? trigger : void 0;
			const issue = origin ? String(origin.meta.issue ?? "") : "";
			return {
				DSH_SUPERAGENT_JIRA_KEY: issue,
				DSH_SUPERAGENT_JIRA_SUMMARY: origin ? String(origin.meta.summary ?? "") : "",
				DSH_SUPERAGENT_JIRA_URL: issue && config ? jiraPage(config.baseUrl, issue) : ""
			};
		}
	},
	/** Posts one completion comment on the issue when the ticket ends with its work: the write-back a tracker expects. */
	endNotice(ticket, request) {
		const outcome = ticket.ended?.outcome;
		const channels = ticket.channels.filter((channel) => channel.source === SOURCE);
		if (outcome !== "completed" && outcome !== "merged" || !channels.length) return [];
		const text = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request) ? outcome === "merged" ? "改动已合并，实际做法与验证结论见后续回复；如需调整请直接评论。" : "已完成，实际做法与验证结论见后续回复；如需调整请直接评论。" : outcome === "merged" ? "The change has merged; the following replies state what was done. Comment here to adjust it." : "The work is complete; the following replies state what was done. Comment here to adjust it.";
		return channels.map((channel) => ({
			id: key("jira-complete", ticket.id, outcome, JSON.stringify(channel.address)),
			channel,
			text,
			kind: "notice",
			ticketId: ticket.id
		}));
	}
};
/** The write-side link of a Jira reply; the address carries the issue's page. */
function jiraLinkOf(address, _links) {
	const issue = address.issue ?? "";
	return {
		url: address.url ?? "",
		label: {
			zh: `Jira ${issue}`,
			en: `Jira ${issue}`
		}
	};
}
const name = "dsh-superagent-jira";
const inject = ["orchestrator"];
function apply(ctx) {
	ctx.effect(() => ctx.orchestrator.sources.register(jiraKind), "jira: source kind");
	ctx.effect(() => {
		const source = sourceContext(ctx.orchestrator, jiraKind);
		const controller = new AbortController();
		const running = watch(source, controller.signal).catch((error) => {
			source.report("jira", {
				state: "error",
				detail: String(error)
			});
		});
		return async () => {
			controller.abort();
			await running;
		};
	});
}
/** Builds the REST client of one round from the stored configuration; undefined while the token is unset. */
function jiraHttp(config, signal) {
	return new JiraHttp(() => jiraAuth(config, process.env), signal ?? AbortSignal.timeout(12e4));
}
/** Returns an error health once `failures` consecutive polls fail, or undefined so a single network interruption stays quiet. */
function pollFailure(failures, threshold, error) {
	return failures >= threshold ? health("error", "pollFailures", {
		count: String(failures),
		error: String(error)
	}) : void 0;
}
async function watch(ctx, signal) {
	await ctx.ready;
	if (!ctx.configured()) {
		ctx.report("jira", health("paused", "setupPending"));
		return;
	}
	let failures = 0;
	while (!signal.aborted) {
		const config = ctx.config(SOURCE);
		try {
			if (config) await pollRound(ctx, signal);
			else ctx.report("jira", health("paused", "sourceOff"));
			failures = 0;
		} catch (error) {
			failures += 1;
			const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error);
			if (!signal.aborted && failed) ctx.report("jira", failed);
		}
		await pause((config?.pollSeconds ?? 60) * 1e3, signal);
	}
}
const newRound = (started) => ({
	started,
	assigned: 0,
	comments: 0,
	failures: [],
	tally: { skipped: 0 }
});
/**
* One polling round: the assigned issues (when watched), the comments of the issues this Source follows, and the
* mirror of claim and completion onto Jira. Each part fails independently so all parts run before the round fails.
*/
async function pollRound(ctx, signal) {
	const config = ctx.config(SOURCE);
	if (!config) return;
	const round = newRound((/* @__PURE__ */ new Date()).toISOString());
	const http = jiraHttp(config, signal);
	if (config.watchAssigned) try {
		await pollAssigned(ctx, round, http, config);
	} catch (error) {
		if (!signal.aborted) round.failures.push(`assigned: ${String(error)}`);
	}
	else for (const name of ctx.state.keys(KV.jira.issues)) ctx.state.set(KV.jira.issues(name), void 0);
	try {
		await pollComments(ctx, round, http, config, signal);
	} catch (error) {
		if (!signal.aborted) round.failures.push(`comments: ${String(error)}`);
	}
	try {
		await mirrorTickets(ctx, round, http, config, signal);
	} catch (error) {
		if (!signal.aborted) round.failures.push(`mirror: ${String(error)}`);
	}
	if (round.failures.length) throw new Error(`${round.failures.length} Jira reads failed: ${round.failures.slice(0, 3).join("; ")}`);
	const scans = [...config.watchAssigned ? ["assigned issues"] : [], ...ctx.threads.subscribed("jira").length ? ["followed issues"] : []];
	ctx.report("jira", {
		state: "ready",
		detail: `${round.assigned} assigned, ${round.comments} comments${scans.length ? `; also reading ${scans.join(", ")}` : ""}; next poll ≥ ${config.pollSeconds}s${round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : ""}`,
		at: round.started
	});
}
/** Reads the issues assigned to the agent, ingesting each once and keeping the record of what has been seen. */
async function pollAssigned(ctx, round, http, config) {
	const jql = encodeURIComponent(assignedJql(config.jqlExtra));
	const issues = validIssues((await http.get(`rest/api/2/search?jql=${jql}&fields=${ASSIGNED_FIELDS}&maxResults=50`, JiraSearchSchema)).issues, round);
	for (const issue of issues) {
		if (!ctx.state.get(KV.jira.issues(issue.key))) {
			const trigger = issueTrigger(issue, config.baseUrl);
			if (trigger) {
				await ctx.receive(trigger);
				ctx.threads.describe(`jira:${issue.key}`, {
					label: `${issue.key} ${issue.fields.summary ?? ""}`,
					url: jiraPage(config.baseUrl, issue.key),
					facts: { status: {
						label: {
							zh: "状态",
							en: "Status"
						},
						value: issue.fields.status?.name ?? ""
					} }
				});
				round.assigned += 1;
			}
		}
		ctx.state.set(KV.jira.issues(issue.key), { updated: issue.fields.updated ?? "" });
	}
}
const JiraSearchSchema = z.looseObject({
	issues: z.array(z.unknown()),
	total: z.number().int().default(0)
});
const TransitionsSchema = z.looseObject({ transitions: z.array(TransitionSchema) });
/** Parses the issues of one search page, counting the malformed ones and continuing. */
function validIssues(list, round) {
	return list.flatMap((value) => {
		const parsed = JiraIssueSchema.safeParse(value);
		if (parsed.success) return [parsed.data];
		round.tally.skipped += 1;
		return [];
	});
}
/** Reads the new comments of every subscribed Jira issue not already read this round, oldest first. */
async function pollComments(ctx, round, http, config, signal) {
	await pollThreads(ctx, SOURCE, () => signal.aborted || !ctx.config("jira"), async (thread) => {
		const issue = String(thread.ref.id);
		const stored = ctx.state.get(KV.jira.issues(issue));
		const details = await http.get(`rest/api/2/issue/${encodeURIComponent(issue)}?fields=summary,status,updated`, JiraIssueSchema);
		ctx.threads.describe(thread.key, {
			label: `${issue} ${details.fields.summary ?? ""}`,
			url: jiraPage(config.baseUrl, issue),
			facts: { status: {
				label: {
					zh: "状态",
					en: "Status"
				},
				value: details.fields.status?.name ?? ""
			} }
		});
		const cursor = ctx.state.get(KV.jira.comments(issue)) ?? thread.createdAt;
		const comments = (await readComments(http, issue, cursor)).filter((comment) => comment.created && Date.parse(comment.created) >= Date.parse(cursor) && !isSelf(comment.author, config.email));
		for (const comment of comments) {
			if (signal.aborted) throw new Error("The Jira Source stopped during the poll");
			const trigger = commentTrigger(comment, details, config.email, config.baseUrl);
			if (trigger) {
				await ctx.receive(trigger);
				round.comments += 1;
			}
		}
		if (comments.length) {
			const newest = comments.map((comment) => comment.updated ?? comment.created ?? "").sort().at(-1);
			ctx.state.set(KV.jira.comments(issue), cursorAt(newest));
		}
		if (!stored) ctx.state.set(KV.jira.issues(issue), { updated: details.fields.updated ?? "" });
	});
}
/** Reads the comments of one issue after a cursor, oldest first; empty answers parse as none. */
async function readComments(http, issue, cursor) {
	return (await http.pages(`rest/api/2/issue/${encodeURIComponent(issue)}/comment`, JiraCommentSchema)).filter((comment) => !cursor || Date.parse(comment.created ?? "") >= Date.parse(cursor));
}
/** The account id a comment's author answers with, empty when the comment has no usable identity. */
function authorId(comment) {
	return [
		comment.author.accountId,
		comment.author.name,
		comment.author.key,
		comment.author.emailAddress
	].find(Boolean) ?? "";
}
/**
* Mirrors the tracker's own conventions onto Jira: a claim comment the moment a Ticket of this Source starts, and the
* status transition after it ends completed or merged. Each happens once per ticket or issue, retried by the next round.
*/
async function mirrorTickets(ctx, round, http, config, signal) {
	const claimed = ctx.state.get(KV.jira.claimed) ?? {};
	for (const ticket of ctx.tickets.open()) {
		const channel = ticket.channels.find((channel) => channel.source === SOURCE);
		if (!channel || claimed[ticket.id]) continue;
		if (signal.aborted) return;
		const text = /\p{Script=Han}/u.test(ticket.title) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ticket.title) ? `已认领：${ticket.title}。按接单范围处理，完成后会在此回复实际做法。` : `Claimed: ${ticket.title}. Worked per its scope; the replies here state what was done once it finishes.`;
		ctx.notify({
			id: key("jira-claim", ticket.id, ticket.updatedAt),
			channel,
			text,
			kind: "notice",
			ticketId: ticket.id
		});
		claimed[ticket.id] = round.started;
	}
	ctx.state.set(KV.jira.claimed, claimed);
	if (!config.doneTransition) return;
	const done = ctx.state.get(KV.jira.done) ?? {};
	for (const thread of ctx.threads.subscribed(SOURCE)) {
		const issue = String(thread.ref.id);
		if (done[issue]) continue;
		const ended = thread.subscriptions.map((id) => ctx.tickets.get(id)).find((ticket) => !!ticket?.ended && (ticket.ended.outcome === "completed" || ticket.ended.outcome === "merged"));
		if (!ended || !ended.ended) continue;
		if (signal.aborted) return;
		await transitionToDone(ctx, round, http, issue, config.doneTransition, ended.ended.outcome);
		done[issue] = round.started;
	}
	ctx.state.set(KV.jira.done, done);
}
/** Transitions an issue to the status `doneTransition` names, matching by name or id; a failed match records nothing. */
async function transitionToDone(ctx, round, http, issue, done, outcome) {
	try {
		const wanted = (await http.get(`rest/api/2/issue/${encodeURIComponent(issue)}/transitions`, TransitionsSchema)).transitions.find((item) => item.id === done || item.name.toLowerCase() === done.toLowerCase());
		if (!wanted) throw new CliError(`No Jira transition named ${done} on ${issue}`);
		await http.post(`rest/api/2/issue/${encodeURIComponent(issue)}/transitions`, { transition: { id: wanted.id } }, z.looseObject({}));
		ctx.threads.describe(`jira:${issue}`, { facts: { status: {
			label: {
				zh: "状态",
				en: "Status"
			},
			value: done
		} } });
	} catch (error) {
		round.failures.push(`transition ${issue} (${outcome}): ${String(error)}`);
	}
}
export { apply, inject, jiraKind, name, pollRound };
