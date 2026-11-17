// What every gate downstream reads, and what a provider that builds it owes them.
//
// This type used to live inside ado/intake.ts, one of the two modules that produce it, and
// git/intake.ts imported it from there. A seam owned by one of its sides states nothing:
// there was no place to write down what a provider must guarantee, and the two providers had
// already drifted apart on three fields — the rename trail, the difference between "this file
// is absent at that ref" and "we could not read it", and the sentinels local mode fills the
// ADO-shaped fields with.
//
// The contract is in the field comments below. It is short on purpose: a provider that cannot
// meet one of these has to say so through `skipped`, never by leaving a field looking valid.
import type { FileIndex } from "./fileindex";
import { UNKNOWN_FILE_TYPE, detectLanguage, fileKind, isNoiseFile } from "./lang";
import type { FileDiff, Iteration, PrInfo, PrRef } from "./types";

/** A file the provider saw and deliberately did not hand over, and why. */
export interface SkippedFile {
  path: string;
  /**
   * Free text, with two values load-bearing across every provider:
   * - TOO_LARGE — orchestrator.ts counts these into coverageGaps, so a file nobody could
   *   read makes the run incomplete rather than passing as a clean review.
   * - `"binary"` — deliberately not counted: nothing in it was reviewable anyway.
   * Everything else is for the summary only.
   */
  reason: string;
}

/**
 * The skip reason that makes a review incomplete. A constant, because the orchestrator
 * matches it: each provider wrote the words out for itself, and a provider that reworded
 * them would have turned every oversized file into a clean review, with nothing to say so.
 */
export const TOO_LARGE = "too large";

/**
 * What a provider does with one changed path before it reads a byte of it: review it as
 * code, read it as text for the requirement axis, or skip it and say why. Both providers made
 * this decision in their own loops, in the same order and with the same words by copying;
 * the contract every provider is held to is now the function they both call.
 */
export function classifyChange(filePath: string, deleted: boolean, wantText: boolean): { read: "code" | "text" } | { skip: string } {
  if (isNoiseFile(filePath)) return { skip: "generated/lock/vendor" };
  if (deleted) return { skip: "deleted" };
  const kind = fileKind(filePath);
  if (kind === "code") return { read: "code" };
  if (kind === "text" && wantText) return { read: "text" };
  return { skip: kind === "text" ? `not code (${detectLanguage(filePath)})` : UNKNOWN_FILE_TYPE };
}

export interface ReviewContext {
  ref: PrRef;
  pr: PrInfo;
  iterations: Iteration[];
  // The iteration being reviewed (always the latest). A provider with no real iteration
  // numbering still supplies one, because it is the key every artifact and the sticky
  // summary's marker are filed under.
  iteration: Iteration;
  // 0 = full PR; >0 = incremental review since that iteration (M5).
  compareTo: number;
  /**
   * Every file to review, with real line indexes computed from the bytes of THIS iteration.
   *
   * The guarantees anchoring rests on, which a provider must not fudge:
   * - `rightLines` / `leftLines` are the exact content, split the way a diff viewer counts
   *   (libs/text.ts). Never a local checkout's version, whose line endings may differ.
   * - `changedRightLines` / `changedLeftLines` are complete for the file.
   * - `path` is canonical: no leading slash, forward separators.
   * - `originalPath` is set on every rename. libs/fileindex.ts follows it to keep a thread
   *   created on the old name attached, and libs/payload.ts renders it; a provider that
   *   reports changeType "rename" without it silently breaks both.
   */
  files: FileDiff[];
  /**
   * Changed files that are not code — configuration, markup, documentation — diffed exactly
   * like `files`, for the requirement axis alone: a criterion is often met in a config file
   * or a document, and judging it without them calls it missing. Empty unless the provider
   * was asked for them (IntakeOptions.text); left unread they are listed in `skipped`.
   */
  textFiles: FileDiff[];
  // Changed files the provider did not hand over. A file it FAILED to read belongs here with
  // a reason naming the failure — never omitted, and never passed off as an empty file, which
  // diffs as wholly added and reads downstream as a clean review of code nobody saw.
  skipped: SkippedFile[];
  // ADO's per-file change-tracking ids, needed to attach a thread that survives the next
  // push. Empty from a provider that has no equivalent; publish degrades, it does not break.
  changeTrackingIds: Map<string, number>;
  // Built once, from `files`; the single resolver for foreign path strings (see CONTEXT.md).
  fileIndex: FileIndex;
}

export interface IntakeOptions {
  /** Also diff the changed non-code text files into `textFiles`. Costs their blob reads. */
  text?: boolean;
}
