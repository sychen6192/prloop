// Where a re-run resumes: which iteration was last reviewed, and whether this run may move
// that point forward.
//
// State lives in the PR itself (a marker inside our own summary comment), not on disk: the
// tool is meant to be runnable from a pipeline agent, a laptop, or a cron box without them
// sharing a filesystem.
import { readMarkers } from "./markers";
import { isSelfIdentity, type ReviewHost, type Thread } from "../libs/host";
import { log, logVerbose } from "../libs/log";
import { errorMessage } from "../libs/errors";

/**
 * The iteration recorded by our last run, read back from the sticky summary.
 *
 * Three conditions, and each one closes a way this has been wrong. The comment must be
 * WRITTEN BY US: the marker is a string anyone who can comment on the PR can type, and a
 * forged `<!-- prloop --><!-- prloop:summary --><!-- prloop:iteration=9999 -->` made
 * `--since auto` resume from 9999 and review an empty diff — a review bypass nobody would
 * see, since the run looks entirely normal. It must be the SUMMARY: the iteration marker is
 * only ever written there, and an inline finding whose model-written text happens to quote
 * one would otherwise be read as the resume point. And it must carry an iteration at all.
 *
 * Not recognising a comment here costs a full review, which is the safe direction — the
 * opposite mistake silently reviews nothing.
 */
export function lastReviewedIteration(threads: Thread[], selfId?: string): number | undefined {
  for (const t of threads) {
    for (const c of t.comments ?? []) {
      if (c.isDeleted) continue;
      const m = readMarkers(c.content);
      if (!m.ours || !m.summary || m.iteration === undefined) continue;
      if (!isSelfIdentity(c.author?.id, selfId)) {
        log(
          `[WARN] ignoring a resume point in a comment prloop did not write (author ${c.author?.displayName ?? c.author?.id ?? "unknown"}); ` +
            "reviewing from the start. If that identity was prloop, list it in PRR_BOT_IDENTITY_IDS",
        );
        continue;
      }
      return m.iteration;
    }
  }
  return undefined;
}

/**
 * The resume point `--since auto` starts from, read off the PR.
 *
 * Throws when the PR cannot be read, and that is the fix rather than an oversight. It used
 * to swallow the failure at logVerbose level — which `PRR_QUIET=1`, the setting an unattended
 * cron wants, silences completely — and return undefined, which loop.ts reads as "no prior
 * review found, doing a full review". So a transient 5xx on one tick silently turned an
 * incremental review into a full one at full model cost, with nothing in the log saying why.
 *
 * `undefined` has to keep meaning one thing: the PR was read and carries no resume point.
 * A cron that cannot read the PR cannot post to it either — publish() needs the same call —
 * so failing here costs a tick and saves the entire model budget of a run that was going to
 * fail at the end anyway.
 */
export async function resolveLastReviewedIteration(host: ReviewHost): Promise<number | undefined> {
  try {
    const [threads, selfId] = await Promise.all([host.threads(), host.selfId()]);
    return lastReviewedIteration(threads, selfId);
  } catch (e) {
    const msg = errorMessage(e);
    logVerbose(`Could not read last reviewed iteration: ${msg}`);
    throw new Error(
      `--since auto could not read the pull request's comments, so the resume point is unknown: ${msg}`,
      { cause: e },
    );
  }
}

/** What a run decided to leave in the summary as the `--since auto` resume point. */
export interface WatermarkDecision {
  /** The iteration to record, or absent to write no marker at all. */
  record?: number;
  /** True when this run refused to move the resume point forward. */
  held: boolean;
  /** Why, worded for the summary and the log. Absent unless held. */
  reason?: string;
}

/**
 * Whether this run has earned the right to move the `--since auto` resume point.
 *
 * The failure this exists for: every run used to write its own iteration into the summary
 * unconditionally, and `updateComment` replaces the whole body, so the previous marker was
 * gone. A finder outage on one cron tick therefore advanced the watermark past a push
 * nothing had read — and the next run started after it. The CLI exited 3 and said so, but
 * exit codes do not survive `|| true` in the loop the README documents, and nothing on the
 * PR remembered. That push was never reviewed by anyone, ever, and nothing looked wrong.
 *
 * What holds it is deliberately narrower than "something went wrong": only a stage that
 * PRODUCES the review, failing wholesale. Named sources, not a scan of the incomplete list,
 * so a stage added to that list later cannot join this set by accident.
 *
 * What does NOT hold it, and why:
 *
 *  - **A static or triage crash.** orchestrator.ts already says a missing linter is not a
 *    missing review, and such a crash is deterministic over the same code — it recurs
 *    identically next run, which is the same argument that keeps coverage gaps out.
 *  - **A partly degraded fleet, or one finding whose verifier died.** One 429 on one verdict
 *    out of forty would hold the whole push. On the documented cron that quietly turns
 *    `--since auto` into a full review on a large share of runs, at full finder cost. Exit 3
 *    already names both, and that is the signal an operator acts on.
 *  - **A comment ADO refused with a 4xx.** ado/client.ts does not retry below 500, so the
 *    rejection reproduces byte-for-byte on the next run — and the finding left no thread, so
 *    nothing dedupes it either. Holding on that pins the watermark on one iteration forever,
 *    which is the wedge this function is otherwise built to avoid. Only a transport-class
 *    failure (no status, 5xx, 429) can plausibly succeed next time.
 *  - **Coverage gaps.** Same reason: re-running does not make the diff smaller.
 *
 * And the bound. Holding widens the next run's compare range, which grows the diff, which
 * eventually trips PRR_MAX_DIFF_CHARS — at which point files drop out of every finder's
 * context and become coverage gaps, which do not hold, so the run that finally advances
 * would be the one that reviewed the least. So a run that has ALREADY lost files to size
 * does not hold: widening the range further cannot buy back what the budget is refusing.
 * A finder stage that crashed reports no omissions at all (its outputs are empty), so the
 * case this function exists for is not affected by the bound.
 */
export function watermarkFor(input: {
  /** Reasons the push itself went unreviewed, named by the orchestrator before publishing. */
  unreviewed: readonly string[];
  /** Comments ADO refused in a way that could succeed next time. */
  transientPostFailures: number;
  /** Files no finder saw because the diff outgrew its budget. */
  omittedForSize: number;
  /** The iteration this run reviewed. */
  current: number;
  /** The resume point already on the PR, or absent if this is the first run. */
  prior?: number;
}): WatermarkDecision {
  const reasons = [...input.unreviewed];
  if (input.transientPostFailures > 0) {
    reasons.push(
      `${input.transientPostFailures} comment${input.transientPostFailures === 1 ? "" : "s"} ADO could not accept`,
    );
  }
  if (reasons.length === 0) return { record: input.current, held: false };
  if (input.omittedForSize > 0) {
    // Named rather than silent: this is the one case where an unreviewed push is allowed
    // past, and the reason is that holding it would make the next review worse.
    return {
      record: input.current,
      held: false,
      reason: `not held despite ${reasons[0]}: the diff is already over budget, so widening the range would review less, not more`,
    };
  }
  return {
    ...(input.prior === undefined ? {} : { record: input.prior }),
    held: true,
    reason: reasons.join("; "),
  };
}
