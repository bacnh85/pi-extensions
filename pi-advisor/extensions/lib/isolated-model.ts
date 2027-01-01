import type { Usage } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseModel, splitThinkingSuffix } from "./config";

export interface IsolatedUsageRecord {
  provider: string;
  model: string;
  usage: Usage;
}

export type OnIsolatedUsage = (record: IsolatedUsageRecord) => void;

export interface IsolatedContext {
  systemPrompt: string;
  messages: any[];
}

/** OpenCode routes and caches per session; Console Go rejects requests without
 *  the header. pi's main loop attaches it in ModelRuntime.prepareRequest via
 *  `transformHeaders`, but that option is only honoured there — the compat /
 *  registered-provider stream path this file uses drops it, so isolated calls
 *  must merge the header into `options.headers` themselves. */
export function opencodeSessionHeaders(
  model: { provider?: string; baseUrl?: string },
  sessionId: string | undefined,
): Record<string, string> | undefined {
  if (!sessionId) return undefined;
  let host = "";
  try { host = new URL(model.baseUrl ?? "").hostname; } catch { /* non-URL baseUrl: provider check decides */ }
  const isOpenCode = model.provider === "opencode" || model.provider === "opencode-go" || host === "opencode.ai";
  return isOpenCode ? { "x-opencode-session": sessionId, "x-opencode-client": "pi" } : undefined;
}

export function text(message: { content: Array<{ type: string; text?: string }> }): string {
  return message.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
}

export async function runIsolated(
  ctx: ExtensionContext,
  modelId: string | undefined,
  context: IsolatedContext,
  onDelta?: (delta: string) => void,
  signal?: AbortSignal,
  reasoning?: string,
  /** Progress hook — every stream event (incl. non-text deltas) resets the caller's idle deadline. */
  onEvent?: () => void,
  onUsage?: OnIsolatedUsage,
): Promise<string> {
  // A trailing `:level` on the chain entry pins thinking for this candidate;
  // `:off` and no suffix fall back to the chain-wide reasoning (or the
  // provider default when that is unset too).
  const { name, thinking } = modelId ? splitThinkingSuffix(modelId) : { name: modelId, thinking: undefined };
  const effectiveReasoning = thinking && thinking !== "off" ? thinking : reasoning;
  const parsed = name ? parseModel(name) : undefined;
  if (modelId && !parsed) throw new Error(`Invalid model: ${modelId}`);
  const model = parsed ? ctx.modelRegistry.find(parsed.provider, parsed.id) : ctx.model;
  if (!model) throw new Error(`Model unavailable: ${modelId ?? "active"}`);
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new Error(auth.error);
  const provider = ctx.modelRegistry.getRegisteredProviderConfig(model.provider);
  // Session headers first so explicitly configured auth headers still win (matches
  // pi's mergeProviderAttributionHeaders precedence).
  const headers = { ...opencodeSessionHeaders(model, ctx.sessionManager?.getSessionId?.()), ...auth.headers };
  const options: Record<string, unknown> = { apiKey: auth.apiKey, headers, env: auth.env, signal, reasoning: effectiveReasoning };
  // ponytail: providers accept SimpleStreamOptions which expects ThinkingLevel for reasoning
  const streamOptions = options as any;
  // ponytail: pi-ai 0.86 brands this arg TranscriptContext, but streamSimple still
  // normalizes a raw Context internally (0.85 hosts too) — cast keeps both alive.
  const transcript = context as any;
  const response = provider?.streamSimple
    ? provider.streamSimple(model, transcript, streamOptions)
    : streamSimple(model, transcript, streamOptions);
  for await (const event of response) {
    onEvent?.();
    if (event.type === "text_delta") onDelta?.(event.delta);
  }
  const result = await response.result();
  if (result.stopReason !== "stop") throw new Error(result.errorMessage ?? `Model stopped: ${result.stopReason}`);
  if (result.usage && onUsage) {
    onUsage({ provider: model.provider, model: model.id, usage: result.usage });
  }
  return text(result);
}

/** Idle deadline per candidate: a candidate is aborted only after timeoutMs
 *  with NO stream events — healthy slow streams (reasoning models, large
 *  transcripts) keep resetting it, so progress is never killed. Caller abort
 *  propagates immediately. streamSimple honors the signal (same mechanism as
 *  tool-call abort). */
const CANDIDATE_TIMEOUT_MS = 90_000;

function idleSignal(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; touch(): void; dispose(): void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), timeoutMs);
  };
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  arm();
  return {
    signal: controller.signal,
    touch: arm,
    dispose() {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Try each model in priority order: unresolvable candidates are skipped;
 * any call error (rate limit, quota, unavailable, network, timeout) advances
 * to the next candidate — for a best-effort reviewer any dead candidate should
 * yield to the next. All exhausted → the last error is rethrown.
 * No parent-model fallback: the advisor must never use the primary model.
 */
/** Delta sink; `attempt` increments each time a new candidate starts, so
 *  callers can reset progressive state when a dead candidate is replaced. */
export type ChainOnDelta = (delta: string, attempt: number) => void;

export async function runIsolatedChain(
  ctx: ExtensionContext,
  models: readonly string[],
  context: IsolatedContext,
  onDelta?: ChainOnDelta,
  signal?: AbortSignal,
  reasoning?: string,
  // ponytail: test seam — production callers use the 90s default
  timeoutMs: number = CANDIDATE_TIMEOUT_MS,
  onUsage?: OnIsolatedUsage,
): Promise<{ text: string; model: string }> {
  let lastError: unknown;
  for (const [attempt, modelId] of models.entries()) {
    if (signal?.aborted) throw new Error("Advisor call aborted");
    const idle = idleSignal(signal, timeoutMs);
    try {
      return { text: await runIsolated(ctx, modelId, context, (delta) => onDelta?.(delta, attempt), idle.signal, reasoning, idle.touch, onUsage), model: modelId };
    } catch (error) {
      // An abort is a caller decision, not a dead model — do not fall through.
      if (signal?.aborted) throw error;
      lastError = error;
    } finally {
      idle.dispose();
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`All advisor models failed: ${models.join(", ") || "none configured"}`);
}
