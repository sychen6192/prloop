// The merge-base comparison (PRR_STATIC_BASELINE): the fact-tier tools run a second time at
// the merge base, and only what is new at the head counts. An error that already existed is not
// this change's, even on a line it touched; a new one elsewhere is the caller the change broke.
import * as fs from "node:fs";
import * as path from "node:path";
import { normalizePath } from "../libs/fileindex";
import { commandExists, run } from "../libs/shell";
import { filesForProfile } from "../profiles";
import type { Profile, ToolSpec } from "../profiles/types";
import type { FileDiff } from "../libs/types";
import { execTool, projectDirsFor, workdirPath } from "./toolrun";
import { readLinesOrUndefined } from "./workdir";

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

/**
 * The fact-tier tools that ran at the head, run again in a worktree at the merge base, keyed
 * as baselineKey keys them. A tool that could not run there is reported and left out: its
 * head findings are then treated exactly as they are without a baseline.
 */
export async function factsAtBase(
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
