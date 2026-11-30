import { createHash } from "node:crypto";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { AgentTimelineItem } from "./adapter";
import { ContinuationContextPolicySchema, ContinuationRoleSchema, type Binding, type ContinuationIntent } from "./state";

type PaseoApi = PluginHookContext["paseo"];

/** Label on a continuation agent naming the agent it carries on from. */
export const CONTINUED_FROM_LABEL = "zerosub.continued-from";
export const SOURCE_PROFILE_LABEL = "zerosub.source-profile";

// The daemon supplies these optional snapshot fields; the published SDK predates them.
// Parse only the policy, descriptive role and provenance, never copy the source agent's environment.
const ContinuationContextSchema = z.object({
  role: ContinuationRoleSchema.optional(),
  contextPolicy: ContinuationContextPolicySchema.optional(),
  profileId: z.string().min(1).optional(),
  labels: z.object({ [SOURCE_PROFILE_LABEL]: z.string().min(1).optional() }).optional(),
});

export function continuationContext(source: unknown) {
  const snapshot = ContinuationContextSchema.parse(source);
  const labels: Record<string, string> = {};
  const sourceProfile = snapshot.profileId ?? snapshot.labels?.[SOURCE_PROFILE_LABEL];
  if (sourceProfile) labels[SOURCE_PROFILE_LABEL] = sourceProfile;
  return {
    config: {
      ...(snapshot.contextPolicy ? { contextPolicy: snapshot.contextPolicy } : {}),
      ...(snapshot.role ? { role: snapshot.role } : {}),
    },
    // A profile is mutable and may choose another provider. Keep its provenance without
    // resolving it again; the original agent's concrete policy remains authoritative.
    labels,
  };
}

const MAX_TRANSCRIPT = 40_000;
const MAX_FIRST_MESSAGE = 6_000;

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

function describeTool(item: Extract<AgentTimelineItem, { type: "tool_call" }>): string {
  const detail = item.detail;
  const failed = item.status === "failed" ? " (failed)" : "";
  switch (detail.type) {
    case "shell": {
      const exit = detail.exitCode === undefined || detail.exitCode === null ? "" : ` → exit ${detail.exitCode}`;
      return `[ran \`${clip(detail.command, 200)}\`${exit}]`;
    }
    case "read":
      return `[read ${detail.filePath}]`;
    case "edit":
      return `[edited ${detail.filePath}${failed}]`;
    case "write":
      return `[wrote ${detail.filePath}${failed}]`;
    case "search":
      return `[searched: ${clip(detail.query, 120)}]`;
    case "plan":
      return `[plan]\n${clip(detail.text, 2_000)}`;
    default:
      return `[${item.name}${failed}]`;
  }
}

/**
 * A readable account of what happened in a conversation, for a fresh agent to pick up from.
 * Keeps the opening request and the most recent history; drops reasoning and tool output.
 */
export function buildTranscript(timeline: readonly AgentTimelineItem[], max = MAX_TRANSCRIPT): string {
  const lines: string[] = [];
  let firstUser: string | null = null;
  let todos: string | null = null;
  for (const item of timeline) {
    switch (item.type) {
      case "user_message":
        if (firstUser === null) firstUser = clip(item.text, MAX_FIRST_MESSAGE);
        lines.push(`User: ${item.text.trim()}`);
        break;
      case "assistant_message":
        if (item.text.trim()) lines.push(`Assistant: ${item.text.trim()}`);
        break;
      case "tool_call":
        lines.push(describeTool(item));
        break;
      case "todo":
        todos = item.items.map((task) => `- [${task.completed ? "x" : " "}] ${task.text}`).join("\n");
        break;
      default:
        break;
    }
  }
  let body = lines.join("\n\n");
  if (body.length > max) {
    const tail = body.slice(body.length - max);
    const start = tail.indexOf("\n\n");
    body = `${firstUser ? `User (original request): ${firstUser}\n\n` : ""}[… earlier conversation omitted …]\n\n${
      start >= 0 ? tail.slice(start + 2) : tail
    }`;
  }
  return todos ? `${body}\n\nTask list at the time it stopped:\n${todos}` : body;
}

export function continuationPrompt(transcript: string, why: string, previous = "Codex"): string {
  return [
    `This task is continuing from an earlier ${previous} session that stopped because ${why}.`,
    "The working directory already contains every change that session made. Here is its conversation, oldest first:",
    "",
    "<previous-session>",
    transcript,
    "</previous-session>",
    "",
    "Pick up exactly where it left off. Check the current state of the files before changing anything, and don't redo finished work.",
  ].join("\n");
}

async function defaultModel(paseo: PaseoApi, provider: string): Promise<string | null> {
  try {
    const { models } = await paseo.providers.listModels(provider);
    return (models?.find((entry) => entry.isDefault) ?? models?.[0])?.id ?? null;
  } catch {
    return null;
  }
}

export interface Continuation {
  agentId: string;
  title: string;
}

/** Another provider to continue on, instead of the source agent's own. */
export interface ContinuationTarget {
  /** Paseo provider ID, e.g. `codex`. */
  provider: string;
  /** Its name for people, used in the new agent's title, e.g. `ChatGPT`. */
  label: string;
  /** A mode no more permissive than the source agent's. */
  modeId: string;
}

interface TimelineEntry {
  item: AgentTimelineItem;
  turnId?: string;
}

/** The first user message of a known turn is its input. Later messages can be steers. */
export function continuationInput(entries: readonly TimelineEntry[], turnId?: string | null) {
  const messages = entries.filter(({ item }) => item.type === "user_message" && item.text.trim());
  const latest = messages.at(-1);
  const matching = turnId ? messages.find((entry) => entry.turnId === turnId) : undefined;
  const canUseLatest = turnId === undefined || (turnId === null && !latest?.turnId) || !messages.some((row) => row.turnId);
  const entry = matching ?? (canUseLatest ? latest : undefined);
  if (entry?.item.type !== "user_message") return undefined;

  const { text, clientMessageId, messageId } = entry.item;
  const turn = turnId ?? entry.turnId;
  const message = clientMessageId ?? messageId;
  const id = turn ? `turn:${turn}` : message ? `message:${message}` : `text:${createHash("sha256").update(text).digest("hex")}`;
  return { id, text };
}

/** Freeze the request so retries reuse the original account, workspace, and prompt. */
export async function prepareContinuation(options: {
  paseo: PaseoApi;
  sourceAgentId: string;
  timeline?: readonly AgentTimelineItem[];
  turnId?: string | null;
  why: string;
  binding: Binding;
  target?: ContinuationTarget;
  /** What to call the session that stopped, e.g. `Claude Code`. */
  previous?: string;
}): Promise<{ intent: ContinuationIntent; initialInputId?: string }> {
  const { paseo, sourceAgentId } = options;
  const refreshed = await paseo.agents.ref(sourceAgentId).refresh();
  const source = refreshed?.agent;
  if (!source) throw new Error("The original agent is no longer available.");
  const context = continuationContext(source);

  const entries = options.timeline?.map((item) => ({ item }))
    ?? (await paseo.agents.ref(sourceAgentId).timeline.refetch({ direction: "tail", limit: 500 })).entries;
  const input = continuationInput(entries, options.turnId);

  // The SDK needs "provider/model"; an agent created with the provider default may not record one.
  // Another provider's agent starts on that provider's default model.
  const { target } = options;
  const provider = target?.provider ?? source.provider;
  const model = target
    ? await defaultModel(paseo, provider)
    : (source.model ?? source.runtimeInfo?.model ?? (await defaultModel(paseo, provider)));
  if (!model) throw new Error(`Couldn't tell which ${provider} model to use for the new agent.`);

  const title = target
    ? `${source.title?.trim() || "Task"} (${target.label}) (continued)`
    : `${source.title?.trim() || "Codex task"} (continued)`;
  // Modes and thinking options are provider-specific: only carry them over within one provider.
  const providerConfig = target
    ? { provider: `${provider}/${model}`, modeId: target.modeId }
    : {
        provider: `${provider}/${model}`,
        ...(source.currentModeId ? { modeId: source.currentModeId } : {}),
        ...(source.thinkingOptionId ? { thinkingOptionId: source.thinkingOptionId } : {}),
      };
  return {
    intent: {
      workspaceId: source.workspaceId ?? null,
      cwd: source.cwd,
      config: { ...providerConfig, ...context.config },
      title,
      prompt: continuationPrompt(buildTranscript(entries.map(({ item }) => item)), options.why, options.previous),
      labels: { [CONTINUED_FROM_LABEL]: sourceAgentId, ...context.labels },
      binding: options.binding,
    },
    initialInputId: input?.id,
  };
}

/** Start the pre-bound child with the durable reservation's exact create request. */
export async function continueInNewAgent(paseo: PaseoApi, agentId: string, intent: ContinuationIntent): Promise<Continuation> {
  const { title, config, prompt, labels, workspaceId, cwd } = intent;
  const request = { agentId, idempotencyKey: `zerosub-continuation:${agentId}`, config, title, prompt, labels };
  if (workspaceId) await paseo.workspaces.ref(workspaceId).agents.create(request);
  else await paseo.agents.create({ ...request, cwd });
  return { agentId, title };
}
