// Running one static-analysis tool: where it runs, how what it prints becomes findings keyed on
// the diff's own paths, and how a toolchain that is broken is told apart from a clean run.
// The static gate, the merge-base comparison and the fix check all run tools through here.
import * as fs from "node:fs";
import * as path from "node:path";
import {
  STATIC_TIMEOUT_MS,
} from "../config";
import { normalizePath, type FileIndex } from "../libs/fileindex";
import { logVerbose } from "../libs/log";
import { run } from "../libs/shell";
import { parseToolOutput } from "../profiles/parsers";
import type { Profile, ToolFinding, ToolSpec } from "../profiles/types";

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
export async function execTool(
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
export function workdirPath(f: ToolFinding, workdir: string, cwd: string): string | undefined {
  const p = normalizePath(slash(path.relative(workdir, path.resolve(cwd, f.file))));
  return p && !p.startsWith("../") ? p : undefined;
}

export interface ToolRun {
  spec: ToolSpec;
  files: string[];
  findings: ToolFinding[];
  skipped?: string;
  unresolved: number;
  outside: ToolFinding[];
}

export async function runTool(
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
