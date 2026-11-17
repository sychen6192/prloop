// What people did with prloop's comments, read back from the threads: the dismissals that
// stop a finding being raised again, the outcomes that say whether a comment led to a change,
// and the tally the summary shows. Read from the PR itself, like the resume point — the
// threads are the record.
import { readMarkers } from "./markers";
import { neutralizeLine } from "../prompts/untrusted";
import { isSelfIdentity, type Thread, type ThreadComment } from "../libs/host";

/** Likes on a comment, when the server reports them; undefined when it does not. */
export const likesOf = (c: ThreadComment | undefined): number | undefined =>
  Array.isArray(c?.usersLiked) ? c.usersLiked.length : undefined;

/** Where prloop's own inline comments on this PR stand right now. */
export interface ThreadTally {
  /** Still awaiting an answer, after this run's own closes are taken out. */
  open: number;
  /** A reviewer marked them fixed. */
  fixed: number;
  /** A reviewer said no: wontFix or byDesign. */
  dismissed: number;
  /** Closed by THIS run, because the code under them is gone. */
  closedThisRun: number;
}

/**
 * The lifecycle of prloop's comments, counted for the summary.
 *
 * `resolved` was computed on every run and went nowhere: a reader of the sticky summary
 * could see what this run found and nothing about what had become of everything it said
 * before. A PR carrying twelve open prloop comments and one carrying twelve the author has
 * worked through read identically.
 *
 * Markers alone, no authorship check, for the same reason findStaleThreads uses none: these
 * are counts in a summary, so a forged thread buys an inflated number, while requiring
 * identity would make a pipeline run report zero for every comment a laptop run posted —
 * and prloop's credential legitimately differs between the two.
 *
 * `threads` must be the snapshot taken BEFORE this run closed anything, so a thread it is
 * about to auto-close is still `active` here and is not also counted as a reviewer's fix.
 * That is why the closes are subtracted rather than read off the list.
 */
export function tallyThreads(threads: Thread[], closedThisRun: number): ThreadTally {
  let open = 0;
  let fixed = 0;
  let dismissed = 0;
  for (const t of threads) {
    const first = t.comments?.find((c) => !c.isDeleted);
    if (!first) continue;
    const m = readMarkers(first.content);
    // A fingerprint is what makes it a finding: the sticky summary is ours and marked, and
    // counting it as an open comment would put a permanent +1 on every PR.
    if (!m.ours || !m.fingerprint) continue;
    if (t.status === "fixed") fixed++;
    else if (t.status === "wontFix" || t.status === "byDesign") dismissed++;
    else if (t.status === "active" || t.status === "pending") open++;
    // "Closed" is deliberately in none of them. In the ADO UI it is the catch-all that
    // routinely means "I have read this", which is neither a fix nor a dismissal, and
    // collectDismissals already refuses to read it as one.
  }
  return { open: Math.max(0, open - closedThisRun), fixed, dismissed, closedThisRun };
}

export interface OutcomeRecord {
  fingerprint: string;
  file: string;
  category?: string;
  outcome: "fixed" | "auto-closed" | "ignored" | "closed";
  likes?: number;
}

/**
 * Findings a human marked as fixed — the positive half of collectDismissals, and the only
 * evidence prloop has ever been able to collect that a comment was worth posting.
 *
 * `fixed` only. "Closed" is the ADO UI's catch-all and routinely means "I have read this",
 * and byDesign/wontFix are the dismissal store's business. Same authorship requirement as
 * the dismissals: a record here is a claim about prloop's own comment, and reading it off a
 * comment anyone could type would make the tool's success rate something a PR author could
 * write for it.
 *
 * Read from the thread snapshot publish() takes BEFORE it closes anything, so a thread this
 * run is about to auto-close is still `active` here and cannot be counted as a human's.
 */
export function collectOutcomes(threads: Thread[], selfId?: string): OutcomeRecord[] {
  const out: OutcomeRecord[] = [];
  for (const t of threads) {
    if (t.status !== "fixed") continue;
    const c = t.comments?.find(
      (x) => !x.isDeleted && readMarkers(x.content).ours && isSelfIdentity(x.author?.id, selfId),
    );
    if (!c) continue;
    const m = readMarkers(c.content);
    if (!m.fingerprint) continue; // the summary carries none
    out.push({
      fingerprint: m.fingerprint,
      file: t.threadContext?.filePath ?? "",
      ...(m.category ? { category: m.category } : {}),
      outcome: "fixed",
      ...(likesOf(c) === undefined ? {} : { likes: likesOf(c) }),
    });
  }
  return out;
}

/**
 * What became of the rest, read once the pull request has merged: a comment still open was
 * ignored, and one a human set to "closed" was acknowledged without a verdict. Only for a
 * merged PR — before the merge, an open comment is simply not answered YET.
 *
 * The addressed rate needs this denominator. Without it the only outcomes on record were
 * the ones somebody acted on, so a category nobody ever responded to looked no worse than
 * one that was always fixed — both had no dismissals.
 *
 * Same authorship rule as the other two collectors, for the same reason: a record here is a
 * claim about prloop's own comment, and a store the PR author could write to would let them
 * write the tool's success rate. First-record-wins in the store (libs/outcomes.ts) keeps a
 * fix recorded earlier from being overwritten by this.
 */
export function collectFinalOutcomes(threads: Thread[], selfId?: string): OutcomeRecord[] {
  const out: OutcomeRecord[] = [];
  for (const t of threads) {
    const outcome = t.status === "active" || t.status === "pending" ? "ignored" : t.status === "closed" ? "closed" : undefined;
    if (!outcome) continue;
    const c = t.comments?.find(
      (x) => !x.isDeleted && readMarkers(x.content).ours && isSelfIdentity(x.author?.id, selfId),
    );
    if (!c) continue;
    const m = readMarkers(c.content);
    if (!m.fingerprint) continue;
    out.push({
      fingerprint: m.fingerprint,
      file: t.threadContext?.filePath ?? "",
      ...(m.category ? { category: m.category } : {}),
      outcome,
      ...(likesOf(c) === undefined ? {} : { likes: likesOf(c) }),
    });
  }
  return out;
}

export interface DismissalRecord {
  fingerprint: string;
  file: string;
  claim: string;
  // From the comment's category marker; absent on comments posted by older versions.
  category?: string;
  resolvedAs: string;
  /** What the reviewer said when they closed it. Absent when they said nothing. */
  reason?: string;
}

/**
 * The reviewer's own words for why they rejected a finding.
 *
 * The first reply in the thread that prloop did not write. A dismissal is the most valuable
 * signal the tool gets — it is the basis of the whole suppression feature — and until now the
 * only thing kept about one was that it happened. "We dismiss a lot of performance findings"
 * and "we dismiss a lot of performance findings BECAUSE THE QUOTED LINE IS ALWAYS IN A TEST
 * FIXTURE" are different problems with different fixes, and the second was thrown away every
 * time.
 *
 * Bounded and flattened on the way in (prompts/untrusted.ts). It is author-controlled text
 * that ends up in dismissals.jsonl and in a terminal report, and it must never reach a prompt:
 * a reviewer's reply is not a review instruction, and nothing downstream of the store reads
 * anything but the fingerprint and the category.
 */
function dismissalReason(comments: ThreadComment[] | undefined): string | undefined {
  for (const c of comments ?? []) {
    if (c.isDeleted || readMarkers(c.content).ours) continue;
    const text = neutralizeLine(c.content ?? "");
    if (text) return text;
  }
  return undefined;
}

/**
 * Findings a human closed without our help. These are the raw material for future
 * exclusion rules — a finding class the team keeps dismissing is a finding class we should
 * stop reporting. Recorded now, acted on later: building exclusion rules from a handful of
 * dismissals would overfit.
 */
export function collectDismissals(threads: Thread[], selfId?: string): DismissalRecord[] {
  const out: DismissalRecord[] = [];
  for (const t of threads) {
    // wontFix/byDesign only. In the ADO UI "Closed" routinely means "handled", not
    // "wrong finding" — recording it as a dismissal would suppress a real finding class
    // forever, across PRs, because someone once fixed an instance and closed the thread.
    const dismissed = t.status === "wontFix" || t.status === "byDesign";
    if (!dismissed) continue;
    // Written by us, not merely marked as ours. What this store does with a record is
    // suppress that fingerprint on EVERY future PR in the repository (libs/learnings.ts),
    // so a comment anyone could type, on a thread anyone can set to wontFix, was a way to
    // permanently delete a finding class from a repo's reviews. A record prloop declines to
    // take costs one repeated comment, which a human dismisses again.
    const c = t.comments?.find(
      (x) => !x.isDeleted && readMarkers(x.content).ours && isSelfIdentity(x.author?.id, selfId),
    );
    if (!c) continue;
    const m = readMarkers(c.content);
    if (!m.fingerprint) continue; // the summary comment carries no fingerprint
    const reason = dismissalReason(t.comments);
    out.push({
      fingerprint: m.fingerprint,
      file: t.threadContext?.filePath ?? "",
      claim: (c.content ?? "").split("\n").find((l) => l && !l.startsWith("<") && !l.startsWith("**")) ?? "",
      category: m.category,
      resolvedAs: t.status ?? "",
      ...(reason === undefined ? {} : { reason }),
    });
  }
  return out;
}
