// Is the file on disk the file under review?
//
// Tool findings carry line numbers straight from the linter, and those are numbers in the file
// the linter read. The static gate, the merge-base comparison and the fix check all need to know
// whether a file in the working directory is the content the diff was computed from before
// they trust anything a tool says about it — one answer, in one place.
import * as fs from "node:fs";
import * as path from "node:path";
import { splitLines } from "../libs/text";

/**
 * Whether the file on disk is byte-for-byte the content under review.
 *
 * Tool findings bypass quote anchoring — they carry line numbers straight from the linter,
 * and those numbers are then filtered against changedRightLines computed from ADO blobs. A
 * linter does not hallucinate a location, but it reports the location in the file IT read;
 * if the working directory sits on a different commit (behind the PR head, uncommitted edits, the
 * target branch) the two coordinate systems silently disagree and every tool comment lands
 * on the wrong line. This is the only guard on the one path that has no anchoring.
 *
 * Trailing CR is stripped on both sides: core.autocrlf checkouts differ from the blob in
 * line endings alone, which is not a content difference.
 */
export function matchesReviewedContent(absPath: string, rightLines: string[]): boolean {
  return classifyWorkdirFile(absPath, rightLines) === "match";
}

/** What the workdir copy of a file is. The three cases have three different fixes. */
export type WorkdirMatch = "match" | "differs" | "unreadable";

/**
 * Pure half of the check: `onDisk` is undefined when the file could not be read at all.
 *
 * "I could not read this file" is not evidence of a stale checkout, and folding the two
 * together produced the worst possible message — a permission error on one file told the
 * user their whole checkout was at the wrong commit and offered a git checkout that would
 * change nothing.
 */
export function classifyWorkdirContent(onDisk: string[] | undefined, rightLines: string[]): WorkdirMatch {
  if (onDisk === undefined) return "unreadable";
  if (onDisk.length !== rightLines.length) return "differs";
  const bare = (s: string) => (s.endsWith("\r") ? s.slice(0, -1) : s);
  return onDisk.every((l, i) => bare(l) === bare(rightLines[i] ?? "")) ? "match" : "differs";
}

/** The file's lines, or undefined when it cannot be read at all (permissions, not a file). */
export function readLinesOrUndefined(absPath: string): string[] | undefined {
  try {
    return splitLines(fs.readFileSync(absPath));
  } catch {
    return undefined;
  }
}

export function classifyWorkdirFile(absPath: string, rightLines: string[]): WorkdirMatch {
  return classifyWorkdirContent(readLinesOrUndefined(absPath), rightLines);
}

/** Where a changed file goes: analysed, or excluded for one of three different reasons. */
export type WorkdirBucket = "analyse" | "not-fetched" | "unreadable" | "stale";

/**
 * Splits the reasons a changed file is not analysed, which used to be two buckets for three
 * causes. `readOnDisk` is a thunk so a file we already know we will skip is never read.
 *
 * - not-fetched: prloop never had the blob (binary, or over PRR_MAX_FILE_BYTES), so there is
 *   nothing to compare against. Not the checkout's fault.
 * - unreadable: the file IS in the checkout but could not be read there. Also not the
 *   checkout's fault — and counting it as a mismatch told users their commit was wrong.
 * - stale: the content genuinely differs, which is the one case `git checkout <sha>` fixes.
 */
export function bucketWorkdirFile(
  fd: { binary: boolean; truncated: boolean; rightLines: string[] },
  readOnDisk: () => string[] | undefined,
): WorkdirBucket {
  if (fd.binary || fd.truncated) return "not-fetched";
  const cls = classifyWorkdirContent(readOnDisk(), fd.rightLines);
  return cls === "match" ? "analyse" : cls === "unreadable" ? "unreadable" : "stale";
}
