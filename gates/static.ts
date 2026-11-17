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
  WORKDIR,
} from "../config";
import { severityRank } from "../libs/taxonomy";
import { normalizePath, type FileIndex } from "../libs/fileindex";
import { log, logVerbose } from "../libs/log";
import { commandExists } from "../libs/shell";
import { filesForProfile, selectProfiles } from "../profiles";
import type { ToolFinding, Profile } from "../profiles/types";
import type { FileDiff, ToolEvidence } from "../libs/types";
import { baselineKey, factsAtBase, newAtHead } from "./baseline";
import { projectDirsFor, runTool, type ToolRun } from "./toolrun";
import { bucketWorkdirFile, readLinesOrUndefined } from "./workdir";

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
  evidence?: ToolEvidence;
  // PRR_STATIC_BASELINE: fact-tier findings that are new at the head and NOT on a changed
  // line — in a file the change did not touch, or on an untouched line of one it did. The
  // caller the change broke. Working-directory paths; reported in the summary, never inline.
  broke?: ToolFinding[];
  // What the merge-base comparison covered, when it ran.
  baseline?: { tools: string[]; preExisting: number; skipped: Array<{ tool: string; reason: string }> };
}

/** A tool finding's identity: the tool, the rule, the file and the line's own text — never the message. */
export function toolFingerprint(tool: string, ruleId: string, file: string, lineText: string): string {
  return createHash("sha1").update(`tool ${tool} ${ruleId} ${file} ${lineText.trim()}`).digest("hex").slice(0, 12);
}

const EMPTY: StaticResult = {
  facts: [],
  needsTriage: [],
  suppressedCount: 0,
  ranTools: [],
  skipped: [],
  staleFiles: [],
  unresolved: 0,
};

/** A gate that did not run, and why. The caller's own reasons — skipped by config, no worktree, crashed — use it too. */
export function skippedStatic(skippedReason: string): StaticResult {
  return { ...EMPTY, skippedReason };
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

/** What the working directory turned out to hold, as the gate sorted each changed file. */
interface Checkout {
  /** Files whose content there is not the content under review. */
  stale: string[];
  /** Files that are there at all. */
  analysable: number;
  // Files prloop never read (binary, or past the blob size limit). Counted apart from stale
  // ones so the two are not confused: one is the checkout's problem, the other is not.
  unreadable: number;
  // Files that ARE in the checkout but could not be read there (permissions, an I/O error).
  // A third case again: nothing about the commit is wrong, so this must never feed the
  // stale-checkout verdict.
  unreadableOnDisk: string[];
  // Changed files the profiles cover that the head has, and which of those the workdir lacks.
  // A deleted file is in neither: the head does not have it either, so its absence says
  // nothing about the checkout. Sets, because a file two profiles cover is one file.
  expected: Set<string>;
  absent: Set<string>;
}

/** Whether one changed file can be analysed where it sits; when it cannot, `checkout` learns why. */
function analysableThere(p: string, workdir: string, index: FileIndex, checkout: Checkout): boolean {
  const { stale, unreadableOnDisk, expected, absent } = checkout;
  const abs = path.join(workdir, p);
  const fd = index.exact(p);
  if (fd?.changeType !== "delete") expected.add(p);
  if (!fs.existsSync(abs)) {
    if (fd?.changeType !== "delete") absent.add(p);
    return false;
  }
  checkout.analysable++;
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
      checkout.unreadable++;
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
}

/**
 * Runs one profile's tools over its targets, and says which were skipped and why.
 */
async function runProfileTools(profile: Profile, targets: string[], workdir: string, index: FileIndex): Promise<ToolRun[]> {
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
  return Promise.all(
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
}

/**
 * Why the working directory is not the code under review, when what the gate found there says
 * so outright — or undefined, and the gate goes on with the files it could analyse. Pure.
 */
function wrongCheckout(
  checkout: Checkout,
  workdir: string,
  index: FileIndex,
  sourceCommit: string | undefined,
): { skippedReason: string; staleFiles?: string[] } | undefined {
  const { stale, analysable, unreadable, unreadableOnDisk, expected, absent } = checkout;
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
  return undefined;
}

/**
 * PRR_STATIC_BASELINE: the fact tools ran at the merge base as well, so what the head reports
 * splits three ways — on a changed line and already there (not this change's, not posted), on
 * a changed line and new (a fact, as before), and new somewhere the change did not touch: the
 * caller it broke, named in the summary.
 */
async function compareWithBase(input: {
  profiles: Profile[];
  ranTools: string[];
  files: FileDiff[];
  baseWorkdir: string;
  workdir: string;
  index: FileIndex;
  /** Everything the tools reported at the head, and the fact-tier findings outside the change. */
  all: ToolFinding[];
  outsideFacts: ToolFinding[];
  /** The fact-tier findings on changed lines. */
  facts: ToolFinding[];
}): Promise<{ facts: ToolFinding[]; broke: ToolFinding[]; baseline: NonNullable<StaticResult["baseline"]> }> {
  const { profiles, ranTools, files, baseWorkdir, workdir, index, all, outsideFacts } = input;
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
  const onChanged = new Set(input.facts);
  const alreadyThere = new Set<ToolFinding>();
  const broke: ToolFinding[] = [];
  let preExisting = 0;
  for (const [tool, baseKeys] of base.byTool) {
    const head = [...all.filter((f) => f.tier === "fact" && f.tool === tool), ...outsideFacts.filter((f) => f.tool === tool)].map(
      (f) => ({ f, key: baselineKey(f.tool, f.ruleId, f.file, headLine(f)) }),
    );
    const { fresh, existing } = newAtHead(head, baseKeys);
    for (const x of existing) {
      if (onChanged.has(x.f)) {
        alreadyThere.add(x.f);
        preExisting++;
      }
    }
    for (const x of fresh) if (!onChanged.has(x.f)) broke.push(x.f);
  }
  // An error the merge base already had is not this change's, even on a line it touched.
  const facts = input.facts.filter((f) => !alreadyThere.has(f));
  broke.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const baseline = { tools: [...base.byTool.keys()], preExisting, skipped: base.skipped };
  log(
    `static baseline: ${baseline.tools.join(", ") || "no fact tool"} also ran at the merge base — ` +
      `${preExisting} finding(s) on changed lines already existed there and are not posted; ` +
      `${broke.length} new outside the changed lines, named in the summary` +
      (base.skipped.length > 0 ? `; not compared: ${base.skipped.map((s) => `${s.tool} (${s.reason.slice(0, 120)})`).join("; ")}` : ""),
  );
  return { facts, broke, baseline };
}

function warnAboutCheckout(checkout: Checkout, sourceCommit: string | undefined): void {
  const { stale, unreadable, unreadableOnDisk } = checkout;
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
  const checkout: Checkout = { stale: [], analysable: 0, unreadable: 0, unreadableOnDisk: [], expected: new Set(), absent: new Set() };

  for (const profile of profiles) {
    const targets = filesForProfile(profile, changedPaths).filter((p) => analysableThere(p, workdir, index, checkout));
    if (targets.length === 0) continue;

    const results = await runProfileTools(profile, targets, workdir, index);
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

  const wrong = wrongCheckout(checkout, workdir, index, sourceCommit);
  if (wrong) return { ...EMPTY, ...wrong };

  const { kept, dropped } = filterToChangedLines(all, index);
  let facts = kept.filter((f) => f.tier === "fact");

  let broke: ToolFinding[] | undefined;
  let baseline: StaticResult["baseline"];
  if (baseWorkdir) {
    ({ facts, broke, baseline } = await compareWithBase({ profiles, ranTools, files, baseWorkdir, workdir, index, all, outsideFacts, facts }));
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
  warnAboutCheckout(checkout, sourceCommit);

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
    staleFiles: checkout.stale,
    unresolved,
    evidence: { analysed, reported: [...new Set(reported)] },
    ...(broke === undefined ? {} : { broke }),
    ...(baseline === undefined ? {} : { baseline }),
  };
}
