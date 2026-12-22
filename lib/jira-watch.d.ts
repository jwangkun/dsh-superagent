import { n as SourceContext, t as SourceKind } from "./kind-XHautX-f.js";
import { Context } from "@deepseek-ai/cordis";
import { z } from "zod";
/**
 * The Jira Source reads REST v2 with the operator's token from an environment variable, so the token never enters the
 * stored configuration or a command line. Its proactive intake is the issues assigned to the agent's account
 * (`watchAssigned`), which become inferred candidates the Policy's admission table and the assessment decide on, the way
 * a tracker hands out work: nobody has to @ the agent. Comments on issues this Source follows arrive the same way.
 */
declare const JiraConfigSchema: z.ZodObject<{
  baseUrl: z.ZodDefault<z.ZodString>;
  email: z.ZodDefault<z.ZodString>;
  tokenEnv: z.ZodDefault<z.ZodString>;
  watchAssigned: z.ZodDefault<z.ZodBoolean>;
  jqlExtra: z.ZodDefault<z.ZodString>;
  doneTransition: z.ZodDefault<z.ZodString>;
  pollSeconds: z.ZodDefault<z.ZodNumber>;
  failuresBeforeError: z.ZodDefault<z.ZodNumber>;
}, z.core.$strict>;
type JiraConfig = z.infer<typeof JiraConfigSchema>;
declare const jiraKind: SourceKind<JiraConfig>;
declare const name = "dsh-superagent-jira";
declare const inject: string[];
declare function apply(ctx: Context): void;
/**
 * One polling round: the assigned issues (when watched), the comments of the issues this Source follows, and the
 * mirror of claim and completion onto Jira. Each part fails independently so all parts run before the round fails.
 */
declare function pollRound(ctx: SourceContext, signal: AbortSignal): Promise<void>;
export { JiraConfig, apply, inject, jiraKind, name, pollRound };