// Artifacts: every stage's input and output lands on disk. State lives in files, not in
// model context — that's what makes a run reproducible and auditable after the fact
// (design principle: state in artifacts, not context).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { RUNS_DIR, RUNS_KEEP, RUNS_MAX_AGE_DAYS } from "../config";
import { attachLogSink } from "./log";
import { redactSecrets } from "./redact";
import type { PrRef } from "./types";
import { errorMessage } from "./errors";

export interface RunDir {
  dir: string;
  save(name: string, content: string): void;
  saveJson(name: string, value: unknown): void;
}

// The released version, for result.json. Read once, the same way libs/proxy.ts reads it for
// the User-Agent — kept local rather than imported from there so writing an artifact does
// not pull in the whole proxy/undici stack.
export const PRLOOP_VERSION = (() => {
  try {
    const p = fileURLToPath(new URL("../package.json", import.meta.url));
    return (JSON.parse(fs.readFileSync(p, "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/**
 * Creates `dir` and any missing parents readable by their owner only. Everything under
 * runs/ is either the reviewed source — prompts, diffs, raw model output — or a record of
 * what a team's reviewers rejected, and a default 0755 left all of it readable by every
 * account on a shared build agent. Directories that already exist keep their mode: a
 * deployment that shares runs/ on purpose has chosen that. Windows ignores the mode.
 */
export function mkdirPrivate(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");

// Only these are ever pruned. The learnings store (dismissals.jsonl) lives further up the
// tree in runs/<org>/<project>/<repo>/ and is the one thing here that must survive: it is
// the record of what humans rejected, not an audit trail of one run.
const ITER_PREFIX = "iter-";

export interface RunEntry {
  name: string;
  mtimeMs: number;
}

/**
 * Which iteration directories to delete, newest kept first. Pure so the policy is testable
 * without a disk — the impure half below only reads mtimes and removes what this names.
 *
 * The two rules are independent: a directory goes if it is past the keep count OR older
 * than the age limit. 0 disables a rule rather than making it maximally aggressive; a
 * PRR_RUNS_KEEP=0 that deleted every run (including the one being written) would be the
 * worst possible reading of "keep 0".
 */
export function selectForPruning(
  entries: RunEntry[],
  opts: { keep: number; maxAgeDays: number; now: number },
): string[] {
  const iters = entries
    .filter((e) => e.name.startsWith(ITER_PREFIX))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const doomed = new Set<string>();
  if (opts.keep > 0) for (const e of iters.slice(opts.keep)) doomed.add(e.name);
  if (opts.maxAgeDays > 0) {
    const cutoff = opts.now - opts.maxAgeDays * 24 * 60 * 60 * 1000;
    for (const e of iters) if (e.mtimeMs < cutoff) doomed.add(e.name);
  }
  return iters.filter((e) => doomed.has(e.name)).map((e) => e.name);
}

/**
 * Applies the retention policy to one PR's directory, after the new run's directory exists.
 *
 * Best-effort throughout: a failure to prune is a disk-space problem, never a reason to
 * lose a review that has already paid for its model calls.
 */
function pruneIterations(prDir: string, justCreated: string): void {
  if (RUNS_KEEP <= 0 && RUNS_MAX_AGE_DAYS <= 0) return;
  try {
    const entries: RunEntry[] = [];
    for (const e of fs.readdirSync(prDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      try {
        entries.push({ name: e.name, mtimeMs: fs.statSync(path.join(prDir, e.name)).mtimeMs });
      } catch {
        // Vanished between readdir and stat (a concurrent run pruning the same PR). Not ours.
      }
    }
    const doomed = selectForPruning(entries, {
      keep: RUNS_KEEP,
      maxAgeDays: RUNS_MAX_AGE_DAYS,
      now: Date.now(),
    });
    let removed = 0;
    for (const name of doomed) {
      // Belt and braces: whatever the policy says, never the directory this run is about
      // to write into.
      if (name === justCreated) continue;
      fs.rmSync(path.join(prDir, name), { recursive: true, force: true });
      removed++;
    }
    // Deleting a run's artifacts is data loss, however welcome — say it happened.
    if (removed > 0) {
      console.log(`Pruned ${removed} old run director${removed === 1 ? "y" : "ies"} in ${prDir}`);
    }
  } catch (e) {
    console.error(`[WARN] could not prune old runs in ${prDir}: ${errorMessage(e)}`);
  }
}

// ─── Model call log ──────────────────────────────────────────────────────────
// One line per model ATTEMPT, written by models/runner.ts. It cannot reach a run directory
// directly — createRunner() runs before intake knows which directory this run gets — so the
// runner calls recordCall() unconditionally and this hook decides where it goes. Default:
// nowhere, which is what keeps the runner usable in tests and one-off scripts.

export interface CallRecord {
  ts: string;
  /** Which stage asked: the request's schema name (findings / verdict / triage / …). */
  stage: string;
  model: string;
  /** 0 for the first try, 1+ for retries — a run whose every call retried is a sick endpoint. */
  attempt: number;
  ms: number;
  promptTokens?: number;
  completionTokens?: number;
  error?: string;
}

export type CallSink = (record: CallRecord) => void;

let callSink: CallSink | undefined;

/** Records one model attempt, if anything is listening. A no-op by default. */
export function recordCall(record: CallRecord): void {
  callSink?.(record);
}

export function attachCallSink(fn: CallSink): void {
  callSink = fn;
}

export function detachCallSink(): void {
  callSink = undefined;
}

/** One calls.jsonl line. Pure, and redacted like every other artifact. */
export function formatCallRecord(record: CallRecord): string {
  return redactSecrets(JSON.stringify(record));
}

// ─── Run summary ─────────────────────────────────────────────────────────────

export interface ResultSummaryInput {
  exitCode: number;
  incomplete: readonly string[];
  counts: { raw: number; anchored: number; survived: number; inline: number; degraded: number };
  tokens: { calls: number; promptTokens: number; completionTokens: number };
  durationSec: number;
  /** Wall time per stage, in ms. Stages that run side by side overlap, so they do not sum. */
  timingsMs?: Record<string, number>;
  /**
   * Which pull request, which iteration, which settings. Without it the file could only be
   * identified by the directory path it happens to sit in, so any cross-run reporting — a
   * morning digest over a list of PRs, calibrate joining runs to a repo — had to parse
   * directory names or open context.json and config.json beside it.
   */
  identity?: {
    ref: PrRef;
    iteration?: number;
    compareTo?: number;
    dryRun: boolean;
    /** The id this run used on the PR's lease marker (publish/lease.ts). */
    runId?: string;
    startedAt: string;
    models: { finders: readonly string[]; skeptics: readonly string[]; req?: string; triage?: string };
  };
  /** Why the run died, on a path that reached no verdict at all. */
  fatal?: string;
  /** Why the run reviewed nothing, e.g. a pull request that has already merged. */
  skippedReason?: string;
  /** What produced the run (libs/stamp.ts): commit, and hashes of prompts, rules, fleet, settings. */
  stamp?: unknown;
}

/**
 * What runs/<...>/result.json holds: the whole outcome of a run in one file, so "what did
 * that run actually do" is answerable without replaying the log or opening five artifacts.
 * The exit code is in it because that is the fact CI acted on, and the version because a
 * result from an older prloop must be readable as such. Pure, for the selftest.
 */
export function buildResultSummary(input: ResultSummaryInput): Record<string, unknown> {
  return {
    exitCode: input.exitCode,
    ...(input.fatal === undefined ? {} : { fatal: input.fatal }),
    ...(input.skippedReason === undefined ? {} : { skippedReason: input.skippedReason }),
    ...(input.identity === undefined ? {} : { identity: input.identity }),
    incomplete: [...input.incomplete],
    counts: { ...input.counts },
    tokens: { ...input.tokens },
    durationSec: input.durationSec,
    ...(input.timingsMs === undefined ? {} : { timingsMs: { ...input.timingsMs } }),
    version: PRLOOP_VERSION,
    ...(input.stamp === undefined ? {} : { stamp: input.stamp }),
  };
}

/**
 * A writer for one run directory. Split from createRunDir so the selftest can point it at
 * a temp dir instead of the real runs/ tree.
 *
 * `tee` sends the run's log lines and model-call records into the directory too. Off by
 * default: a caller that merely wants to write a file into an existing run (loop.ts writing
 * result.json at the end) must not re-open the log sink it already has.
 */
export function openRunDir(dir: string, tee = false): RunDir {
  mkdirPrivate(dir);
  // Retention runs here, after the new directory exists, so the run being written is always
  // the newest thing in the PR's directory and can never be the one deleted.
  pruneIterations(path.dirname(dir), path.basename(dir));
  // Best-effort: a full disk or read-only runs/ must not kill a review that has already
  // paid for its model calls — the artifacts are an audit trail, not the product.
  //
  // Redacted on the way out: raw model responses and stage verdicts carry gateway error
  // bodies verbatim, and runs/ is exactly the directory people attach to bug reports.
  const write = (name: string, content: string) => {
    try {
      fs.writeFileSync(path.join(dir, name), redactSecrets(content));
    } catch (e) {
      console.error(`[WARN] could not write artifact ${name}: ${errorMessage(e)}`);
    }
  };
  if (tee) {
    // A log line the terminal scrolled away is gone; runs/ is where a run is diagnosed a
    // week later, and until now it held every artifact EXCEPT the narration tying them
    // together. Appended line by line so a crashed run still has everything up to the crash.
    attachLogSink(appender(path.join(dir, "run.log"), (line) => `${line}\n`));
    attachCallSink(appender(path.join(dir, "calls.jsonl"), (r: CallRecord) => `${formatCallRecord(r)}\n`));
  }
  return {
    dir,
    save(name, content) {
      write(name, content);
    },
    saveJson(name, value) {
      write(name, JSON.stringify(value, (_k, v) => (v instanceof Set ? [...v] : v), 2));
    },
  };
}

/**
 * An append-per-item writer that gives up permanently after the first failure: a read-only
 * runs/ would otherwise print a warning for every log line for the rest of the run, drowning
 * the very output it failed to save.
 */
function appender<T>(file: string, render: (item: T) => string): (item: T) => void {
  let broken = false;
  return (item) => {
    if (broken) return;
    try {
      fs.appendFileSync(file, render(item));
    } catch (e) {
      broken = true;
      console.error(`[WARN] could not write ${path.basename(file)}: ${errorMessage(e)}`);
    }
  };
}

/**
 * Where one repository's runs and stores live: <runs>/<org>/<project>/<repo>. The pull
 * requests' run directories sit under it, and so do dismissals.jsonl and outcomes.jsonl,
 * which each used to build this path for themselves.
 */
export function repoDir(ref: PrRef, root: string = RUNS_DIR): string {
  return path.join(root, safe(ref.org), safe(ref.project), safe(ref.repoId));
}

function prDir(ref: PrRef): string {
  return path.join(repoDir(ref), `pr-${ref.prId}`);
}

/**
 * The directory the run in this process is writing into, once it has one.
 *
 * Module-level because only loop.ts's fatal handler needs it and it needs it from outside
 * the call that failed: a crash inside runReview should leave its result.json NEXT TO the
 * findings and prompts that run produced, not in a directory of its own.
 */
let current: string | undefined;
export const currentRunDir = (): string | undefined => current;

export function createRunDir(ref: PrRef, iterationId: number): RunDir {
  const dir = openRunDir(path.join(prDir(ref), `${ITER_PREFIX}${iterationId}-${timestamp()}`), true);
  current = dir.dir;
  return dir;
}

/**
 * The result.json a child run left behind, found by walking the PR's own directory.
 *
 * `--batch` spawns one child per pull request (batch.ts) and needs to say what each one
 * did. The exit code alone cannot: 0 covers both "clean" and "the PR had already merged", and
 * 3 names no stage. The child knows, and wrote it down — but into one of three directories
 * whose names the parent cannot predict (iter-<n>-<timestamp>, skipped, fatal).
 *
 * `notBefore` is what makes the answer this run's rather than last night's: result.json
 * carries the run's own start time in its identity block, which is exactly the field that
 * makes the file identifiable on its own. A run whose identity is missing or older is
 * ignored, and the caller reports the exit code alone rather than somebody else's summary.
 */
export function latestResult(ref: PrRef, notBefore: number): Record<string, unknown> | undefined {
  const dir = prDir(ref);
  let best: { at: number; value: Record<string, unknown> } | undefined;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    try {
      const raw = fs.readFileSync(path.join(dir, ent.name, "result.json"), "utf8");
      const value = JSON.parse(raw) as Record<string, unknown>;
      const started = (value["identity"] as { startedAt?: string } | undefined)?.startedAt;
      const at = started ? Date.parse(started) : NaN;
      if (!Number.isFinite(at) || at < notBefore) continue;
      if (!best || at > best.at) best = { at, value };
    } catch {
      // A directory with no result.json, or one being written right now. Neither is news.
    }
  }
  return best?.value;
}

/**
 * Where a run that died before it had a run directory records what killed it.
 *
 * One fixed directory per PR, overwritten, for the same two reasons as `skipped/`: a nightly
 * job failing on a revoked PAT would otherwise leave a timestamped directory every night, and
 * if those counted toward PRR_RUNS_KEEP they would evict that PR's last real review — a week
 * of auth failures erasing the review anyone would want to look at. The only question this
 * answers is "why did the last run die", and only the latest answer is the current one.
 */
export function createFatalRunDir(ref: PrRef): RunDir {
  return openRunDir(path.join(prDir(ref), "fatal"), true);
}

/**
 * Where a tick that did no review records why.
 *
 * One fixed directory per PR, overwritten each time, and both halves of that matter. It is
 * not an `iter-` directory, so selectForPruning never counts it — otherwise a daily cron over
 * a PR that has merged would evict the last REAL review inside PRR_RUNS_KEEP ticks, leaving
 * calibrate.ts nothing to join that repo's dismissals against and turning every one of them
 * into an orphan. And it is a fixed name rather than a timestamped one, so a year of daily
 * ticks leaves one small directory instead of three hundred: the only question it has to
 * answer is "why did this PR produce nothing today", and only the latest answer is the
 * current one.
 */
export function createSkipDir(ref: PrRef): RunDir {
  const dir = openRunDir(path.join(prDir(ref), "skipped"), true);
  current = dir.dir;
  return dir;
}

/**
 * Why the runs directory will not outlive this job, when it will not.
 *
 * Dismissal learning (dismissals.jsonl), the outcome ledger calibrate reads and every run's
 * artifacts live under RUNS_DIR, and its default is inside prloop's own checkout — which in a
 * pipeline is the agent's workspace. A hosted agent starts empty every job, a pool of
 * self-hosted ones spreads jobs across machines, and a clean setting wipes it: every
 * reviewer's "won't fix" is forgotten by the next run, silently, and the same comments come
 * back. Said loudly because nothing else would ever say it.
 */
export function runsDirWarning(env: NodeJS.ProcessEnv = process.env, runsDir: string = RUNS_DIR): string | undefined {
  const dir = path.resolve(runsDir);
  // Set on purpose inside a workspace, it is taken to be restored and saved around the job, as
  // examples/azure-pipelines/ does with the Cache task; the default is the case nobody chose.
  const chosen = Boolean(env["PRR_RUNS_DIR"]);
  const inside = (root: string | undefined) =>
    root !== undefined && root !== "" && (dir === path.resolve(root) || dir.startsWith(path.resolve(root) + path.sep));
  const ci = env["TF_BUILD"] ? "Azure Pipelines" : env["GITHUB_ACTIONS"] ? "GitHub Actions" : env["GITLAB_CI"] ? "GitLab CI" : undefined;
  const workspaces = [
    env["AGENT_BUILDDIRECTORY"], env["PIPELINE_WORKSPACE"], env["BUILD_SOURCESDIRECTORY"], env["AGENT_TEMPDIRECTORY"],
    env["GITHUB_WORKSPACE"], env["RUNNER_TEMP"], env["CI_PROJECT_DIR"],
  ];
  const fix =
    "the reviewers' dismissals (dismissals.jsonl), the outcome ledger and the run artifacts are lost with it, " +
    "and dismissed comments come back. Point PRR_RUNS_DIR at persistent storage, or restore and save it " +
    "around the job (examples/azure-pipelines/ caches it)";
  if (ci && !chosen && workspaces.some(inside)) {
    return `the runs directory (${dir}) defaults to prloop's own checkout, inside the ${ci} job's workspace, which does not outlive the job: ${fix}`;
  }
  if (inside(os.tmpdir())) return `PRR_RUNS_DIR (${dir}) is under the temporary directory: ${fix}`;
  return undefined;
}
