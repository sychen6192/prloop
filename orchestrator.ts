// The single deterministic control flow. Models are consulted at five fixed points — finder
// fan-out, requirement axis, the requirement axis's dispute pass over its own accusations,
// the skeptic, and static-analysis triage — and at every one of them a model answers a
// question and returns. It never chooses the next step: what to review, which stages run,
// where a finding lives and what gets posted are decided by code here (design principle: the
// loop never hands control to a model). Adding a sixth call site is fine; adding one whose
// answer selects the next action is not.
import {
  LEARN_FROM_DISMISSALS,
  SAVE_REPLAY,
  SKIP_REQUIREMENT,
  SKIP_STATIC,
  FIX_CHECKS,
  RISK_TIERS,
  STATIC_BASELINE,
  STRICT_COVERAGE,
  WORKTREE_REPO,
  excludedCategories,
  isDryRun,
} from "./config";
import { describeTier, runTier, type RiskTier } from "./libs/tier";
import type { ReviewContext } from "./libs/context";
import type { ConventionDoc } from "./libs/conventions";
import { FileIndex } from "./libs/fileindex";
import type { ReviewHost } from "./libs/host";
import { renderConventions } from "./libs/conventions";
import { anchorAndDedupe, emptyAggregate, finalizeCodeAxis, markEarlierPushes, partitionCandidates } from "./gates/aggregate";
import { runFinders } from "./gates/finder";
import { checkClaims, contradictionOutcome } from "./gates/claims";
import { runRequirementGate, toRequirementFindings } from "./gates/requirement";
import { applyVerdicts, runSkeptic } from "./gates/skeptic";
import { runStaticGate, skippedStatic, type StaticResult } from "./gates/static";
import { triageAndConvert } from "./gates/triage";
import { checkFixes } from "./gates/fixcheck";
import { isWorktreeFailure, prepareWorktree, type PreparedWorktree } from "./git/worktree";
import { createRunDir, createSkipDir, type RunDir } from "./libs/artifacts";
import { configSnapshot } from "./libs/configreport";
import { runStamp } from "./libs/stamp";
import { toReplayBundle } from "./gates/replay";
import { tokensOf } from "./models/runner";
import { dismissedCategoryHints, loadDismissals } from "./libs/learnings";
import { banner, log } from "./libs/log";
import type { AggregateResult, AnchoredFinding, ModelRunner, RequirementResult, SkepticOutcome, TokenTotals } from "./libs/types";
import { harvestClosedThreads, postedFingerprintsOnPr, publish, type PublishResult } from "./publish/publish";
import type { LeaseHandle } from "./publish/lease";
import { renderReviewHtml } from "./publish/reviewhtml";
import { outcomeOf } from "./publish/status";

export interface ReviewRunOptions {
  /**
   * The pull request, and everything the review reads from or writes to the service hosting
   * it (libs/host.ts). ado/host.ts for a pull request, git/host.ts for a local branch, an
   * in-memory one in a test: nothing below reaches Azure DevOps any other way.
   */
  host: ReviewHost;
  runner: ModelRunner;
  compareTo: number;
  /** The run lease loop.ts took for this review, which publish() checks before writing. */
  lease?: LeaseHandle;
  /**
   * A repository holding the commit under review, for a skeptic's second reading to
   * `git grep` (gates/lookup.ts). Defaults to PRR_WORKTREE_REPO, which the static gate has
   * already fetched the commit into; a local review passes its own repository.
   */
  searchRepo?: string;
}

export interface ReviewRunResult {
  ctx: ReviewContext;
  agg: AggregateResult;
  req?: RequirementResult;
  reqFindings: AnchoredFinding[];
  publishResult?: PublishResult;
  runDir: string;
  durationSec: number;
  /**
   * Stages that failed outright. A crashed gate must not be reported as a clean gate:
   * without this, a requirement axis that died and a requirement axis that passed produce
   * the same exit code, and a CI check goes green on an unverified PR.
   */
  incomplete: string[];
  /**
   * Why this run did no review at all, e.g. "the pull request is completed". Named
   * skippedReason rather than skipped because three neighbours already own that word and
   * mean different things by it: ReviewContext.skipped is a list of files intake did not
   * fetch, RequirementResult.skipped is a stage's reason string, StaticResult has both.
   */
  skippedReason?: string;
  /** Wall time per stage, in ms (runReview's `timed`); stages that run side by side overlap. */
  timings?: Record<string, number>;
}

/**
 * Coverage gaps that make a review incomplete (PRR_STRICT_COVERAGE). Exported for the
 * selftest.
 *
 * A file NO finder saw was not reviewed, whatever the finders said about the rest: left out
 * of every finder's context because the diff ran past PRR_MAX_DIFF_CHARS or past the
 * models' context windows, or skipped by intake as too large to fetch. Both were logged and
 * named in the summary, and the run still exited 0 — a green check over a PR whose largest
 * file nobody read. Binary files are not counted: nothing in them is reviewable, so their
 * absence hides nothing. A file some finders saw and others did not is not a gap — it was
 * reviewed, by fewer opinions; runFinders logs that separately.
 */
export function coverageGaps(
  omitted: string[],
  skipped: Array<{ path: string; reason: string }>,
  strict: boolean,
  // Which ceiling cut the finders' diffs off (FinderOutput.bound). The reason used to name
  // PRR_MAX_DIFF_CHARS whichever it was, and it is the status headline: an operator whose
  // model's context window was the bound raised a setting that was not the one in the way.
  bounds: ReadonlySet<"chars" | "tokens"> = new Set(),
): string[] {
  if (!strict) return [];
  const out: string[] = [];
  if (omitted.length > 0) {
    const ceiling = !bounds.has("tokens")
      ? "PRR_MAX_DIFF_CHARS"
      : bounds.has("chars")
        ? "PRR_MAX_DIFF_CHARS or the model's context window, PRR_CONTEXT_TOKENS"
        : "the model's context window, PRR_CONTEXT_TOKENS";
    out.push(`${omitted.length} files omitted from the finder context (diff over ${ceiling})`);
  }
  const tooLarge = skipped.filter((s) => s.reason === "too large").length;
  if (tooLarge > 0) out.push(`${tooLarge} files skipped by intake as too large`);
  return out;
}

/**
 * The process exit status a finished review earns. Exported for the selftest, and extracted
 * from loop.ts's main() for the same reason coverageGaps is here: importing loop.ts runs the
 * CLI, so the one line CI actually acts on could not be asserted at all.
 *
 * Either axis can fail the run — an unimplemented requirement is as blocking as a bug — and
 * a stage that crashed must not exit 0: "nothing blocking was found" and "the check that
 * would have found it never ran" are different facts, and only one of them justifies a green
 * gate. Blocking findings win over incompleteness when both are true: 2 is the stronger
 * statement, and the incomplete stages are named in the log either way.
 */
export function exitCodeFor(result: Pick<ReviewRunResult, "agg" | "req" | "incomplete">): 0 | 2 | 3 {
  // Delegated rather than duplicated: publish() decides the branch-policy status from the
  // same function over the same list, so the two cannot say different things about one run.
  // They used to, and a merge policy can only see the status.
  return outcomeOf(result.req, result.agg.inline, result.incomplete, 0).exitCode;
}

/**
 * A tick over a pull request nothing can be written to: harvest what humans did, record why
 * the tick did nothing, spend no model call.
 *
 * It does not return bare, and the reads-only pass is the reason. listThreads is a GET and
 * works fine on a merged PR, and the window right after a merge is exactly when people go
 * through a bot's comments in bulk — dismissing the ones they disagreed with, marking the
 * ones they fixed. Returning early without reading them would quietly delete the richest
 * source the suppression feature has (PROPOSAL §10 makes that store the basis of the whole
 * thing), and unlike the thread writes it is not something ADO was refusing anyway.
 */
async function skipTerminalPr(
  host: ReviewHost,
  ctx: ReviewContext,
  reason: string,
  started: number,
): Promise<ReviewRunResult> {
  log(`${reason} — no review will be posted, so none is computed`);
  const { ref } = host;
  const run = createSkipDir(ref);
  const harvest = await harvestClosedThreads(host).catch((e): { dismissals: number; outcomes: number } => {
    // Best effort by design: a tick that could not read a merged PR has still correctly done
    // nothing, and turning that into a failure would redden a cron over a list of PRs that
    // are all finished.
    log(`[WARN] could not read this PR's comments: ${e instanceof Error ? e.message : String(e)}`);
    return { dismissals: 0, outcomes: 0 };
  });
  const durationSec = Math.round((Date.now() - started) / 1000);
  run.saveJson("skipped.json", { ref, reason, prStatus: ctx.pr.status, iteration: ctx.iteration.id, ...harvest, durationSec });
  if (harvest.dismissals > 0 || harvest.outcomes > 0) {
    log(`Recorded ${harvest.dismissals} dismissals and ${harvest.outcomes} findings the author acted on`);
  }
  return {
    ctx,
    agg: emptyAggregate(),
    req: { workItems: [], criteria: [], extras: [], skipped: reason },
    reqFindings: [],
    runDir: run.dir,
    durationSec,
    // Nothing was left unreviewed that a re-run could fix, so this is a clean exit 0 rather
    // than the exit 3 the failing thread POSTs used to produce on every tick.
    incomplete: [],
    skippedReason: reason,
  };
}

// --- One review -------------------------------------------------------------------------
// runReview is the schedule: which phase starts when, what runs beside what, and what waits
// for what. Every promise is started and every one is awaited there, so the concurrency can
// be read in one place and no phase can reorder it. The phases below it each do one thing,
// take what they need and hand back what they made. There is deliberately no stage interface
// and no context object that phases write their results into: a phase's inputs are its
// parameters and its output is its return value.

type FinderFleet = Awaited<ReturnType<typeof runFinders>>;
type RequirementOutput = Awaited<ReturnType<typeof runRequirementGate>>;
type TriageOutput = Awaited<ReturnType<typeof triageAndConvert>>;
type Timed = <T>(stage: string, work: Promise<T>) => Promise<T>;

/**
 * What every phase of one review works from. Built once, after intake, and never reassigned:
 * a phase reads it and may append to its two lists; everything a phase produces goes back to
 * runReview as a return value.
 */
interface Review {
  readonly opts: ReviewRunOptions;
  readonly host: ReviewHost;
  readonly ctx: ReviewContext;
  /** This run's directory under runs/. */
  readonly run: RunDir;
  // How much review this change gets (PRR_RISK_TIERS): the finders, the verifier rounds and
  // the inline bar, from its size and the paths it touches. Everything configured when off.
  readonly tier: RiskTier;
  // A change with no code in it — docs and config, or only deleted files — still runs, and
  // still publishes: the sticky summary carries the resume point forward and closes threads
  // whose code the push deleted (skipping it wedged `--since auto` on a docs-only push), and
  // the requirement axis does not depend on code at all. Only the code axis stands down.
  readonly noCode: boolean;
  readonly started: number;
  readonly timed: Timed;
  // Stages that threw outright (vs returning their own error fields); reported as
  // incomplete so the run exits 3 instead of pretending the stage passed.
  readonly stageFailures: string[];
  // Kept apart from stageFailures on purpose. Only a stage that PRODUCES the review can
  // hold the `--since auto` resume point (publish/resume.ts watermarkFor), and reading
  // that set back out of stageFailures by matching its strings would quietly enrol the next
  // stage somebody adds to it — including the linters, whose crash is explicitly not a
  // missing review.
  readonly unreviewed: string[];
  // The whole pull request, read at most once and shared. The requirement axis judges
  // against it on an incremental run; the code axis asks it which lines this push left alone
  // an earlier push of the same PR wrote. Blobs are content-addressed and cached, so the read
  // fetches only the files this push did not touch.
  readonly wholePr: () => Promise<ReviewContext>;
}

// Wall time per stage, in ms, for result.json. Stages that run side by side overlap, so
// these do not sum to the run's duration; each says how long its own stage held the run up
// at most, which is the question when a review is slow.
function stageTimer(): { timings: Record<string, number>; timed: Timed } {
  const timings: Record<string, number> = {};
  const timed = async <T>(stage: string, work: Promise<T>): Promise<T> => {
    const t0 = Date.now();
    try {
      return await work;
    } finally {
      timings[stage] = Date.now() - t0;
    }
  };
  return { timings, timed };
}

/** Opens the run's directory and records what the run started from, before any stage can fail. */
async function openReview(opts: ReviewRunOptions, ctx: ReviewContext, started: number, timed: Timed): Promise<Review> {
  const { host } = opts;
  const { ref } = host;
  const run = createRunDir(ref, ctx.iteration.id);
  log(`artifacts: ${run.dir}`);

  // Saved first, before any stage can fail: a run in runs/ is only diagnosable a week later
  // if it recorded the settings it actually ran with — which value won, and whether it came
  // from the shell or the file. Everything else in here records what the models did with it.
  run.saveJson("config.json", configSnapshot());
  // Beside it, what produced the run in a form reports can group by: calibrate and evaluate
  // cannot compare a prompt change against what came before it without knowing which runs
  // used which prompts.
  run.saveJson("stamp.json", await runStamp());

  const tier = runTier(ctx.files);

  run.saveJson("context.json", {
    ref,
    pr: ctx.pr,
    iteration: ctx.iteration,
    compareTo: ctx.compareTo,
    tier,
    files: ctx.files.map((f) => ({
      path: f.path,
      changeType: f.changeType,
      language: f.language,
      hunks: f.hunks.length,
      changedLines: f.changedRightLines.size,
    })),
    skipped: ctx.skipped,
  });

  const noCode = ctx.files.length === 0;
  if (noCode) log("No code in this change — the code axis has nothing to review");
  else if (RISK_TIERS) log(`risk tier: ${describeTier(tier)}`);

  let wholePrRead: Promise<ReviewContext> | undefined;
  const wholePr = () => (wholePrRead ??= host.intake(0, { text: true }));

  return { opts, host, ctx, run, tier, noCode, started, timed, stageFailures: [], unreviewed: [], wholePr };
}

/**
 * Starts the requirement axis and returns without waiting for it.
 *
 * The requirement axis is deliberately NOT part of the barrier the code axis waits at. Its
 * output is only needed at publish time, and the gate is non-fatal by design — so letting it
 * hold the pipeline is all cost and no benefit. On a real run its model call ran 300s past the
 * finders and step 3 sat idle the whole time; with a long timeout that idle window is the
 * full timeout. It runs in the background and is collected just before publishing.
 *
 * And it reads the whole pull request, never just this push. Criteria are met by the PR,
 * and on `--since auto` the context holds only what changed since the last review: judged
 * against that, a criterion delivered two pushes ago came back "missing", the dispute pass
 * saw the same partial diff and could not refute it, and the status failed the PR for work it
 * already contained. So an incremental run reads the PR a second time, whole, through the
 * host's intake again. Blobs are content-addressed and cached, so the second read fetches
 * only the files this push left alone.
 *
 * Whole, and not only its code: a criterion met in a config file or a document is not
 * missing because it is not code. So the read that feeds this axis includes the changed
 * non-code text as well, and costs those files' blob reads — which is why the gate asks
 * for it only once it knows there are criteria to judge.
 */
function startRequirementAxis(review: Review): Promise<RequirementOutput> {
  const { ctx, host, opts, wholePr } = review;
  return (
    SKIP_REQUIREMENT
      ? Promise.resolve<RequirementOutput>({
          result: {
            workItems: [],
            criteria: [],
            extras: [],
            skipped: "requirement check skipped by config",
          },
        })
      : runRequirementGate({
          pr: ctx.pr,
          diff: async () => {
            const whole = await wholePr();
            const files = [...whole.files, ...(whole.textFiles ?? [])];
            return { files, fileIndex: new FileIndex(files) };
          },
          runner: opts.runner,
          requirements: () => host.requirements(),
        })
  ).catch((e): RequirementOutput => {
    const msg = e instanceof Error ? e.message : String(e);
    log(`[FAIL] requirement axis threw: ${msg}`);
    return { result: { workItems: [], criteria: [], extras: [], error: msg } };
  });
}

/**
 * The reviewed repo's own convention docs, so the rules' "repo conventions override the
 * baseline" clause has real text to fire on instead of the model's memory of a file it
 * was never shown. Fetched at the TARGET commit (the base branch as of this iteration),
 * not the source: the source branch is the author's, and a CLAUDE.md edited in the same
 * PR would otherwise steer the review of that very PR. Non-fatal: most repos have none,
 * and a failed fetch costs the finder its context bonus, not the run.
 */
async function readConventions(review: Review): Promise<ConventionDoc[]> {
  const { ctx, host, noCode, timed } = review;
  const conventionDocs =
    ctx.iteration.targetRefCommit && !noCode
      ? await timed("conventions", host.conventions(
          ctx.iteration.targetRefCommit,
          ctx.files.map((f) => f.path),
        )).catch((e): ConventionDoc[] => {
          log(`[WARN] could not fetch repo convention docs: ${e instanceof Error ? e.message : String(e)}`);
          return [];
        })
      : [];
  if (conventionDocs.length > 0) log(`repo conventions: ${conventionDocs.map((d) => d.path).join(", ")}`);
  return conventionDocs;
}

/**
 * Which fingerprints are already on the pull request. A finding an earlier run posted skips
 * the skeptic: publish() will not post it again, and verifying it again was paid for on every
 * re-review of a PR whose threads were already known. Failing to read them costs only that
 * saving: everything is verified, as before.
 */
function readPostedFingerprints(host: ReviewHost): Promise<ReadonlySet<string>> {
  return postedFingerprintsOnPr(host).catch((e): ReadonlySet<string> => {
    log(`[WARN] could not read which findings are already posted, so all of them are verified: ${e instanceof Error ? e.message : String(e)}`);
    return new Set();
  });
}

/** What the static branch leaves: the gate's result, and the head worktree when it was kept. */
interface StaticBranch {
  result: StaticResult;
  worktree?: PreparedWorktree;
}

/**
 * The static branch, whole: the worktree it runs in and then the gate. With
 * PRR_WORKTREE_REPO set, prloop cuts its own worktree detached at this iteration's commit —
 * the only way to be sure the files analysed are the files under review, since a branch
 * checked out by name moves the moment the author pushes again. Its preparation — a fetch
 * and a setup command, up to ten minutes each — used to finish before any finder started;
 * inside this branch it runs beside them. Failing to get a worktree skips the gate with the
 * reason named; it never fails the run, because a missing linter is not a missing review.
 * The head worktree outlives the static branch when the suggested fixes are to be checked
 * in it after the verdicts (PRR_FIX_CHECKS): it is handed back, and removed right after that
 * check, or by loop.ts's fatal path if the run dies first (git/worktree.ts keeps the list).
 */
function runStaticBranch(review: Review): Promise<StaticBranch> {
  const { ctx, host, noCode, timed, stageFailures } = review;
  const { ref } = host;
  const branch = async (): Promise<StaticBranch> => {
    if (SKIP_STATIC) return { result: skippedStatic("static analysis skipped by config") };
    if (noCode) return { result: skippedStatic("no code in this change") };
    let worktree: PreparedWorktree | undefined;
    // PRR_STATIC_BASELINE: a second worktree at the merge base, where the fact tools run
    // again (gates/baseline.ts). Failing to get one costs the comparison, never the gate.
    let baseWorktree: PreparedWorktree | undefined;
    // The worktrees' whole life is this gate. Triage reads its source windows out of the
    // FileIndex (intake's bytes), not off disk, so nothing after this needs the trees — and
    // `finally` means a crashed gate does not leave one behind, which on a cron over a PR
    // list would accumulate every day.
    try {
      if (WORKTREE_REPO) {
        const prepared = await prepareWorktree(WORKTREE_REPO, ctx.iteration.sourceRefCommit, ref.prId).catch(
          (e): { error: string } => ({ error: `worktree preparation failed: ${e instanceof Error ? e.message : String(e)}` }),
        );
        if (isWorktreeFailure(prepared)) {
          log(`[WARN] static: ${prepared.error}`);
          return { result: skippedStatic(prepared.error) };
        }
        worktree = prepared;
        if (STATIC_BASELINE) {
          const mergeBase = ctx.iteration.commonRefCommit;
          const base = mergeBase
            ? await prepareWorktree(WORKTREE_REPO, mergeBase, ref.prId).catch(
                (e): { error: string } => ({ error: `${e instanceof Error ? e.message : String(e)}` }),
              )
            : { error: "the iteration names no merge base" };
          if (isWorktreeFailure(base)) log(`[WARN] static baseline: no worktree at the merge base, so nothing is compared: ${base.error}`);
          else baseWorktree = base;
        }
      } else if (STATIC_BASELINE) {
        log(`[WARN] PRR_STATIC_BASELINE needs PRR_WORKTREE_REPO: a merge base cannot be checked out of a checkout prloop does not own`);
      }
      const result = await runStaticGate(ctx.files, ctx.fileIndex, ctx.iteration.sourceRefCommit, worktree?.dir, baseWorktree?.dir);
      if (worktree && FIX_CHECKS > 0) {
        const kept = worktree;
        worktree = undefined;
        return { result, worktree: kept };
      }
      return { result };
    } finally {
      await worktree?.cleanup();
      await baseWorktree?.cleanup();
    }
  };
  return timed("static", branch()).catch((e): StaticBranch => {
    stageFailures.push(`static gate (${e instanceof Error ? e.message : String(e)})`);
    return { result: skippedStatic("crashed") };
  });
}

/** The finder fleet over this push; nothing to read, and so nothing asked, when it holds no code. */
function runFinderFleet(review: Review, conventions: string): Promise<FinderFleet> {
  const { ctx, opts, noCode, tier, timed, stageFailures, unreviewed } = review;
  return timed("finders", noCode
    ? Promise.resolve<FinderFleet>({ outputs: [], prompt: "", omitted: [], rules: [] })
    : runFinders(opts.runner, {
        pr: ctx.pr,
        files: ctx.files,
        iterationId: ctx.iteration.id,
        compareTo: ctx.compareTo,
        conventions,
      }, tier.finders)
  ).catch((e): FinderFleet => {
    const why = `finder stage (${e instanceof Error ? e.message : String(e)})`;
    stageFailures.push(why);
    // Nothing read the diff, so nothing about this push is known.
    unreviewed.push(why);
    return { outputs: [], prompt: "", omitted: [], rules: [] };
  });
}

/** Starts triage of the tool findings and returns without waiting for it. */
function startTriage(review: Review, staticResult: StaticResult): Promise<TriageOutput> {
  const { ctx, opts, timed, stageFailures } = review;
  return timed("triage", triageAndConvert(opts.runner, staticResult, ctx.fileIndex)).catch(
    (e): TriageOutput => {
      stageFailures.push(`triage stage (${e instanceof Error ? e.message : String(e)})`);
      return { findings: [], triaged: 0, dropped: 0, excluded: 0 };
    },
  );
}

function saveFinderArtifacts(run: RunDir, finderOut: FinderFleet): void {
  const { outputs, prompt } = finderOut;
  // finder-prompt.md stays finder 0's prompt, for tooling that reads that name. Every
  // finder reads the files in its own seeded order, so each one's prompt is saved too:
  // a wrong-line or missed finding from finder 2 cannot be debugged against finder 0's.
  run.save("finder-prompt.md", prompt);
  outputs.forEach((o, i) => {
    const tag = `finder-${i}-${o.model.replace(/[^\w.-]/g, "_")}`;
    run.save(`${tag}-raw.txt`, o.raw || `(error: ${o.error ?? "no output"})`);
    if (o.prompt !== undefined) run.save(`${tag}-prompt.md`, o.prompt);
  });
  // The run seed replays the whole fleet (PRR_FINDER_SEED); each finder's own seed is on
  // its entry. Prompts live in their own files above, raw output in *-raw.txt.
  run.saveJson("finder-outputs.json", {
    runSeed: finderOut.seed,
    finders: outputs.map((o) => ({ ...o, raw: undefined, prompt: undefined })),
  });
}

/**
 * Adversarial verification. The finder ran in coverage mode and is expected to
 * over-report; this is the stage that does the killing. A skeptic stage that throws must
 * degrade to "nothing verified" (recorded as incomplete), not abort a run that has
 * already paid for its finder calls.
 */
async function verifyCandidates(review: Review, fresh: AnchoredFinding[]): Promise<SkepticOutcome[]> {
  const { ctx, opts, tier, timed, stageFailures, unreviewed } = review;
  const searchRepo = opts.searchRepo ?? (WORKTREE_REPO || undefined);
  const lookup = {
    files: ctx.files,
    ...(searchRepo && ctx.iteration.sourceRefCommit ? { repo: { dir: searchRepo, commit: ctx.iteration.sourceRefCommit } } : {}),
  };
  // Claims a search can settle are settled first (gates/claims.ts): a finding the code
  // contradicts never costs a verifier call, and its refutation carries the line that proves
  // it. A checker that throws settles nothing — every finding goes on to the skeptic.
  const contradictions = await timed("claims", checkClaims(fresh, ctx.fileIndex, lookup)).catch(() => []);
  const settled = new Set(contradictions.map((c) => c.finding));
  const toVerify = fresh.filter((f) => !settled.has(f));
  return [
    ...(await timed("skeptic", runSkeptic(opts.runner, toVerify, ctx.fileIndex, { lookup, rounds: tier.skepticRounds })).catch(
      (e): SkepticOutcome[] => {
        const why = `skeptic stage (${e instanceof Error ? e.message : String(e)})`;
        stageFailures.push(why);
        // Fails open, so the findings survive — but unverified, which is not the review the
        // run was configured to produce, and a re-run can still produce it.
        unreviewed.push(why);
        return toVerify.map((f) => ({ finding: f, verdicts: [], killed: false }));
      },
    )),
    ...contradictions.map(contradictionOutcome),
  ];
}

function saveVerdicts(run: RunDir, outcomes: SkepticOutcome[]): void {
  run.saveJson(
    "skeptic.json",
    outcomes.map((o) => ({
      file: o.finding.file,
      line: o.finding.anchor?.startLine,
      claim: o.finding.claim,
      killed: o.killed,
      // The finding's identity, so a refuted one can be counted at all. applyVerdicts drops
      // a killed finding before finalize sees it, so it reaches neither `inline`, `belowBar`
      // nor `degraded` in findings.json — it exists only as this row. Without a fingerprint
      // to join on and a category and sources to group by, the skeptic is the pipeline's
      // main precision mechanism and the one stage nothing could measure per finder or per
      // category: scripts/calibrate.ts could only report a kill rate per skeptic MODEL, and
      // its byFinder table counted a finder's killed findings as if they had never existed.
      fingerprint: o.finding.fingerprint,
      category: o.finding.category,
      severity: o.finding.severity,
      confidence: o.finding.confidence,
      sources: o.finding.sources,
      verdicts: o.verdicts,
      // The prompt is the audit trail for a wrong refutation — without it, a killed real
      // finding cannot be debugged.
      prompt: o.prompt,
      ...(o.lookupPrompt === undefined ? {} : { lookupPrompt: o.lookupPrompt }),
    })),
  );
}

/**
 * Tool findings join the code axis after triage. They carry real line numbers, so they
 * skip anchoring, and a deterministic tool counts as its own corroboration.
 */
async function collectTriage(review: Review, triage: Promise<TriageOutput>): Promise<TriageOutput> {
  const { run, stageFailures } = review;
  const toolOut = await triage;
  // A triage model that failed or answered unusably deleted every triage-tier finding; the
  // gate returns that as an error rather than throwing, so it lands here, not in the catch.
  if (toolOut.error) stageFailures.push(`triage stage (${toolOut.error})`);
  // Raw output to its own file, like every other model stage: a triage pass that dropped
  // every tool finding is argued with from what it said, not from the count it produced.
  if (toolOut.raw !== undefined) run.save("triage-raw.txt", toolOut.raw);
  run.saveJson("static-findings.json", { ...toolOut, raw: undefined });
  return toolOut;
}

/**
 * On an incremental run, "lines this push did not touch" are two different things: code an
 * earlier push of this PR wrote — reviewed then, so a finding there now is one that review
 * missed — and code from before the PR. The whole PR's diff tells them apart; a read that
 * fails leaves them undivided, as they were.
 */
async function tellMissedFromPreExisting(review: Review, agg: AggregateResult): Promise<void> {
  const { ctx, wholePr } = review;
  if (ctx.compareTo > 0 && agg.belowBar.some((f) => f.suppressedBy === "pre-existing")) {
    const whole = await wholePr().catch((e) => {
      log(`[WARN] could not read the whole pull request to tell missed findings from pre-existing ones: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    if (whole) markEarlierPushes(agg.belowBar, new FileIndex(whole.files));
  }
}

/**
 * The suggested fixes about to be posted, applied in the worktree and typechecked: one that
 * breaks the build is dropped, and its finding posted without it. Only fixes that would
 * actually be posted — a finding already on the PR is not posted again.
 */
async function checkSuggestedFixes(
  review: Review,
  agg: AggregateResult,
  postedFps: ReadonlySet<string>,
  worktree: PreparedWorktree | undefined,
): Promise<void> {
  const { ctx, timed } = review;
  if (worktree) {
    const worktreeDir = worktree.dir;
    try {
      const checks = await timed(
        "fix checks",
        checkFixes(agg.inline.filter((f) => !postedFps.has(f.fingerprint)), ctx.fileIndex, worktreeDir, FIX_CHECKS),
      ).catch((e): Awaited<ReturnType<typeof checkFixes>> => {
        log(`[WARN] suggested fixes were not checked: ${e instanceof Error ? e.message : String(e)}`);
        return [];
      });
      for (const c of checks) {
        if (c.broke === undefined) {
          c.finding.fixCheckedBy = c.tool;
        } else {
          log(`  suggested fix dropped from ${c.finding.file}:${c.finding.anchor?.startLine} — with it, ${c.tool} reports ${c.broke}`);
          c.finding.fixDropped = `${c.tool}: ${c.broke}`;
          delete c.finding.suggested_fix;
        }
      }
    } finally {
      await worktree.cleanup();
    }
  }
}

/** Collects the requirement axis — everything that could run without it has run. */
async function collectRequirementAxis(review: Review, requirement: Promise<RequirementOutput>): Promise<RequirementResult> {
  const { run, timed } = review;
  const reqOut = await timed("requirement (after the code axis)", requirement);
  const req = reqOut.result;
  if (reqOut.prompt) run.save("requirement-prompt.md", reqOut.prompt);
  if (reqOut.raw) run.save("requirement-raw.txt", reqOut.raw);
  run.saveJson("requirement.json", req);
  return req;
}

/**
 * Everything that makes this review incomplete, in the order it is reported — the first entry
 * is the status description's headline (publish/status.ts).
 *
 * Assembled BEFORE publishing, because the branch-policy status is decided in there and a
 * status that says "no blockers" about a run whose finder fleet died is the one artifact
 * a merge policy can see. publish() appends its own half and hands it back, so the list
 * the status saw and the list the exit code sees are the same list rather than two
 * derivations that have to be kept in step by hand.
 */
function incompleteReasons(
  review: Review,
  req: RequirementResult,
  finderErrors: Array<{ model: string; error: string }>,
  outcomes: SkepticOutcome[],
  omitted: string[],
  bounds: ReadonlySet<"chars" | "tokens">,
): string[] {
  const { ctx, stageFailures } = review;
  const incomplete: string[] = [...stageFailures];
  if (req.error) incomplete.push(`requirement axis (${req.error})`);
  for (const e of finderErrors) incomplete.push(`finder ${e.model} (${e.error})`);
  const deadSkeptics = outcomes.reduce(
    (n, o) => n + (o.verdicts.length > 0 && o.verdicts.every((v) => v.error) ? 1 : 0),
    0,
  );
  if (deadSkeptics > 0) incomplete.push(`${deadSkeptics} findings whose verifier failed`);
  incomplete.push(...coverageGaps(omitted, ctx.skipped, STRICT_COVERAGE, bounds));
  return incomplete;
}

/** What the review found, on disk, before anything is posted. */
function saveReviewArtifacts(
  review: Review,
  found: { agg: AggregateResult; req: RequirementResult; reqFindings: AnchoredFinding[] },
): void {
  const { ctx, run, started } = review;
  const { agg, req, reqFindings } = found;
  run.saveJson("requirement-findings.json", reqFindings);
  // Written here, while ctx.files is still in memory: context.json records per-file hunk and
  // changed-line COUNTS, not the lines, so nothing on disk can reconstruct the diff after the
  // run ends. Through run.save, which is what puts it through redactSecrets.
  run.save(
    "review.html",
    renderReviewHtml({ ctx, agg, reqFindings, req, durationSec: Math.round((Date.now() - started) / 1000), dryRun: isDryRun() }),
  );
  run.saveJson("findings.json", {
    inline: agg.inline,
    belowBar: agg.belowBar,
    degraded: agg.degraded,
    stats: agg.stats,
  });
}

function savePublishArtifact(run: RunDir, publishResult: PublishResult, tokens: TokenTotals): void {
  run.saveJson("publish.json", {
    summaryThreadId: publishResult.summaryThreadId,
    // Absent on a dry run, which decides nothing — the answer to "did this run move the
    // resume point" is then "it never got that far", not "no".
    watermark: publishResult.watermark,
    posted: publishResult.posted.map((f) => ({ fp: f.fingerprint, file: f.file, line: f.anchor?.startLine })),
    alreadyPosted: publishResult.alreadyPosted.map((f) => f.fingerprint),
    failed: publishResult.failed.map((x) => ({ fp: x.finding.fingerprint, error: x.error, status: x.status })),
    resolved: publishResult.resolved,
    dismissals: publishResult.dismissals,
    tokenUsage: tokens,
  });
}

export async function runReview(opts: ReviewRunOptions): Promise<ReviewRunResult> {
  const started = Date.now();
  const { host } = opts;
  const { timings, timed } = stageTimer();

  banner("Step 1/4: fetch PR changes");
  const ctx = await timed("intake", host.intake(opts.compareTo));

  // A merged pull request refuses every write, so a review of one buys nothing and costs
  // everything: the README's cron loop kept paying for the finders, the skeptic and triage on
  // PRs that had merged weeks ago, then watched every createThread fail with "the pull
  // request is completed" and exit 3 — on every tick, for as long as the URL stayed in
  // prs.txt. That also poisoned the exit-3 signal, which is supposed to mean a stage failed.
  //
  // --dry-run still reviews it, and that is the escape hatch rather than a knob: reviewing
  // historical PRs is exactly what PROPOSAL §12's golden set is built from, and a dry run
  // already means "compute everything, write nothing".
  //
  // The honest cost note: intake has already fetched the PR, its iterations and two blobs
  // per changed file by the time we get here. What this saves is the model budget, which is
  // the part that is measured in money. Skipping before the REST spend would need a status
  // probe of its own on the host, and is a different change.
  const terminal = host.terminal(ctx.pr);
  if (terminal && !isDryRun()) {
    return skipTerminalPr(host, ctx, terminal, started);
  }

  const review = await openReview(opts, ctx, started, timed);
  const { run, tier, unreviewed } = review;

  // The two axes run concurrently and blind to each other: neither model sees the other's
  // output, so "the code is clean" can't excuse a missing requirement, or vice versa.
  banner("Step 2/4: static analysis, requirement axis and code axis");

  // Started first and collected last: nothing below waits for it until publishing does.
  const requirement = startRequirementAxis(review);
  const conventionDocs = await readConventions(review);
  const conventions = renderConventions(conventionDocs);
  // Read beside the finders, awaited once there are candidates to compare it with.
  const postedRead = readPostedFingerprints(host);
  const [staticBranch, finderOut] = await Promise.all([runStaticBranch(review), runFinderFleet(review, conventions)]);
  const staticResult = staticBranch.result;

  if (staticResult.skippedReason) log(`Static analysis: ${staticResult.skippedReason}`);
  run.saveJson("static.json", staticResult);

  // Triage needs only the static result and the skeptic only the findings, so they run side
  // by side: triage used to start once the last verdict was in. Collected before finalize.
  const triage = startTriage(review, staticResult);

  const { outputs, omitted, rules } = finderOut;
  saveFinderArtifacts(run, finderOut);

  banner("Step 3/4: anchor, adversarial verification and verdicts");
  const candidates = anchorAndDedupe(outputs, ctx.fileIndex);

  // Learnings: findings a human already dismissed (on this PR or a previous one) skip the
  // skeptic — no verification budget is spent re-litigating a closed decision — and are
  // suppressed by finalize below. Loaded once; also feeds the config hints in the summary.
  const storedDismissals = LEARN_FROM_DISMISSALS ? loadDismissals(host.ref) : [];
  const dismissedFps = new Set(storedDismissals.map((d) => d.fingerprint));
  // And findings an earlier run already posted, which it verified then: publish() will not
  // post them again, so another verdict would change nothing but the bill.
  const postedFps = await postedRead;
  const parts = partitionCandidates(candidates.merged, dismissedFps, postedFps);
  if (parts.knownPosted.length > 0) log(`skeptic: ${parts.knownPosted.length} finding(s) already on the pull request, not verified again`);

  const outcomes = await verifyCandidates(review, parts.fresh);
  const survivors = applyVerdicts(outcomes);
  saveVerdicts(run, outcomes);

  const toolOut = await collectTriage(review, triage);

  const agg = finalizeCodeAxis({
    candidates,
    parts,
    survivors,
    refuted: outcomes.filter((o) => o.killed).length,
    tools: toolOut.findings,
    dismissed: dismissedFps,
    posted: postedFps,
    minSeverity: tier.minSeverity,
  });
  await tellMissedFromPreExisting(review, agg);
  await checkSuggestedFixes(review, agg, postedFps, staticBranch.worktree);

  const req = await collectRequirementAxis(review, requirement);

  // Anchored against THIS push, although the verdicts were reached on the whole PR: an inline
  // comment is a claim about the lines under review, and one on code an earlier push wrote
  // was that push's to make. A verdict whose quote lies outside this push stays in the
  // summary's table, like every other criterion.
  const reqFindings = toRequirementFindings(req, ctx.fileIndex);
  // Attach the tracking id ADO needs for each thread to survive future pushes.
  for (const f of [...agg.inline, ...reqFindings]) {
    f.changeTrackingId = ctx.changeTrackingIds.get(f.file);
  }
  saveReviewArtifacts(review, { agg, req, reqFindings });
  if (SAVE_REPLAY) {
    run.saveJson(
      "replay.json",
      toReplayBundle({ files: ctx.files, outputs, outcomes, tools: toolOut.findings, dismissed: dismissedFps, posted: postedFps }),
    );
  }

  banner("Step 4/4: post comments");
  const durationSec = Math.round((Date.now() - started) / 1000);
  const finderErrors = outputs
    .filter((o) => o.error)
    .map((o) => ({ model: o.model, error: o.error! }));

  // The last two named sources for the watermark decision, both "nobody produced this half
  // of the review". A PARTLY degraded fleet is not here: the finders that answered did read
  // the diff, and holding the resume point because one model out of three timed out would
  // widen every subsequent run's range on a routine failure. Exit 3 already names it.
  if (outputs.length > 0 && finderErrors.length === outputs.length) {
    unreviewed.push(`all ${outputs.length} finders failed`);
  }
  if (req.error) unreviewed.push(`requirement axis (${req.error})`);

  const bounds = new Set(outputs.flatMap((o) => (o.bound ? [o.bound] : [])));
  const incomplete = incompleteReasons(review, req, finderErrors, outcomes, omitted, bounds);

  const publishResult = await timed("publish", publish(
    host,
    { requirement: reqFindings, code: agg.inline },
    {
      ctx,
      agg,
      req,
      finderErrors,
      omittedFiles: omitted,
      appliedRules: rules,
      conventionDocs: conventionDocs.map((d) => d.path),
      ...(RISK_TIERS ? { tier } : {}),
      staticResult,
      dismissalHints: dismissedCategoryHints(storedDismissals, excludedCategories()),
      durationSec,
      runDir: run.dir,
    },
    {
      unreviewed,
      incomplete,
      ...(staticResult.evidence ? { toolEvidence: staticResult.evidence } : {}),
      ...(opts.lease ? { lease: opts.lease } : {}),
    },
  ));
  // The publish-side half, produced once by publish() rather than read back off its result
  // here. Appending after the coverage gaps reorders the list against older runs: when the
  // only two reasons are a coverage gap and a refused comment, the first-named reason — and
  // so the status description's headline — is now the coverage gap.
  incomplete.push(...publishResult.gaps);
  const tokens = tokensOf(opts.runner);
  log(`model usage: ${tokens.calls} calls, ${tokens.promptTokens} in / ${tokens.completionTokens} out tokens`);
  savePublishArtifact(run, publishResult, tokens);

  return { ctx, agg, req, reqFindings, publishResult, runDir: run.dir, durationSec, incomplete, timings };
}
