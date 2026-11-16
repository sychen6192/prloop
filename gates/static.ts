// Static-analysis gate.
//
// Requires a working tree: linters need files on disk, and prloop otherwise reads blobs
// straight from Azure DevOps. Set PRR_WORKTREE_REPO to a clone and prloop cuts its own
// worktree at the iteration's commit; or point PRR_WORKDIR at a checkout you manage — in a
// pipeline that's just the agent's checkout. Without one this gate skips loudly rather than
// pretending it ran.
//
// Everything a tool reports is filtered to the PR's changed lines first (reviewdog's
// diff-filter): a pre-existing warning on an untouched line is not this PR's business, and
// posting it is the fastest way to get a review bot switched off.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  MAX_TRIAGE_ITEMS,
  STATIC_TIMEOUT_MS,
  TRIAGE_CONTEXT_LINES,
  TRIAGE_MODEL,
  WORKDIR,
  excludedCategories,
} from "../config";
import { SEVERITIES, severityRank, type Severity } from "../libs/taxonomy";
import { splitLines } from "../libs/text";
import { normalizePath, type FileIndex } from "../libs/fileindex";
import { arrayField, parseJsonObject } from "../libs/json";
import { log, logVerbose } from "../libs/log";
import { commandExists, run } from "../libs/shell";
import { filesForProfile, selectProfiles } from "../profiles";
import { parseToolOutput } from "../profiles/parsers";
import type { Profile, ToolFinding, ToolSpec } from "../profiles/types";
import type { AnchoredFinding, FileDiff, ModelRunner } from "../libs/types";
import { TRIAGE_SCHEMA } from "../models/schemas";
import { TRIAGE_SYSTEM, buildTriagePrompt, type TriageItem } from "../prompts/triage";
import { sanitizeToolMessage } from "../prompts/untrusted";

export interface StaticResult {
  // Authoritative findings, ready to post without a model in the loop.
  facts: ToolFinding[];
  // High-false-positive findings awaiting LLM triage.
  needsTriage: ToolFinding[];
  // Style noise: counted, never commented.
  suppressedCount: number;
  ranTools: string[];
  skipped: Array<{ tool: string; reason: string }>;
  skippedReason?: string;
  // Changed files whose on-disk content is not the content under review, so no tool ran on
  // them. Reported, never analysed: their line numbers would not be this PR's line numbers.
  staleFiles: string[];
  // Tool findings whose reported path could not be resolved to any changed file. Counted
  // apart from the diff filter's `dropped`: "outside the changed region" and "path did not
  // resolve" are different facts, and only the second points at a coordinate problem.
  unresolved: number;
  // What the tools established, for closing their own comments (publish/lifecycle.ts): the
  // changed files each tool analysed after running cleanly, and the fingerprint of every
  // finding it reported on them, on any line — before the changed-line filter, because a
  // comment an earlier push left is usually on a line this push did not touch.
  evidence?: { analysed: Record<string, string[]>; reported: string[] };
  // PRR_STATIC_BASELINE: fact-tier findings that are new at the head and NOT on a changed
  // line — in a file the change did not touch, or on an untouched line of one it did. The
  // caller the change broke. Working-directory paths; reported in the summary, never inline.
  broke?: ToolFinding[];
  // What the merge-base comparison covered, when it ran.
  baseline?: { tools: string[]; preExisting: number; skipped: Array<{ tool: string; reason: string }> };
}

/**
 * What identifies "the same finding" across the head and the merge base: Semgrep's diff-scan
 * key. The line's text rather than its number, because every line below an insertion moves;
 * the path as the head names it, so a renamed file is still the same file.
 */
export function baselineKey(tool: string, ruleId: string, file: string, lineText: string): string {
  return `${tool}\u0000${ruleId}\u0000${normalizePath(file)}\u0000${lineText.replace(/\s+/g, " ").trim()}`;
}

/**
 * The head's findings that the merge base does not also have, duplicates counted: two copies
 * of an error at the base cancel two at the head, not every one. A pure function over keys,
 * for the selftest.
 */
export function newAtHead<T extends { key: string }>(head: readonly T[], base: readonly { key: string }[]): { fresh: T[]; existing: T[] } {
  const left = new Map<string, number>();
  for (const b of base) left.set(b.key, (left.get(b.key) ?? 0) + 1);
  const fresh: T[] = [];
  const existing: T[] = [];
  for (const h of head) {
    const n = left.get(h.key) ?? 0;
    if (n > 0) {
      left.set(h.key, n - 1);
      existing.push(h);
    } else fresh.push(h);
  }
  return { fresh, existing };
}

/** A tool finding's identity: the tool, the rule, the file and the line's own text — never the message. */
export function toolFingerprint(tool: string, ruleId: string, file: string, lineText: string): string {
  return createHash("sha1").update(`tool ${tool} ${ruleId} ${file} ${lineText.trim()}`).digest("hex").slice(0, 12);
}

// Findings per triage call. Not a knob: the number that matters to an operator is the
// ceiling (PRR_MAX_TRIAGE_ITEMS), and this only decides how the ceiling is split so that
// one truncated completion cannot take the whole run's tool findings with it. Ten keeps a
// batch's answer well inside any sane output budget.
const TRIAGE_BATCH_SIZE = 10;

const EMPTY: StaticResult = {
  facts: [],
  needsTriage: [],
  suppressedCount: 0,
  ranTools: [],
  skipped: [],
  staleFiles: [],
  unresolved: 0,
};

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
function readLinesOrUndefined(absPath: string): string[] | undefined {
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

/**
 * Re-keys tool findings onto the diff's own paths, via the FileIndex (see CONTEXT.md).
 *
 * Not every tool reports a path rooted where the diff is: SpotBugs analyses bytecode and
 * reports the source path relative to the SOURCE ROOT ("com/acme/Foo.java") while the diff
 * says "src/main/java/com/acme/Foo.java", and a tool run in a Maven submodule reports
 * relative to that module. Resolution happens here, once, at the point the foreign path
 * enters the pipeline — every later lookup (diff filter, triage prompt, conversion) is an
 * exact hit on the re-keyed path. The previous shape resolved by suffix here but pushed
 * the finding with the tool's own string, which the exact-only lookups downstream then
 * silently dropped.
 */
export function rekeyToolFindings(
  findings: ToolFinding[],
  // Workdir-relative directory the tool ran in ("" at the root); its output coordinates
  // are relative to this, or to the tool's own idea of a source root.
  prefix: string,
  index: FileIndex,
): { kept: ToolFinding[]; misses: ToolFinding[] } {
  const kept: ToolFinding[] = [];
  const misses: ToolFinding[] = [];
  for (const f of findings) {
    const r = index.resolveTool(prefix, f.file);
    if (r.fd) kept.push({ ...f, file: r.fd.path });
    else misses.push(f);
  }
  return { kept, misses };
}

/** reviewdog's `added` filter mode: keep only findings on lines this PR changed. */
export function filterToChangedLines(
  findings: ToolFinding[],
  index: FileIndex,
): { kept: ToolFinding[]; dropped: number } {
  // Findings arrive re-keyed (rekeyToolFindings), so this is the index's exact lookup —
  // never a resolution tier.
  const kept: ToolFinding[] = [];
  let dropped = 0;
  for (const f of findings) {
    const fd = index.exact(f.file);
    if (!fd) {
      dropped++;
      continue;
    }
    const from = f.line;
    const to = f.endLine && f.endLine >= f.line ? f.endLine : f.line;
    let hit = false;
    for (let l = from; l <= to; l++) {
      if (fd.changedRightLines.has(l)) {
        hit = true;
        break;
      }
    }
    if (hit) kept.push(f);
    else dropped++;
  }
  return { kept, dropped };
}

const slash = (p: string) => p.replace(/\\/g, "/");

/** File contents, or "" when unreadable — a marker we cannot read simply does not match. */
function safeRead(p: string): string {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

/**
 * The directories a tool should actually run in, with the targets that belong to each.
 *
 * `requires` used to be checked only at the workdir root, which assumed one project per
 * repository. A Playwright suite or any monorepo keeps its tsconfig.json in a subdirectory,
 * so the repo's only fact-tier tool was skipped on exactly the repos that have the most to
 * gain from it. Resolve the marker the way the tools themselves do — nearest ancestor of
 * the file, bounded by the workdir — and run once per distinct project.
 */
export function projectDirsFor(
  spec: ToolSpec,
  files: string[],
  workdir: string,
): Array<{ dir: string; files: string[] }> {
  const root = path.resolve(workdir);
  if (!spec.requires) return [{ dir: root, files }];

  const byDir = new Map<string, string[]>();
  for (const f of files) {
    let dir = path.dirname(path.resolve(root, f));
    for (;;) {
      const marker = path.join(dir, spec.requires);
      if (fs.existsSync(marker)) {
        // A marker that disqualifies the directory is not a match — keep walking up. A file
        // sitting directly under a Maven aggregator belongs to no analysable module, and
        // stopping here would run the tool somewhere it can only produce nothing.
        if (spec.skipProjectWhen?.test(safeRead(marker))) {
          const up = path.dirname(dir);
          if (dir === root || up === dir) break;
          dir = up;
          continue;
        }
        byDir.set(dir, [...(byDir.get(dir) ?? []), f]);
        break;
      }
      const parent = path.dirname(dir);
      if (dir === root || parent === dir) break;
      dir = parent;
    }
  }
  return [...byDir].map(([dir, dirFiles]) => ({ dir, files: dirFiles }));
}

/**
 * The skip reason when a tool's own toolchain is broken, or undefined when it is healthy.
 *
 * Discards the WHOLE run, not just the environment errors: once module resolution fails,
 * every imported type degrades to an error and the remaining "type mismatches" are artefacts
 * of the same breakage, not defects. Filtering only the obvious ones would publish that
 * garbage wearing a clean face — and tsc is fact-tier, posted inline with no model in the
 * loop to catch it.
 *
 * Checked before ignoreRules on purpose: a broken toolchain must not be suppressible by a
 * profile's ignore list.
 */
export function environmentFailure(
  spec: ToolSpec,
  findings: ToolFinding[],
  where: string,
): string | undefined {
  const envRules = new Set(spec.environmentRules ?? []);
  const envMsg = spec.environmentMessages;
  if (envRules.size === 0 && !envMsg) return undefined;
  const hits = findings.filter((f) => envRules.has(f.ruleId) || envMsg?.test(f.message));
  if (hits.length === 0) return undefined;
  const codes = [...new Set(hits.map((f) => f.ruleId))].sort().join(", ");
  return (
    `toolchain not usable in ${where} (${codes}) — discarding all ${findings.length} ` +
    `${spec.name} findings, since unresolvable imports make the rest artefacts. Usually the ` +
    `dependencies are not installed: run your install command there. First: ` +
    `${hits[0]!.message.slice(0, 120)}`
  );
}

/**
 * One tool invocation, parsed, with the toolchain checked and ignored rules removed — paths
 * still in the tool's own coordinate system (relative to `cwd`). Shared by the run under
 * review and the merge-base run, which has no FileIndex to re-key onto.
 */
async function execTool(
  spec: ToolSpec,
  profile: Profile,
  files: string[],
  workdir: string,
  // Where the tool runs. Its own output is relative to this, not to the workdir.
  cwd: string,
): Promise<{ parsed: ToolFinding[]; skipped?: string }> {
  // Tool arguments and tool output both live in the project's coordinate system.
  const args = spec.args(files.map((f) => slash(path.relative(cwd, path.resolve(workdir, f)))));
  logVerbose(`static: ${spec.name} (in ${slash(path.relative(workdir, cwd)) || "."}) ${args.slice(0, 6).join(" ")}…`);

  // Remove a stale report before the run. Otherwise a tool that fails to produce one leaves
  // the previous build's file in place and we parse THAT — reporting fixed bugs against new
  // code, with nothing in the output to say so.
  const reportPath = spec.outputFile ? path.resolve(cwd, spec.outputFile) : undefined;
  if (reportPath) fs.rmSync(reportPath, { force: true });

  const res = await run(spec.bin, args, STATIC_TIMEOUT_MS, cwd);

  // Linters conventionally exit non-zero when they find something; that's not a failure.
  if (res.code !== 0 && !spec.allowNonZeroExit) {
    return { parsed: [], skipped: `exit code ${res.code}: ${res.stderr.slice(0, 200)}` };
  }

  let raw: string;
  if (reportPath) {
    if (!fs.existsSync(reportPath)) {
      // Not "no findings": the tool was asked to write a report and did not. Saying so beats
      // an empty result that reads exactly like a clean build.
      return {
        parsed: [],
        skipped:
          `produced no ${spec.outputFile} in ${slash(path.relative(workdir, cwd)) || "."} ` +
          `(exit ${res.code})${res.stderr.trim() ? `: ${res.stderr.trim().slice(0, 160)}` : ""}`,
      };
    }
    raw = fs.readFileSync(reportPath, "utf8");
  } else {
    raw = spec.readStderr ? res.stderr : res.stdout || res.stderr;
  }
  // Parse in the tool's own coordinate system, check the toolchain is usable, then re-key
  // every finding onto the diff's paths — the one point where foreign tool paths enter.
  const parsed = parseToolOutput(raw, spec, cwd);

  const broken = environmentFailure(spec, parsed, slash(path.relative(workdir, cwd)) || ".");
  if (broken) return { parsed: [], skipped: broken };

  // Ignored rules go first: a finding the profile suppresses must not be able to inflate
  // the unresolved count below — that count points readers at a coordinate problem, and
  // config-suppressed output is not one.
  const ignored = new Set(profile.ignoreRules ?? []);
  return { parsed: parsed.filter((f) => !ignored.has(f.ruleId)) };
}

/** A finding's path relative to the working directory, from the tool's own coordinates. */
function workdirPath(f: ToolFinding, workdir: string, cwd: string): string | undefined {
  const p = normalizePath(slash(path.relative(workdir, path.resolve(cwd, f.file))));
  return p && !p.startsWith("../") ? p : undefined;
}

interface ToolRun {
  spec: ToolSpec;
  files: string[];
  findings: ToolFinding[];
  skipped?: string;
  unresolved: number;
  outside: ToolFinding[];
}

async function runTool(
  spec: ToolSpec,
  profile: Profile,
  files: string[],
  workdir: string,
  cwd: string,
  index: FileIndex,
): Promise<{ findings: ToolFinding[]; skipped?: string; unresolved: number; outside: ToolFinding[] }> {
  const { parsed: relevant, skipped } = await execTool(spec, profile, files, workdir, cwd);
  if (skipped !== undefined) return { findings: [], skipped, unresolved: 0, outside: [] };

  const prefix = slash(path.relative(workdir, cwd));
  const { kept, misses } = rekeyToolFindings(relevant, prefix, index);
  if (misses.length > 0) {
    logVerbose(
      `  ${spec.name}: ${misses.length} findings did not resolve to any changed file ` +
        `(e.g. ${misses[0]!.file})`,
    );
  }
  // Findings in files the change did not touch, kept with working-directory paths: the
  // merge-base comparison (PRR_STATIC_BASELINE) is what can tell the ones this change caused.
  const outside = misses.flatMap((f) => {
    const p = workdirPath(f, workdir, cwd);
    return p ? [{ ...f, file: p }] : [];
  });
  return { findings: kept, unresolved: misses.length, outside };
}

/**
 * The fact-tier tools that ran at the head, run again in a worktree at the merge base, keyed
 * as baselineKey keys them. A tool that could not run there is reported and left out: its
 * head findings are then treated exactly as they are without a baseline.
 */
async function factsAtBase(
  profiles: Profile[],
  ranAtHead: ReadonlySet<string>,
  files: readonly FileDiff[],
  baseWorkdir: string,
): Promise<{ byTool: Map<string, Array<{ key: string }>>; skipped: Array<{ tool: string; reason: string }> }> {
  // Base path → the path the head calls it, so an error in a renamed file matches itself.
  const renames = new Map(
    files.filter((f) => f.originalPath && f.originalPath !== f.path).map((f) => [normalizePath(f.originalPath!), f.path]),
  );
  const targets = files
    .filter((f) => f.changeType !== "add")
    .map((f) => normalizePath(f.originalPath ?? f.path))
    .filter((p) => fs.existsSync(path.join(baseWorkdir, p)));
  const cache = new Map<string, string[]>();
  const lineAt = (p: string, n: number) => {
    let lines = cache.get(p);
    if (!lines) {
      lines = readLinesOrUndefined(path.join(baseWorkdir, p)) ?? [];
      cache.set(p, lines);
    }
    return lines[n - 1] ?? "";
  };
  const byTool = new Map<string, Array<{ key: string }>>();
  const skipped: Array<{ tool: string; reason: string }> = [];
  for (const profile of profiles) {
    const own = filesForProfile(profile, targets);
    if (own.length === 0) continue;
    for (const name of new Set(profile.tools.filter((t) => t.tier === "fact").map((t) => t.name))) {
      if (!ranAtHead.has(name) || byTool.has(name)) continue;
      // The same variant the head ran: the first one installed, in declaration order.
      let spec: ToolSpec | undefined;
      for (const t of profile.tools) {
        if (t.name === name && (await commandExists(t.bin))) {
          spec = t;
          break;
        }
      }
      if (!spec) continue;
      const found: Array<{ key: string }> = [];
      let failed: string | undefined;
      for (const p of projectDirsFor(spec, own, baseWorkdir)) {
        const r = await execTool(spec, profile, p.files, baseWorkdir, p.dir);
        if (r.skipped !== undefined) {
          failed = r.skipped;
          break;
        }
        for (const f of r.parsed) {
          const wp = workdirPath(f, baseWorkdir, p.dir);
          if (wp) found.push({ key: baselineKey(f.tool, f.ruleId, renames.get(wp) ?? wp, lineAt(wp, f.line)) });
        }
      }
      if (failed !== undefined) skipped.push({ tool: name, reason: `at the merge base: ${failed}` });
      else byTool.set(name, found);
    }
  }
  return { byTool, skipped };
}

export interface FixCheck {
  finding: AnchoredFinding;
  /** The fact-tier tool that checked it. */
  tool: string;
  /** What the fix broke, when it broke something, worded for the log. Absent = it typechecks. */
  broke?: string;
}

// Marks a diagnostic inside the edited lines: their text is the fix's after the edit and the
// original's before, so keying on it would call an error the original already had "new".
const EDITED = "\u0000edited";

/**
 * Whether each finding's suggested fix typechecks — arXiv 2607.21997's strongest predictor that
 * a comment is acted on is a fix that can be applied, and a fix that does not compile is worse
 * than none. The fix replaces the anchored lines in prloop's worktree, the fact-tier tool of
 * the file's language runs over its project, and whatever it reports that it did not report
 * before the edit is what the fix broke. The file is restored after every check. At most `max`
 * checks: each is a whole-project tsc or mypy run. A finding no tool can check — no fact-tier
 * tool for its language, a worktree that does not hold the reviewed bytes, a toolchain that
 * cannot run — is not in the result.
 */
export async function checkFixes(
  findings: readonly AnchoredFinding[],
  index: FileIndex,
  workdir: string,
  max: number,
): Promise<FixCheck[]> {
  const out: FixCheck[] = [];
  // Per tool and project, what the tool reports with no fix applied. Raw, not keyed: which
  // lines count as edited differs per finding.
  const baselines = new Map<string, ToolFinding[]>();
  const candidates = findings.filter((f) => f.tier === undefined && f.suggested_fix?.trim() && f.anchor?.side === "right").slice(0, max);
  for (const f of candidates) {
    const fd = index.exact(f.file);
    const anchor = f.anchor!;
    if (!fd) continue;
    const abs = path.join(workdir, fd.path);
    const original = readLinesOrUndefined(abs);
    // An edit to other bytes than the ones reviewed checks nothing about this fix.
    if (!original || classifyWorkdirContent(original, fd.rightLines) !== "match") continue;
    const profile = selectProfiles([fd.path])[0];
    if (!profile) continue;
    let spec: ToolSpec | undefined;
    for (const t of profile.tools) {
      if (t.tier === "fact" && (await commandExists(t.bin))) {
        spec = t;
        break;
      }
    }
    const project = spec ? projectDirsFor(spec, [fd.path], workdir)[0] : undefined;
    if (!spec || !project) continue;

    const fixLines = f.suggested_fix!.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/\s+$/, "").split(/\r?\n/);
    // Keyed as baselineKey keys them, except inside the edited lines (EDITED).
    const keyed = (parsed: ToolFinding[], edited: [number, number]) => {
      const cache = new Map<string, string[]>();
      return parsed.flatMap((t) => {
        const wp = workdirPath(t, workdir, project.dir);
        if (!wp) return [];
        let lines = cache.get(wp);
        if (!lines) cache.set(wp, (lines = readLinesOrUndefined(path.join(workdir, wp)) ?? []));
        const inEdit = wp === normalizePath(fd.path) && t.line >= edited[0] && t.line <= edited[1];
        return [{ key: baselineKey(t.tool, t.ruleId, wp, inEdit ? EDITED : (lines[t.line - 1] ?? "")), t, wp }];
      });
    };
    const runOnce = async () => {
      const r = await execTool(spec!, profile, project.files, workdir, project.dir);
      if (r.skipped !== undefined) throw new Error(r.skipped);
      return r.parsed;
    };
    try {
      const cacheKey = `${spec.name}\u0000${project.dir}`;
      let unfixed = baselines.get(cacheKey);
      if (!unfixed) {
        unfixed = await runOnce();
        baselines.set(cacheKey, unfixed);
      }
      // Keyed now, with the file as reviewed on disk.
      const before = keyed(unfixed, [anchor.startLine, anchor.endLine]);
      const raw = fs.readFileSync(abs, "utf8");
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      // splitLines keeps a CRLF file's `\r` on each line; the join puts the file's own ending back.
      const bare = original.map((l) => l.replace(/\r$/, ""));
      const edited = [...bare.slice(0, anchor.startLine - 1), ...fixLines, ...bare.slice(anchor.endLine)];
      fs.writeFileSync(abs, edited.join(eol) + (/\r?\n$/.test(raw) ? eol : ""));
      let after: ReturnType<typeof keyed>;
      try {
        // Keyed before the file is put back: the line text of the edit is what it reported on.
        after = keyed(await runOnce(), [anchor.startLine, anchor.startLine + fixLines.length - 1]);
      } finally {
        fs.writeFileSync(abs, raw);
      }
      const fresh = newAtHead(after, before).fresh;
      const first = fresh[0];
      out.push({
        finding: f,
        tool: spec.name,
        ...(first ? { broke: `${first.t.ruleId || spec.name} at ${first.wp}:${first.t.line}: ${sanitizeToolMessage(first.t.message, 160)}` } : {}),
      });
    } catch (e) {
      logVerbose(`static: could not check the fix for ${f.file}:${anchor.startLine} with ${spec.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (out.length > 0) {
    const broke = out.filter((c) => c.broke).length;
    log(`static: ${out.length} suggested fix${out.length === 1 ? "" : "es"} typechecked, ${broke} dropped for breaking the build`);
  }
  return out;
}

export async function runStaticGate(
  files: FileDiff[],
  // The FileIndex built at intake — tool-reported paths are resolved through it, once, at
  // the point they enter (rekeyToolFindings).
  index: FileIndex,
  // The iteration's source commit, quoted back in the stale-checkout message. Naming the
  // exact SHA is the only provider-neutral instruction available: Azure DevOps publishes
  // refs/pull/<id>/merge but no /head ref, and the merge ref is the wrong target anyway —
  // it is source merged with target, which differs from the blobs under review on every
  // file the target branch also touched.
  sourceCommit?: string,
  // Where the code under review is on disk. The orchestrator decides: a worktree it cut
  // itself at sourceCommit (PRR_WORKTREE_REPO), else PRR_WORKDIR. A parameter rather than a
  // config read so the gate has one answer to work from and no opinion about where it came
  // from — the two sources need different skip messages, and only the caller knows which
  // one it tried.
  workdir: string = WORKDIR,
  // PRR_STATIC_BASELINE: a checkout of the merge base, where the fact-tier tools run again
  // so that only what is new at the head counts. Absent = no comparison, as before.
  baseWorkdir?: string,
): Promise<StaticResult> {
  if (!workdir) {
    return {
      ...EMPTY,
      skippedReason:
        "no source working directory: set PRR_WORKTREE_REPO to a clone (prloop cuts its own " +
        "worktree at the iteration's commit), or PRR_WORKDIR to a checkout you manage",
    };
  }
  if (!fs.existsSync(workdir)) {
    return { ...EMPTY, skippedReason: `source working directory does not exist: ${workdir}` };
  }

  // Intake guarantees canonical paths on FileDiff (no leading slash, forward separators),
  // so these are used as workdir-relative paths directly.
  const changedPaths = files.map((f) => f.path);
  const profiles = selectProfiles(changedPaths);
  if (profiles.length === 0) {
    return { ...EMPTY, skippedReason: "No language profile matches the changed files" };
  }

  const all: ToolFinding[] = [];
  // Fact-tier findings in files the change did not touch, for the merge-base comparison.
  const outsideFacts: ToolFinding[] = [];
  const analysed: Record<string, string[]> = {};
  const ranTools: string[] = [];
  const skipped: Array<{ tool: string; reason: string }> = [];
  let unresolved = 0;

  const stale: string[] = [];
  let analysable = 0;
  // Files prloop never read (binary, or past the blob size limit). Counted apart from stale
  // ones so the two are not confused: one is the checkout's problem, the other is not.
  let unreadable = 0;
  // Files that ARE in the checkout but could not be read there (permissions, an I/O error).
  // A third case again: nothing about the commit is wrong, so this must never feed the
  // stale-checkout verdict below.
  const unreadableOnDisk: string[] = [];
  // Changed files the profiles cover that the head has, and which of those the workdir lacks.
  // A deleted file is in neither: the head does not have it either, so its absence says
  // nothing about the checkout. Sets, because a file two profiles cover is one file.
  const expected = new Set<string>();
  const absent = new Set<string>();

  for (const profile of profiles) {
    const targets = filesForProfile(profile, changedPaths).filter((p) => {
      const abs = path.join(workdir, p);
      const fd = index.exact(p);
      if (fd?.changeType !== "delete") expected.add(p);
      if (!fs.existsSync(abs)) {
        if (fd?.changeType !== "delete") absent.add(p);
        return false;
      }
      analysable++;
      // No FileDiff means the profile matched something outside the change set; nothing to
      // filter it against later anyway, so leave the existing behaviour alone.
      if (!fd) return true;

      // A file prloop could not fetch has no content to compare against — rightLines is
      // empty because the blob was binary or over the size limit, NOT because the checkout
      // is stale. Calling that a content mismatch accused the user's checkout of being wrong
      // when the truth was that prloop never read the file. It is still excluded: with no
      // hunks there are no changed lines, so any finding on it would be dropped downstream
      // regardless. A file that is present but unreadable is a third case again.
      switch (bucketWorkdirFile(fd, () => readLinesOrUndefined(abs))) {
        case "not-fetched":
          unreadable++;
          return false;
        case "unreadable":
          unreadableOnDisk.push(p);
          return false;
        case "stale":
          stale.push(p);
          return false;
        default:
          return true;
      }
    });
    if (targets.length === 0) continue;

    // Tools within a profile are independent; run them together. A tool with a project
    // marker runs once per project it resolves to, so a monorepo gets each of its projects
    // checked instead of only whichever one happens to sit at the repo root.
    // Whether the binary exists is a property of the machine, not of a project, so it is
    // decided once per tool. Left inside runTool it fired once per resolved project, and a
    // missing spotbugs on a three-module Maven build reported the same line three times —
    // scaling with the repo's module count in the summary's Run notes.
    const installed = await Promise.all(profile.tools.map((s) => commandExists(s.bin)));

    // Several specs may share a name: one job, more than one way to invoke it (a standalone
    // binary, or the same analyser as a build-tool plugin). The first variant whose binary is
    // present wins and the rest are not run — a machine with both must not report everything
    // twice. Declaration order is the preference order.
    const results = await Promise.all(
      [...new Set(profile.tools.map((t) => t.name))].flatMap((name) => {
        const i = profile.tools.findIndex((t, k) => t.name === name && installed[k]);
        if (i < 0) {
          const variants = profile.tools.filter((t) => t.name === name);
          return [
            Promise.resolve<ToolRun>({
              spec: variants[0]!,
              files: [],
              findings: [],
              skipped: `${[...new Set(variants.map((v) => v.bin))].join(" or ")} not found on PATH`,
              unresolved: 0,
              outside: [],
            }),
          ];
        }
        const spec = profile.tools[i]!;
        const projects = projectDirsFor(spec, targets, workdir);
        if (projects.length === 0) {
          return [
            Promise.resolve<ToolRun>({
              spec,
              files: [],
              findings: [],
              skipped: `no ${spec.requires} found above any changed file`,
              unresolved: 0,
              outside: [],
            }),
          ];
        }
        return projects.map(
          async (p): Promise<ToolRun> => ({
            spec,
            files: p.files,
            ...(await runTool(spec, profile, p.files, workdir, p.dir, index)),
          }),
        );
      }),
    );
    for (const r of results) {
      if (r.skipped) {
        skipped.push({ tool: r.spec.name, reason: r.skipped });
        continue;
      }
      ranTools.push(r.spec.name);
      all.push(...r.findings);
      outsideFacts.push(...r.outside.filter((f) => f.tier === "fact"));
      unresolved += r.unresolved;
      analysed[r.spec.name] = [...new Set([...(analysed[r.spec.name] ?? []), ...r.files.map(normalizePath)])];
    }
  }

  // Not one changed file is there: the workdir is a checkout of something else — another
  // repository, or a directory above or below this one's root. Each file used to be skipped
  // on its own, silently, and the run logged "ran 0 tools": the same line a clean run logs.
  // A change that only ADDS files is the one case where the right repository at an older
  // commit looks the same, so that message names both.
  if (expected.size > 0 && absent.size === expected.size) {
    const one = absent.size === 1;
    const added = [...absent].every((p) => index.exact(p)?.changeType === "add");
    const named = [...absent].slice(0, 3).join(", ") + (absent.size > 3 ? ", ..." : "");
    return {
      ...EMPTY,
      skippedReason:
        `${workdir} does not contain the code under review: ` +
        (one
          ? `the changed file the language profiles cover is not there (${named}). `
          : `none of the ${absent.size} changed files the language profiles cover exist there (${named}). `) +
        (added
          ? `${one ? "It is" : "Every one of them is"} new in this change, so this is another repository or this ` +
            `one at a commit from before ${one ? "it" : "them"} — ` +
            `${sourceCommit ? `run \`git checkout ${sourceCommit}\` there` : "check it out at the iteration's source commit"}, `
          : `It is not a checkout of this repository's root — `) +
        `point PRR_WORKTREE_REPO at a clone of this repository and let prloop cut its own worktree, ` +
        `or clear PRR_WORKTREE_REPO and PRR_WORKDIR to disable static analysis`,
    };
  }

  // Every CHECKABLE file differing means the checkout is simply not this PR — a stale branch
  // or the wrong commit. Say that once, instead of listing every file in the change. Files
  // prloop never read are excluded from the denominator: they are not evidence either way,
  // and counting them was enough to stop this verdict from ever firing on a repo that
  // happens to contain one oversized file.
  const checkable = analysable - unreadable - unreadableOnDisk.length;
  if (checkable > 0 && stale.length === checkable) {
    return {
      ...EMPTY,
      staleFiles: stale,
      skippedReason:
        `${workdir} does not contain the code under review: all ${stale.length} checkable ` +
        `files differ from iteration content` +
        (unreadable > 0 ? ` (${unreadable} more were never fetched: binary or over the size limit)` : "") +
        (unreadableOnDisk.length > 0
          ? ` (${unreadableOnDisk.length} more exist there but could not be read — permissions?)`
          : "") +
        `. ` +
        (sourceCommit
          ? `Run \`git checkout ${sourceCommit}\` there`
          : `Check it out at the iteration's source commit`) +
        `, point PRR_WORKTREE_REPO at a clone and let prloop cut its own, or clear both to disable static analysis`,
    };
  }

  const { kept, dropped } = filterToChangedLines(all, index);
  let facts = kept.filter((f) => f.tier === "fact");

  let broke: ToolFinding[] | undefined;
  let baseline: StaticResult["baseline"];
  if (baseWorkdir) {
    const base = await factsAtBase(profiles, new Set(ranTools), files, baseWorkdir);
    const headCache = new Map<string, string[]>();
    const headLine = (f: ToolFinding) => {
      const fd = index.exact(f.file);
      if (fd) return fd.rightLines[f.line - 1] ?? "";
      let lines = headCache.get(f.file);
      if (!lines) {
        lines = readLinesOrUndefined(path.join(workdir, f.file)) ?? [];
        headCache.set(f.file, lines);
      }
      return lines[f.line - 1] ?? "";
    };
    const onChanged = new Set(facts);
    const stale = new Set<ToolFinding>();
    broke = [];
    let preExisting = 0;
    for (const [tool, baseKeys] of base.byTool) {
      const head = [...all.filter((f) => f.tier === "fact" && f.tool === tool), ...outsideFacts.filter((f) => f.tool === tool)].map(
        (f) => ({ f, key: baselineKey(f.tool, f.ruleId, f.file, headLine(f)) }),
      );
      const { fresh, existing } = newAtHead(head, baseKeys);
      for (const x of existing) {
        if (onChanged.has(x.f)) {
          stale.add(x.f);
          preExisting++;
        }
      }
      for (const x of fresh) if (!onChanged.has(x.f)) broke.push(x.f);
    }
    // An error the merge base already had is not this change's, even on a line it touched.
    facts = facts.filter((f) => !stale.has(f));
    broke.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    baseline = { tools: [...base.byTool.keys()], preExisting, skipped: base.skipped };
    log(
      `static baseline: ${baseline.tools.join(", ") || "no fact tool"} also ran at the merge base — ` +
        `${preExisting} finding(s) on changed lines already existed there and are not posted; ` +
        `${broke.length} new outside the changed lines, named in the summary` +
        (base.skipped.length > 0 ? `; not compared: ${base.skipped.map((s) => `${s.tool} (${s.reason.slice(0, 120)})`).join("; ")}` : ""),
    );
  }
  const needsTriage = kept.filter((f) => f.tier === "triage");
  const suppressedCount = kept.filter((f) => f.tier === "suppress").length;

  // Worst-first so a triage budget spends on the findings that matter.
  const bySeverity = (a: ToolFinding, b: ToolFinding) =>
    severityRank(a.severity) - severityRank(b.severity);
  facts.sort(bySeverity);
  needsTriage.sort(bySeverity);

  log(
    `static: ran ${ranTools.length} tools → ${all.length} findings → ${kept.length} on changed lines` +
      ` (${facts.length} facts, ${needsTriage.length} to triage, ${suppressedCount} style), ` +
      `${dropped} filtered out as outside the changed region` +
      (unresolved > 0 ? `, ${unresolved} with paths that resolved to no changed file` : ""),
  );
  for (const s of skipped) logVerbose(`  skipped ${s.tool}: ${s.reason}`);
  if (stale.length > 0) {
    log(
      `[WARN] static: ${stale.length} files skipped, working-directory content differs from the ` +
        `iteration under review — check out ${sourceCommit ?? "the iteration's source commit"} ` +
        `there, and check for uncommitted changes or a build step that rewrites sources ` +
        `(${stale.slice(0, 5).join(", ")}${stale.length > 5 ? ", ..." : ""})`,
    );
  }
  if (unreadable > 0) {
    logVerbose(`static: ${unreadable} files not analysed, prloop could not read them (binary or over the size limit)`);
  }
  if (unreadableOnDisk.length > 0) {
    // Deliberately not the stale-checkout message: the commit is fine, the file is not
    // readable. Pointing this at `git checkout` sent people to fix the wrong thing.
    log(
      `[WARN] static: ${unreadableOnDisk.length} files exist in the working directory but could not be read ` +
        `(permissions, or not a regular file) — not analysed, and not evidence of a stale checkout ` +
        `(${unreadableOnDisk.slice(0, 5).join(", ")}${unreadableOnDisk.length > 5 ? ", ..." : ""})`,
    );
  }

  const reported = all.flatMap((f) => {
    const fd = index.exact(f.file);
    return fd ? [toolFingerprint(f.tool, f.ruleId, f.file, fd.rightLines[f.line - 1] ?? "")] : [];
  });
  return {
    facts,
    needsTriage,
    suppressedCount,
    ranTools,
    skipped,
    staleFiles: stale,
    unresolved,
    evidence: { analysed, reported: [...new Set(reported)] },
    ...(broke === undefined ? {} : { broke }),
    ...(baseline === undefined ? {} : { baseline }),
  };
}

export interface TriageVerdict {
  keep: boolean;
  reason: string;
  severity?: Severity;
}

/**
 * Parses the triage model's answer into per-index verdicts. Exported for the selftest.
 *
 * Fails closed with a NAMED error: unparseable text and a parseable object with no
 * `results` array are different failures from "the model kept nothing", and only the last
 * one is a verdict. Both used to collapse into an empty verdict map, which the caller read
 * as "nothing justified" — every triage-tier finding deleted, and nothing to say so.
 */
export function parseTriageVerdicts(text: string): { verdicts: Map<number, TriageVerdict>; error?: string } {
  const verdicts = new Map<number, TriageVerdict>();
  const parsed = parseJsonObject<{ results?: unknown }>(text);
  if (!parsed.ok) return { verdicts, error: `output unparseable: ${parsed.error}` };
  const results = arrayField(parsed.value, "results");
  if (!results) return { verdicts, error: "response has no results array" };
  for (const r of results) {
    if (typeof r !== "object" || r === null) continue;
    const o = r as Record<string, unknown>;
    const idx = Number(o["index"]);
    if (!Number.isInteger(idx)) continue;
    const sev = typeof o["severity"] === "string" ? o["severity"].toLowerCase() : "";
    verdicts.set(idx, {
      keep: o["keep"] === true,
      reason: typeof o["reason"] === "string" ? o["reason"] : "",
      severity: (SEVERITIES as readonly string[]).includes(sev) ? (sev as Severity) : undefined,
    });
  }
  return { verdicts };
}

/**
 * LLM triage of the high-false-positive tier, then conversion of everything that survives
 * into review findings. Tool findings carry real line numbers already, so they bypass the
 * quote-anchoring path entirely — a linter does not hallucinate a location.
 *
 * `error` is set when the triage call failed or its answer was unusable. The batch is still
 * dropped (fail closed: un-triaged high-FP findings are noise), but the caller reports the
 * stage as incomplete — before, a dead triage model only bumped `dropped`, the run exited
 * 0, and every triage-tier finding had been deleted with nothing to say so.
 */
export async function triageAndConvert(
  runner: ModelRunner,
  result: StaticResult,
  index: FileIndex,
  // Parameterised for the selftest, which cannot set PRR_TRIAGE_MODEL after config loaded.
  model: string = TRIAGE_MODEL,
): Promise<{
  findings: AnchoredFinding[];
  triaged: number;
  dropped: number;
  excluded: number;
  error?: string;
  // The triage model's own words, saved as triage-raw.txt. A triage pass that dropped every
  // tool finding is only debuggable against what it actually answered.
  raw?: string;
}> {
  const kept: ToolFinding[] = [...result.facts];
  let dropped = 0;
  let triaged = 0;
  let error: string | undefined;
  let raw: string | undefined;

  const batch = result.needsTriage.slice(0, MAX_TRIAGE_ITEMS);
  if (batch.length < result.needsTriage.length) {
    log(
      `static triage: ${result.needsTriage.length} awaiting verdict, over the cap — only the first ${batch.length} processed` +
        ` (the rest are not commented; raise PRR_MAX_TRIAGE_ITEMS or tighten the tool rules)`,
    );
  }

  if (batch.length > 0 && model) {
    // Batched, because the whole cap used to travel in ONE call: 40 findings in, one
    // truncated completion or one malformed brace out, and all 40 were dropped with a
    // single line in the log. Smaller batches fail independently — a bad batch costs its
    // own items and nothing else — and each fits comfortably inside an output budget, so
    // truncation stops being the common case.
    const batches: ToolFinding[][] = [];
    for (let i = 0; i < batch.length; i += TRIAGE_BATCH_SIZE) {
      batches.push(batch.slice(i, i + TRIAGE_BATCH_SIZE));
    }
    const failures: string[] = [];
    let lost = 0;
    const name = (i: number) => (batches.length > 1 ? `batch ${i + 1}/${batches.length}: ` : "");
    const plural = (n: number) => `${n} ${n === 1 ? "batch" : "batches"}`;

    const answers = await Promise.all(
      batches.map(async (group) => {
        // Indexes are per-prompt: each batch is its own conversation, so the model counts
        // from 0 and the caller maps back to the global position.
        const items: TriageItem[] = group.map((f, i) => ({
          index: i,
          tool: f.tool,
          ruleId: f.ruleId,
          message: f.message,
          file: f.file,
          line: f.line,
          severity: f.severity,
        }));
        return runner.chat({
          model,
          system: TRIAGE_SYSTEM,
          user: buildTriagePrompt(items, index, TRIAGE_CONTEXT_LINES),
          schema: TRIAGE_SCHEMA,
          schemaName: "triage",
        });
      }),
    );

    // One artifact per run, so a triage pass that dropped everything is still debuggable
    // against what each batch actually answered.
    raw = answers.map((r, i) => `${name(i)}${name(i) ? "\n" : ""}${r.text}`).join("\n\n");

    answers.forEach((res, bi) => {
      const group = batches[bi]!;
      if (res.error) {
        // Fail closed: an un-triaged high-FP finding is noise, so it does not get posted.
        log(`[WARN] static triage failed (${name(bi)}${res.error}); ${group.length} findings awaiting verdict will not be commented`);
        dropped += group.length;
        lost += group.length;
        failures.push(`${name(bi)}${res.error}`);
        return;
      }
      const parsed = parseTriageVerdicts(res.text);
      if (parsed.error) {
        log(`[WARN] static triage ${name(bi)}${parsed.error}; ${group.length} findings will not be commented`);
        dropped += group.length;
        lost += group.length;
        failures.push(`${name(bi)}${parsed.error}`);
        return;
      }
      const { verdicts } = parsed;
      group.forEach((f, i) => {
        const v = verdicts.get(i);
        // No verdict means the model skipped it; treat that as "not justified".
        if (!v?.keep) {
          dropped++;
          return;
        }
        triaged++;
        // Same rule as the skeptic: a verifying model may lower severity, never raise
        // it. The tool's own rating owns the ceiling.
        const sev =
          v.severity !== undefined && severityRank(v.severity) > severityRank(f.severity)
            ? v.severity
            : f.severity;
        kept.push({ ...f, severity: sev, message: v.reason || f.message });
      });
    });

    // A single failure keeps its own precise name (a timeout and an unparseable answer
    // have different fixes); several are listed, because "the triage stage failed" hides
    // that most of it worked.
    if (failures.length > 0) error = failures.join("; ");
    const judged = batch.length - lost;
    if (judged > 0) {
      log(
        `static triage: ${batch.length} awaiting verdict in ${plural(batches.length)} → kept ${triaged}, ` +
          `filtered out ${judged - triaged}` +
          (lost > 0 ? `, ${lost} lost to ${plural(failures.length)} that failed` : ""),
      );
    }
  } else if (batch.length > 0) {
    log(`[WARN] PRR_TRIAGE_MODEL not set; ${batch.length} high-false-positive findings will not be commented`);
    dropped += batch.length;
  }

  // Same exclusion rule the model findings get in aggregate: a category the config turned
  // off is off for tools too, and the drop is counted rather than silent.
  const excludedCats = new Set(excludedCategories());
  let excluded = 0;

  const findings: AnchoredFinding[] = [];
  for (const f of kept) {
    const fd = index.exact(f.file);
    if (!fd) {
      // Impossible by construction — findings were re-keyed onto diff paths at entry
      // (rekeyToolFindings) — so a miss here is a coordinate bug worth hearing about.
      logVerbose(`static: dropping ${f.tool} finding with unmatched path ${f.file} (should be re-keyed)`);
      continue;
    }
    const category = categoryForRule(f);
    if (excludedCats.has(category)) {
      excluded++;
      continue;
    }
    const lineText = fd.rightLines[f.line - 1] ?? "";
    findings.push({
      category,
      severity: f.severity,
      confidence: f.tier === "fact" ? 1 : 0.8,
      // Carried so a later merge knows whether this tool's severity is a measurement or
      // a policy (gates/aggregate.ts mergeInto). Suppress-tier never reaches this point.
      tier: f.tier === "fact" ? "fact" : "triage",
      file: fd.path,
      quote: lineText,
      side: "right",
      // The tool's own words, bounded (prompts/untrusted.ts). tsc reporting a mismatch
      // between two large union types emits kilobytes, and all of it used to be rendered
      // into a PR comment as the one-sentence claim; the message is also source text quoted
      // back, so a line break followed by ``` in it forged a section of a comment prloop
      // signed. The fingerprint below hashes the tool, the rule, the file and the line's own
      // text — never this — so nothing already posted is said a second time.
      claim: sanitizeToolMessage(f.message),
      evidence: `Reported by ${f.tool}${f.ruleId ? ` (rule ${f.ruleId})` : ""}${f.helpUri ? `\n${f.helpUri}` : ""}`,
      // A deterministic tool is its own corroboration: it doesn't guess, so it doesn't
      // need a second model to agree before we believe the location exists.
      sources: [f.tool],
      rule: f.ruleId ? `${f.tool}:${f.ruleId}` : f.tool,
      skepticVerdicts: 1,
      skepticRefuted: 0,
      fingerprint: toolFingerprint(f.tool, f.ruleId, f.file, lineText),
      anchor: {
        side: "right",
        startLine: f.line,
        endLine: f.endLine && f.endLine >= f.line ? f.endLine : f.line,
        startOffset: 1,
        endOffset: Math.max(lineText.replace(/\r$/, "").length + 1, 1),
      },
    });
  }
  if (excluded > 0) {
    log(`static: ${excluded} tool findings dropped, category excluded by config (${[...excludedCats].join(", ")})`);
  }
  return {
    findings,
    triaged,
    dropped,
    excluded,
    ...(error === undefined ? {} : { error }),
    ...(raw === undefined ? {} : { raw }),
  };
}

// What each tool's own taxonomy says, where it says anything. Read before the message
// heuristics below, and only from fields the tool defines — a rule id's first letter is not
// one of them.
const PMD_RULESETS: Record<string, string> = {
  Security: "security",
  Multithreading: "concurrency",
  Performance: "performance",
};
const SPOTBUGS_CATEGORIES: Record<string, string> = {
  SECURITY: "security",
  MALICIOUS_CODE: "security",
  MT_CORRECTNESS: "concurrency",
  PERFORMANCE: "performance",
  CORRECTNESS: "correctness",
};
const TOOL_CATEGORY: Record<string, (f: ToolFinding) => string | undefined> = {
  bandit: () => "security",
  mypy: () => "correctness",
  tsc: () => "correctness",
  // flake8-bandit's rules are S followed by digits (S105, S608).
  ruff: (f) => (/^S\d/.test(f.ruleId) ? "security" : undefined),
  // Security plugins namespace their rules; eslint's core rules have no such prefix.
  eslint: (f) => (/^(security|security-node|no-unsanitized|@microsoft\/sdl)\//.test(f.ruleId) ? "security" : undefined),
  pmd: (f) => PMD_RULESETS[f.group ?? ""],
  spotbugs: (f) => SPOTBUGS_CATEGORIES[f.group ?? ""],
};

/**
 * Maps a tool rule to a review category so tool findings sit in the same taxonomy as model
 * findings and dedupe against them. Exported for the selftest.
 *
 * Per tool, from the tool's own classification, and only then from the message. It used to
 * file every rule whose upper-cased id started with "S" under security, for every tool —
 * meant for ruff's flake8-bandit rules, it also caught ruff's flake8-simplify (SIM102),
 * eslint's `semi` and `strict`, PMD's SimplifyBooleanReturns and SpotBugs' SE_BAD_FIELD:
 * style advice labelled as the category a reviewer is taught to treat as blocking.
 */
export function categoryForRule(f: ToolFinding): string {
  const own = TOOL_CATEGORY[f.tool]?.(f);
  if (own) return own;
  const msg = f.message.toLowerCase();
  if (/injection|xss|csrf|secret|password|crypto/.test(msg)) return "security";
  if (/thread|concurren|synchroniz|atomic|race/.test(msg)) return "concurrency";
  if (/close|leak|resource|stream/.test(msg)) return "reliability";
  if (/performance|inefficient|complexity/.test(msg)) return "performance";
  return "maintainability";
}
