// Comment lifecycle across pushes: resolving threads whose code has since changed. The named
// failure mode in every review-bot comparison is "repeats comments the author already
// addressed", and its mirror image is leaving stale threads open until a human closes them by
// hand. Where a re-run resumes is publish/resume.ts; what humans did with prloop's comments is
// read back by publish/harvest.ts.
import { readMarkers, spanMark, type SpanMark } from "./markers";
import type { FileIndex } from "../libs/fileindex";
import { type ReviewHost, type Thread } from "../libs/host";
import { log, logVerbose } from "../libs/log";
import type { ToolEvidence } from "../libs/types";
import { likesOf } from "./harvest";
import { errorMessage } from "../libs/errors";

export interface StaleThread {
  threadId: number;
  file: string;
  line: number;
  reason: string;
  /** From the comment's marker, so closing it can be recorded as an outcome. */
  fingerprint?: string;
  category?: string;
  /** Likes on prloop's comment when it was closed. */
  likes?: number;
}

/**
 * Where the code a comment was about sits in `lines` now: the start line of the matching
 * window nearest `near`, or undefined when that code is nowhere in the file. Exported for
 * publish.ts, which relocates threads the same way for position dedupe.
 */
export function locateSpan(lines: readonly string[], span: SpanMark, near: number): number | undefined {
  let best: number | undefined;
  for (const start of windowsOf(lines, span.lines).get(span.hash) ?? []) {
    if (best === undefined || Math.abs(start - near) < Math.abs(best - near)) best = start;
  }
  return best;
}

// Every window of a file hashed once per window length and kept for as long as the file's
// lines are: a PR with fifty open threads in one large file would otherwise hash the whole
// file fifty times over.
const windowCache = new WeakMap<readonly string[], Map<number, Map<string, number[]>>>();

function windowsOf(lines: readonly string[], size: number): Map<string, number[]> {
  let bySize = windowCache.get(lines);
  if (!bySize) windowCache.set(lines, (bySize = new Map()));
  let windows = bySize.get(size);
  if (!windows) {
    windows = new Map();
    for (let start = 1; start + size - 1 <= lines.length; start++) {
      const hash = spanMark(lines.slice(start - 1, start - 1 + size)).hash;
      const at = windows.get(hash);
      if (at) at.push(start);
      else windows.set(hash, [start]);
    }
    bySize.set(size, windows);
  }
  return windows;
}

/**
 * Threads of ours whose anchored code no longer exists in the current iteration.
 *
 * The test is deliberately narrow: the thread must be one of ours, still active, anchored
 * to a file we have in hand, and what it originally flagged must be gone from that file.
 * Anything less certain is left alone — wrongly resolving a live issue is worse than leaving
 * a stale thread for a human to close.
 *
 * "Gone" is decided by content wherever the comment recorded its code (the span marker): the
 * flagged lines appear nowhere in the file now. It used to be decided by position alone — the
 * line the thread was posted on now past the end of the file — which closed a live thread as
 * fixed when lines were deleted above it, and left a fixed one open whenever the file had not
 * shrunk. A comment from before the marker still gets the position test; nothing better is
 * known about it.
 */
export function findStaleThreads(threads: Thread[], index: FileIndex, tools?: ToolEvidence): StaleThread[] {
  const stale: StaleThread[] = [];
  const reported = new Set(tools?.reported ?? []);
  for (const t of threads) {
    if (t.status !== "active") continue;
    // Markers alone, with no authorship check, and that is a decision rather than an
    // oversight: the two readers that do check identity are the ones where forging is
    // unrecoverable (a review silently skipped, a finding suppressed across every future
    // PR). All a forged thread wins here is prloop closing the forger's own comment. The
    // cost of checking would be real, though — a pipeline run would stop closing the threads
    // a laptop run opened, which is the behaviour this whole function exists to provide.
    const first = t.comments?.find((c) => !c.isDeleted);
    if (!first || !readMarkers(first.content).ours) continue;
    // The summary thread has no file context and is never resolved this way.
    const ctx = t.threadContext;
    if (!ctx?.filePath || !ctx.rightFileStart?.line) continue;

    // Thread paths are FULL paths from a prior iteration, in ADO's own shape; the index
    // resolves them (exact, or the rename trail via originalPath — a thread created on the
    // old name must still find the renamed file).
    const fd = index.resolvePrior(ctx.filePath);
    // File untouched in this iteration → the flagged code is unchanged → leave it open.
    if (!fd) continue;

    const line = ctx.rightFileStart.line;
    const m = readMarkers(first.content);
    // A tool's comment closes on the tool's word, reviewdog's rule: the same tool ran on the
    // file this time and no longer reports it. "The code moved" is right for a model's
    // finding, which nothing re-runs; a tool does re-run, and when it did not — skipped, a
    // broken toolchain, a file it was not given — its silence is not evidence of anything.
    if (m.tool) {
      const analysed = tools?.analysed[m.tool];
      if (analysed?.includes(fd.path) && m.fingerprint && !reported.has(m.fingerprint)) {
        stale.push({
          threadId: t.id,
          file: ctx.filePath,
          line,
          reason: `${m.tool} ran on this file and no longer reports it`,
          fingerprint: m.fingerprint,
          ...(m.category ? { category: m.category } : {}),
          ...(likesOf(first) === undefined ? {} : { likes: likesOf(first) }),
        });
      }
      continue;
    }
    const reason = m.span
      ? locateSpan(fd.rightLines, m.span, line) === undefined
        ? "the code it flagged is no longer in the file"
        : undefined
      : line > fd.rightLines.length
        ? "line is past the end of the file"
        : undefined;
    if (reason !== undefined) {
      stale.push({
        threadId: t.id,
        file: ctx.filePath,
        line,
        reason,
        // Carried so the close can be recorded as an outcome. Absent on threads a version
        // before the marker protocol wrote; those still close, they are just not counted.
        ...(m.fingerprint ? { fingerprint: m.fingerprint } : {}),
        ...(m.category ? { category: m.category } : {}),
        ...(likesOf(first) === undefined ? {} : { likes: likesOf(first) }),
      });
    }
  }
  return stale;
}

/**
 * Closes them, and returns the ones the host accepted.
 *
 * The ones it accepted, not the ones we asked about: a close that failed left the thread
 * open, and recording it as an outcome would book a comment as acted on because we tried to
 * say so. The caller writes these into the outcome store, where they are kept apart from
 * human fixes — prloop's auto-close sets the same `fixed` status a person does and leaves no
 * comment behind, so the next run cannot tell them apart from the thread alone.
 */
export async function resolveStaleThreads(host: ReviewHost, stale: StaleThread[]): Promise<StaleThread[]> {
  const closed: StaleThread[] = [];
  for (const s of stale) {
    try {
      await host.setThreadStatus(s.threadId, "fixed");
      closed.push(s);
      logVerbose(`  Closed thread ${s.threadId} (${s.file}:${s.line}): ${s.reason}`);
    } catch (e) {
      logVerbose(`  Could not close thread ${s.threadId}: ${errorMessage(e)}`);
    }
  }
  if (closed.length > 0) log(`Auto-closed ${closed.length} comments whose code has changed`);
  return closed;
}
