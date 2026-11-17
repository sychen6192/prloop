// Model runner: the one door every model call goes through. An adapter does the talking
// (models/openai.ts over HTTP, models/opencode.ts through the CLI); what wraps it here is the
// same for both — retries, the concurrency limit, redacted errors, token accounting.
// The core imports the ModelRunner interface only — swapping runtimes never touches pipeline
// code (design principle: runtime adapter).
import {
  LLM_CONCURRENCY,
  LLM_RETRIES,
  RUNNER_KIND,
} from "../config";
import { recordCall } from "../libs/artifacts";
import { Semaphore } from "../libs/limit";
import { logVerbose } from "../libs/log";
import { redactSecrets } from "../libs/redact";
import type { ChatResponse, ModelRunner, ModelErrorKind, TokenTotals } from "../libs/types";
import { OpenAICompatRunner } from "./openai";

/**
 * True for failures where the same request may well succeed on a second attempt.
 *
 * Deliberately conservative in both directions: an HTTP 4xx is the backend saying the
 * request itself is wrong (408/429 excepted — those are about timing), and a completion
 * that arrived but was unusable (truncated at the token limit, empty, non-JSON body) is
 * DETERMINISTIC — the retry burns a second full-length call to reproduce the identical
 * failure. Only network/5xx/timeout classes are worth a second attempt — a cut stream and
 * a stalled one land there too. Read off the kind the failure was given where it happened
 * (ModelErrorKind): it used to be read back out of the message with regexes, so rewording a
 * message could quietly change what was retried.
 */
export function isTransient(res: Pick<ChatResponse, "errorKind" | "status">): boolean {
  switch (res.errorKind) {
    case "truncated":
    case "reasoning-only":
    case "empty":
    case "not-json":
      return false;
    case "http": {
      // A 4xx is the request being refused, and would be again — except a timeout (408) and a
      // rate limit (429), which say to come back.
      const status = res.status ?? 0;
      return status < 400 || status >= 500 || status === 408 || status === 429;
    }
    default:
      return true;
  }
}

/**
 * How long to wait before retry `attempt` (0-based).
 *
 * Full jitter over an exponential window, rather than the fixed 500·2^i this used to be:
 * a fleet of finders that failed together retried together, at the same instant, which is
 * exactly the burst a 429 was asking them to stop. The endpoint's own Retry-After wins when
 * it is longer — it is the one number here that is not a guess. Pure, with `rand`
 * injectable so the selftest can pin the bounds.
 */
export function backoffMs(attempt: number, retryAfterMs?: number, rand: () => number = Math.random): number {
  const cap = Math.min(2000 * 2 ** attempt, 60_000);
  return Math.max(retryAfterMs ?? 0, Math.round(rand() * cap));
}

function withRetries(inner: ModelRunner, attempts: number): ModelRunner {
  return {
    async chat(req) {
      // Every attempt is recorded (calls.jsonl) and every attempt's usage is added up: a
      // failed attempt usually reports none, but a TRUNCATED one reports a full budget's
      // worth — billing only the last attempt made a retrying run look cheaper than it was.
      let promptTokens = 0;
      let completionTokens = 0;
      let attempt = 0;
      const once = async (): Promise<ChatResponse> => {
        const startedAt = Date.now();
        const res = await inner.chat(req);
        promptTokens += res.promptTokens ?? 0;
        completionTokens += res.completionTokens ?? 0;
        recordCall({
          ts: new Date().toISOString(),
          stage: req.schemaName ?? "chat",
          model: req.model,
          attempt,
          ms: Date.now() - startedAt,
          promptTokens: res.promptTokens,
          completionTokens: res.completionTokens,
          error: res.error,
        });
        return res;
      };
      let last = await once();
      for (let i = 0; i < attempts && last.error && isTransient(last); i++) {
        const wait = backoffMs(i, last.retryAfterMs);
        logVerbose(
          `retrying ${req.model} in ${Math.round(wait / 1000)}s after transient failure: ${last.error.slice(0, 160)}`,
        );
        await new Promise((r) => setTimeout(r, wait));
        attempt = i + 1;
        last = await once();
      }
      // The totals must show what the endpoint billed, which is every attempt.
      return attempt === 0 ? last : { ...last, promptTokens, completionTokens };
    },
  };
}

// ─── Token accounting ────────────────────────────────────────────────────────
// The adapter has always parsed usage out of the response; this is the one place every
// call passes through, so totals are collected here instead of threading counters
// through four gate modules. Read at the end of a run for the summary and artifacts.
//
// Per runner, not per process: a review is handed its runner, so the runner's totals are the
// run's. They used to be one module-level count, which a second review in the same process —
// every test that runs two — read as its own.
export const NO_TOKENS: TokenTotals = { calls: 0, promptTokens: 0, completionTokens: 0 };

/** What a runner has spent so far; nothing, for one that does not count. */
export const tokensOf = (runner: ModelRunner | undefined): TokenTotals => runner?.tokens?.() ?? { ...NO_TOKENS };

function counted(inner: ModelRunner): ModelRunner {
  const totals: TokenTotals = { ...NO_TOKENS };
  return {
    async chat(req) {
      const res = await inner.chat(req);
      totals.calls += 1;
      totals.promptTokens += res.promptTokens ?? 0;
      totals.completionTokens += res.completionTokens ?? 0;
      return res;
    },
    tokens: () => ({ ...totals }),
  };
}

/**
 * Caps concurrent calls across every stage at once.
 *
 * Applied here rather than at each call site so a single pool covers finders, the
 * requirement axis, the skeptic and triage — the stages overlap, and per-stage limits would
 * still let their sum swamp the endpoint.
 */
function throttled(inner: ModelRunner, limit: number): ModelRunner {
  if (limit <= 0) return inner;
  const sem = new Semaphore(limit);
  return {
    chat(req) {
      if (sem.inFlight >= limit) {
        logVerbose(`model calls at the ${limit} limit, queueing ${req.model} (${sem.waiting + 1} waiting)`);
      }
      return sem.run(() => inner.chat(req));
    },
  };
}

/**
 * Every runner's error text is user-facing — it is logged, saved under runs/ and quoted in
 * the PR summary — and a gateway's in-band error (a JSON `error.message`, an SSE error
 * event, a non-JSON body) can echo the credential it rejected. Scrubbed once here, for
 * every runner kind, so no adapter has to remember.
 */
export function redactingErrors(inner: ModelRunner): ModelRunner {
  return {
    async chat(req) {
      const res = await inner.chat(req);
      return res.error ? { ...res, error: redactSecrets(res.error) } : res;
    },
  };
}

/**
 * Runner factory. The opencode path is imported lazily so a missing opencode install never
 * affects the default HTTP path (and vice versa).
 */
export async function createRunner(): Promise<ModelRunner> {
  const inner =
    RUNNER_KIND === "opencode"
      ? new (await import("./opencode")).OpencodeRunner()
      : new OpenAICompatRunner();
  // Throttle innermost: each retry attempt re-queues for a slot instead of one call holding
  // a slot for its whole retry sequence. Counting sits outermost: one record per logical
  // call, carrying the usage of every attempt it took (withRetries sums them, because the
  // endpoint billed for all of them).
  return counted(withRetries(throttled(redactingErrors(inner), LLM_CONCURRENCY), LLM_RETRIES));
}
