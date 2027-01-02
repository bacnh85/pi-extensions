import { strict as assert } from "node:assert";
import { describe, it } from "mocha";
import { opencodeSessionHeaders, runIsolatedChain } from "../lib/isolated-model";

/** Model ref that parseModel resolves; provider name is arbitrary. */
const MODEL = "fake/timeout-model";

interface FakeOptions {
  signal?: AbortSignal;
}

type FakeResponse = AsyncIterable<{ type: string; delta?: string }> & {
  result(): Promise<{ stopReason: string; content: Array<{ type: string; text?: string }> }>;
};

/** Response that streams `count` deltas `intervalMs` apart, then completes —
 *  total duration exceeds the deadline while each idle gap stays under it.
 *  Honors abort like the real streamSimple: an abort mid-stream surfaces as
 *  an error (iterator/result reject), never as a successful completion. */
function slowAliveResponse(options: FakeOptions, intervalMs: number, count: number, text: string): FakeResponse {
  const signal = options.signal;
  let remaining = count;
  const abortError = () => new Error("SLOW-ALIVE-ABORTED: stream killed mid-stream");
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (remaining <= 0) return { done: true, value: undefined as never };
          remaining--;
          const sleep = new Promise((r) => setTimeout(r, intervalMs));
          const aborted = new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          await Promise.race([sleep, aborted]);
          if (signal?.aborted) throw abortError();
          return { done: false, value: { type: "text_delta", delta: text } };
        },
      };
    },
    async result() {
      if (signal?.aborted) throw abortError();
      return { stopReason: "stop", content: [{ type: "text", text }] };
    },
  };
}

/** Response that never yields data but honors abort like the real streamSimple:
 *  the iterator stalls until the signal fires, then result() rejects. */
function hangingResponse(signal: AbortSignal | undefined): FakeResponse {
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (!signal || signal.aborted) return { done: true, value: undefined as never };
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          return { done: true, value: undefined as never };
        },
      };
    },
    async result() {
      if (signal?.aborted) throw new Error("CANDIDATE-ABORT-MARKER: stream killed by abort");
      await new Promise(() => {}); // never resolves when not aborted
      return {} as never;
    },
  };
}

/** Response that streams text normally. */
function goodResponse(text: string): FakeResponse {
  return {
    [Symbol.asyncIterator]() {
      return (async function* () {
        yield { type: "text_delta", delta: text };
      })();
    },
    async result() {
      return { stopReason: "stop", content: [{ type: "text", text }] };
    },
  };
}

type FakeProvider = (model: unknown, context: unknown, options: FakeOptions) => unknown;

function fakeCtx(provider: FakeProvider): unknown {
  return {
    model: undefined,
    getSystemPrompt: () => "",
    modelRegistry: {
      find: () => ({ id: "timeout-model", provider: "fake" }),
      getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "k", headers: {}, env: {} }),
      getRegisteredProviderConfig: () => ({ streamSimple: provider }),
    },
  };
}

describe("runIsolatedChain candidate deadline", () => {
  it("a hung first candidate times out and the chain serves the next model", async function () {
    this.timeout(5000);
    let calls = 0;
    const provider: FakeProvider = (_model, _context, options) => {
      calls++;
      return calls === 1 ? hangingResponse(options.signal) : goodResponse("ok");
    };
    const result = await runIsolatedChain(
      fakeCtx(provider) as never,
      [MODEL, MODEL],
      { systemPrompt: "s", messages: [] },
      { timeoutMs: 100 },
    );
    assert.equal(result.text, "ok");
    assert.equal(result.model, MODEL);
  });

  it("a slow-but-alive stream survives the deadline (idle, not total)", async function () {
    this.timeout(5000);
    // 5 deltas × 40ms = 200ms total > timeoutMs=100, but no idle gap reaches it.
    let calls = 0;
    const provider: FakeProvider = (_model, _context, options) => {
      calls++;
      return slowAliveResponse(options, 40, 5, "slow-ok");
    };
    const result = await runIsolatedChain(
      fakeCtx(provider) as never,
      [MODEL],
      { systemPrompt: "s", messages: [] },
      { timeoutMs: 100 },
    );
    assert.equal(result.text, "slow-ok");
    assert.equal(calls, 1);
  });

  it("caller abort still aborts without falling through", async function () {
    this.timeout(5000);
    let calls = 0;
    const provider: FakeProvider = (_model, _context, options) => {
      calls++;
      return hangingResponse(options.signal);
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(
      runIsolatedChain(fakeCtx(provider) as never, [MODEL, MODEL], { systemPrompt: "s", messages: [] }, { signal: controller.signal }),
      /CANDIDATE-ABORT-MARKER/,
    );
    // The ORIGINAL candidate error must surface (exact-marker match above):
    // if the catch-side `signal?.aborted` rethrow were removed, the chain
    // would swallow it and the loop-top check would throw the generic
    // "Advisor call aborted" instead, failing this assertion.
    assert.equal(calls, 1);
  });

  it("an erroring first candidate falls through to a good one (existing chain behavior)", async function () {
    this.timeout(5000);
    let calls = 0;
    const provider: FakeProvider = () => {
      calls++;
      if (calls === 1) throw new Error("rate limited");
      return goodResponse("ok");
    };
    const result = await runIsolatedChain(fakeCtx(provider) as never, [MODEL, MODEL], { systemPrompt: "s", messages: [] });
    assert.equal(result.text, "ok");
    assert.deepEqual(calls, 2);
  });
});

describe("opencode session headers on the isolated path", () => {
  // The compat / registered-provider stream path drops `transformHeaders`, so
  // the session header must ride in `options.headers` or Console Go answers
  // 400 MissingSessionID (bacnh85/pi-extensions#38).
  it("builds the header only for opencode models with a session id", () => {
    const expected = { "x-opencode-session": "ses_1", "x-opencode-client": "pi" };
    assert.deepEqual(opencodeSessionHeaders({ provider: "opencode-go" }, "ses_1"), expected);
    assert.deepEqual(opencodeSessionHeaders({ provider: "x", baseUrl: "https://opencode.ai/zen/go/v1" }, "ses_1"), expected);
    assert.equal(opencodeSessionHeaders({ provider: "opencode-go" }, undefined), undefined);
    assert.equal(opencodeSessionHeaders({ provider: "zai", baseUrl: "not-a-url" }, "ses_1"), undefined);
  });

  it("merges it into the stream options, letting auth headers win", async () => {
    const seen: Array<Record<string, string>> = [];
    const provider: FakeProvider = (_model, _context, options) => {
      seen.push((options as Record<string, any>).headers);
      return goodResponse("ok");
    };
    const ctx = fakeCtx(provider) as Record<string, any>;
    ctx.sessionManager = { getSessionId: () => "ses_1" };
    ctx.modelRegistry.find = () => ({ id: "omen-alpha", provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" });
    ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true as const, apiKey: "k", headers: { authorization: "Bearer t" }, env: {} });
    await runIsolatedChain(ctx as never, ["opencode-go/omen-alpha"], { systemPrompt: "s", messages: [] });
    assert.equal(seen[0]["x-opencode-session"], "ses_1");
    assert.equal(seen[0]["x-opencode-client"], "pi");
    assert.equal(seen[0].authorization, "Bearer t");
  });

  it("adds nothing for a non-opencode model", async () => {
    const seen: Array<Record<string, string>> = [];
    const provider: FakeProvider = (_model, _context, options) => {
      seen.push((options as Record<string, any>).headers);
      return goodResponse("ok");
    };
    const ctx = fakeCtx(provider) as Record<string, any>;
    ctx.sessionManager = { getSessionId: () => "ses_1" };
    ctx.modelRegistry.find = () => ({ id: "claude", provider: "anthropic", baseUrl: "https://api.anthropic.com" });
    await runIsolatedChain(ctx as never, ["anthropic/claude"], { systemPrompt: "s", messages: [] });
    assert.equal(seen[0]["x-opencode-session"], undefined);
  });
});

describe("runIsolated thinking suffix", () => {
  it("passes a pinned :level as options.reasoning, per candidate", async () => {
    const seen: unknown[] = [];
    const provider: FakeProvider = (_model, _context, options) => {
      seen.push((options as Record<string, unknown>).reasoning);
      return goodResponse("ok");
    };
    const result = await runIsolatedChain(
      fakeCtx(provider) as never,
      ["fake/timeout-model:high"],
      { systemPrompt: "s", messages: [] },
    );
    assert.equal(result.text, "ok");
    assert.deepEqual(seen, ["high"]);
    assert.equal(result.model, "fake/timeout-model:high", "raw entry surfaces for display");
  });

  it("no suffix and :off leave reasoning unset (provider default)", async () => {
    const seen: unknown[] = [];
    let calls = 0;
    const provider: FakeProvider = (_model, _context, options) => {
      seen.push((options as Record<string, unknown>).reasoning);
      calls++;
      if (calls === 1) throw new Error("rate limited"); // advance to the :off candidate
      return goodResponse("ok");
    };
    const result = await runIsolatedChain(fakeCtx(provider) as never, [MODEL, `${MODEL}:off`], { systemPrompt: "s", messages: [] });
    assert.equal(result.text, "ok");
    assert.deepEqual(seen, [undefined, undefined]);
  });

  it("an invalid trailing segment is not a level — it stays part of the model id", async () => {
    const seen: unknown[] = [];
    const provider: FakeProvider = (_model, _context, options) => {
      seen.push((options as Record<string, unknown>).reasoning);
      return goodResponse("ok");
    };
    const ctx = fakeCtx(provider) as Record<string, any>;
    ctx.modelRegistry.find = (_p: string, id: string) => (id === "timeout-model:hgh" ? { id, provider: "fake" } : undefined);
    const result = await runIsolatedChain(ctx as never, ["fake/timeout-model:hgh"], { systemPrompt: "s", messages: [] });
    assert.equal(result.text, "ok", "`:hgh` rides along in the id (a real registry reports it unresolvable)");
    assert.deepEqual(seen, [undefined]);
  });
});

describe("runIsolatedChain usage reporting", () => {
  it("reports provider, model, and usage via onUsage when present", async () => {
    const usage = { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, totalTokens: 130, cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } };
    const seen: unknown[] = [];
    const provider: FakeProvider = () => ({
      [Symbol.asyncIterator]() { return (async function* () { yield { type: "text_delta", delta: "hi" }; })(); },
      async result() { return { stopReason: "stop", content: [{ type: "text", text: "hi" }], usage }; },
    });
    const result = await runIsolatedChain(
      fakeCtx(provider) as never,
      [MODEL],
      { systemPrompt: "s", messages: [] },
      { timeoutMs: 100, onUsage: (record) => seen.push(record) },
    );
    assert.equal(result.text, "hi");
    assert.deepEqual(seen, [{ provider: "fake", model: "timeout-model", usage }]);
  });

  it("does not call onUsage when result.usage is missing", async () => {
    const seen: unknown[] = [];
    const provider: FakeProvider = () => goodResponse("hi");
    await runIsolatedChain(
      fakeCtx(provider) as never,
      [MODEL],
      { systemPrompt: "s", messages: [] },
      { timeoutMs: 100, onUsage: (record) => seen.push(record) },
    );
    assert.deepEqual(seen, []);
  });

  it("skips zero-token/zero-cost usage records including on non-stop responses", async () => {
    const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const seen: unknown[] = [];
    const provider: FakeProvider = () => ({
      [Symbol.asyncIterator]() { return (async function* () {})(); },
      async result() { return { stopReason: "error", content: [], usage: zeroUsage }; },
    });
    await assert.rejects(
      () => runIsolatedChain(
        fakeCtx(provider) as never,
        [MODEL],
        { systemPrompt: "s", messages: [] },
        { timeoutMs: 100, onUsage: (record) => seen.push(record) },
      ),
      /Model stopped: error/,
    );
    assert.deepEqual(seen, []);
  });

  it("does not fail or fall through to the next candidate when onUsage throws", async () => {
    const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } };
    let calls = 0;
    const provider: FakeProvider = () => {
      calls++;
      return {
        [Symbol.asyncIterator]() { return (async function* () { yield { type: "text_delta", delta: "done" }; })(); },
        async result() { return { stopReason: "stop", content: [{ type: "text", text: "done" }], usage }; },
      };
    };
    const result = await runIsolatedChain(
      fakeCtx(provider) as never,
      [MODEL, MODEL],
      { systemPrompt: "s", messages: [] },
      {
        timeoutMs: 100,
        onUsage: () => { throw new Error("appendUsage boom"); },
      },
    );
    assert.equal(result.text, "done");
    assert.equal(calls, 1, "throwing onUsage must not trigger fallback retry");
  });

  it("reports usage for non-stop responses including failed fallback candidates", async () => {
    const firstUsage = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } };
    const secondUsage = { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002 } };
    const seen: unknown[] = [];
    let calls = 0;
    const provider: FakeProvider = () => {
      calls++;
      if (calls === 1) {
        return {
          [Symbol.asyncIterator]() { return (async function* () {})(); },
          async result() { return { stopReason: "length", content: [{ type: "text", text: "cut" }], usage: firstUsage }; },
        };
      }
      return {
        [Symbol.asyncIterator]() { return (async function* () { yield { type: "text_delta", delta: "ok" }; })(); },
        async result() { return { stopReason: "stop", content: [{ type: "text", text: "ok" }], usage: secondUsage }; },
      };
    };
    const result = await runIsolatedChain(
      fakeCtx(provider) as never,
      [MODEL, MODEL],
      { systemPrompt: "s", messages: [] },
      { timeoutMs: 100, onUsage: (record) => seen.push(record) },
    );
    assert.equal(result.text, "ok");
    assert.deepEqual(seen, [
      { provider: "fake", model: "timeout-model", usage: firstUsage },
      { provider: "fake", model: "timeout-model", usage: secondUsage },
    ]);
  });
});
