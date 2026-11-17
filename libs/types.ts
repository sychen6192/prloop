// Shared types (SSOT: all other modules import from here).
import type { Severity } from "./taxonomy";

// --- Azure DevOps intake ---

export interface PrRef {
  // Collection base URL, derived from the PR URL itself. Carries the scheme, host and any
  // on-prem virtual directory / collection path, so REST paths never have to be rebuilt
  // from a configured host.
  baseUrl: string;
  // Collection (or org) name. Display only — routing uses baseUrl.
  org: string;
  project: string;
  repoId: string;
  prId: number;
}

export interface PrInfo {
  title: string;
  description: string;
  sourceBranch: string;
  targetBranch: string;
  createdBy: string;
  status: string;
}

export interface Iteration {
  id: number;
  sourceRefCommit: string;
  targetRefCommit: string;
  commonRefCommit: string;
  createdDate: string;
}

export type ChangeType = "add" | "edit" | "delete" | "rename" | "other";

// One entry from .../iterations/{id}/changes. objectId/originalObjectId are the blob
// SHAs we fetch raw bytes by — never read files from a local checkout (CRLF/BOM drift).
export interface ChangeEntry {
  // Repo-relative path with leading slash, as ADO returns it.
  path: string;
  originalPath?: string;
  changeType: ChangeType;
  // Right side (source branch) blob SHA. Absent for deletes.
  objectId?: string;
  // Left side (target/base) blob SHA. Absent for adds.
  originalObjectId?: string;
  // Must be echoed back in pullRequestThreadContext for threads to track across iterations.
  changeTrackingId?: number;
  isFolder?: boolean;
}

// --- Local diff (we compute hunks ourselves; ADO only gives us blob SHAs) ---

export interface Hunk {
  // 1-based, inclusive. Right-side (new file) line span.
  rightStart: number;
  rightCount: number;
  // 1-based, inclusive. Left-side (old file) line span.
  leftStart: number;
  leftCount: number;
  // Rendered unified-diff body for this hunk (with +/-/space prefixes).
  body: string;
}

export interface FileDiff {
  // Canonical: no leading slash, forward separators. Both intakes guarantee it at
  // construction (libs/fileindex.ts normalizePath owns the rule); provider shapes are
  // translated at the provider edges (e.g. ADO threads re-add the slash on write).
  path: string;
  originalPath?: string;
  changeType: ChangeType;
  hunks: Hunk[];
  // Raw right-side content split into lines (index 0 = line 1). The anchoring SSOT.
  rightLines: string[];
  leftLines: string[];
  // Line numbers this PR touched, per side: right = added or modified, left = removed.
  // Findings should land on one of these; anything outside is likely the model drifting
  // into untouched code. Both sides are carried because anchoring needs the same evidence
  // whichever side a quote is on — while only the right set reached this type, left-side
  // quotes got weaker disambiguation and no first-line recovery, purely for want of a field
  // libs/diff.ts had already computed.
  changedRightLines: Set<number>;
  changedLeftLines: Set<number>;
  binary: boolean;
  truncated: boolean;
  language: string;
}

// --- Requirement axis ---

export interface WorkItem {
  id: number;
  title: string;
  type: string;
  state: string;
  description: string;
  // Plain text, flattened from the field's HTML.
  acceptanceCriteria: string;
  // Which field the spec above came from. A Bug's ReproSteps are read into
  // acceptanceCriteria (that is where a Bug states what it wants), but they are steps that
  // reproduce a defect, not criteria to implement — judging a fix diff against them as if
  // they were acceptance criteria generates "missing" for every step. The prompt asks the
  // different question when this says repro-steps (ado/workitems.ts sets it).
  specSource: "acceptance-criteria" | "description" | "repro-steps";
  url: string;
  parentId?: number;
}

// Verdicts name the *way* a requirement failed, not how much of it was done. "60% covered"
// tells a developer nothing; "you solved the wrong problem" tells them what to do.
// "not-this-pr" is the answer to the axis's structural false-accusation generator: a work
// item's criteria are routinely delivered across several PRs, and a parent PBI's criteria
// are pulled into a child task's PR wholesale — so "missing" was the guaranteed verdict on
// criteria this PR never set out to deliver, and the axis accused the author of not doing
// work that was never theirs. It is scope information, not a failure: excluded from the
// unmet count (gates/requirement.ts) and from exit code 2.
export const REQ_VERDICTS = [
  "satisfied",
  "missing",
  "partial",
  "misunderstood",
  "not-this-pr",
  "not-verifiable",
] as const;
export type ReqVerdict = (typeof REQ_VERDICTS)[number];

export interface CriterionCheck {
  workItemId: number;
  // The pipeline's stable criterion id (libs/criteria.ts), when this check came from a
  // listed criterion. The dispute pass addresses accusations by id, so it must survive
  // resolveJudgments; absent only on checks built by hand (fixtures).
  id?: string;
  criterion: string;
  verdict: ReqVerdict;
  note: string;
  // Evidence in the diff, same quote contract as code findings.
  quote?: string;
  file?: string;
}

// Scope creep: present in the diff, asked for by nothing.
export interface ExtraChange {
  claim: string;
  file: string;
  quote?: string;
}

export interface RequirementResult {
  workItems: WorkItem[];
  criteria: CriterionCheck[];
  extras: ExtraChange[];
  // Set when the axis could not run (no linked work item, no criteria, model failure).
  skipped?: string;
  error?: string;
}

// --- Findings (produced by finders, consumed by aggregate/publish) ---

// What the model is allowed to emit. Deliberately has NO line number field:
// line numbers are the pipeline's job (PROPOSAL §9.8).
export interface RawFinding {
  category: string;
  severity: Severity;
  confidence: number;
  file: string;
  quote: string;
  context_before?: string;
  context_after?: string;
  side?: "right" | "left";
  claim: string;
  evidence?: string;
  suggested_fix?: string;
  // The checkable basis for a judgment-call finding: the named smell or the project rule it
  // invokes. Structural teeth for the rules' citation contract — a maintainability finding
  // that cites nothing is capped to low severity at validation (gates/finder.ts).
  cites?: string;
  // A claim that code can settle, and what it is about: "X is never used" names X. Checked
  // before the skeptic (gates/claims.ts); a lookup that contradicts it drops the finding.
  claim_kind?: ClaimKind;
  claim_subject?: string;
}

// The claims a lookup can settle — Kodus's claimKind. "X is never used" when a file the
// model was not shown uses X is the commonest hallucination of a reviewer that sees a diff.
export const CLAIM_KINDS = ["unused", "undefined", "missing-file", "duplicate"] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];

// One finder's whole answer (gates/finder.ts produces it; aggregation, replay and the run's
// artifacts read it).
export interface FinderOutput {
  model: string;
  findings: RawFinding[];
  error?: string;
  rejected: number;
  raw: string;
  // This finder's file-order seed and the exact prompt it received (the orchestrator saves
  // both): every finder reads the files in its own order, so the shared finder-prompt.md
  // — finder 0's — cannot explain what finder 2 saw. Absent on outputs built offline.
  seed?: number;
  prompt?: string;
  // What THIS finder was not shown, and which ceiling cut it off. Per finder for the same
  // reason seed and prompt are: the diff is budgeted against the model's own context window
  // (PRR_CONTEXT_TOKENS_BY_MODEL) and its own system prompt, so a heterogeneous fleet does
  // not see the same files. Absent on outputs built offline.
  omitted?: string[];
  bound?: "chars" | "tokens";
  // How many requests this one opinion took (PRR_FINDER_MAX_CHUNKS). Absent, or 1, for the
  // ordinary case where the whole diff fit in a single call.
  chunks?: number;
}

// --- Adversarial verification ---

// A skeptic's answer has three shapes, not two. "I checked it and found no grounds to
// refute it" and "I could not check this from what you showed me" used to collapse into
// the same `refuted: false`, and downstream read both as an active clearing — which
// published single-source findings on the strength of a verifier that never saw the code
// the claim was about (another file, a caller, a line this PR deleted).
export const SKEPTIC_VERDICTS = ["refuted", "holds", "insufficient-context"] as const;
export type SkepticVerdictKind = (typeof SKEPTIC_VERDICTS)[number];

export type AnchorFailure =
  | "quote-not-found"
  | "quote-ambiguous"
  | "file-not-in-diff"
  // The cited path matched MORE than one changed file — distinct from not-in-diff, whose
  // label ("file not in this change") would be actively false here.
  | "file-ambiguous"
  | "outside-changed-lines";

export interface Anchor {
  side: "right" | "left";
  // 1-based, inclusive.
  startLine: number;
  endLine: number;
  // Character offset of the last line's end; ADO wants 1-based-ish offsets (see PROPOSAL §5.1).
  startOffset: number;
  endOffset: number;
}

// A finding after anchoring. Either it has an anchor (postable inline) or a reason why not
// (degraded into the summary comment) — never a guessed line number.
export interface AnchoredFinding extends RawFinding {
  // Which model produced it (M3: how many independently did).
  sources: string[];
  // Models whose finding shared these lines but made a DIFFERENT claim (findingsAgree in
  // gates/aggregate.ts). Kept apart from `sources` so the summary can say the line was
  // busy without the consensus gate reading "someone else said something here" as
  // "someone else found this bug".
  overlapping?: string[];
  // Static-tool findings only: the tier of the tool that produced it. Decides whether a
  // merge may raise a model finding's severity (mergeInto) — a triage-tier tool rating an
  // error-level lint rule "high" is a policy, not a measurement of impact.
  tier?: "fact" | "triage";
  // Static-tool findings only: `tool:ruleId`. Structured so calibrate can report how often a
  // rule's comments were acted on — "ruff:SIM102 is ignored everywhere" is only a finding if
  // the rule is a field and not a phrase inside the evidence text.
  rule?: string;
  anchor?: Anchor;
  anchorFailure?: AnchorFailure;
  // Stable identity across pushes, for dedup against already-posted threads.
  fingerprint: string;
  changeTrackingId?: number;
  // Adversarial verification results (M3); undefined when the skeptic stage didn't run.
  // skepticVerdicts counts CLEARINGS ("holds") only — a verifier that could not check the
  // claim is not corroboration, and counting it as one is how single-source findings got
  // published unverified.
  skepticVerdicts?: number;
  skepticRefuted?: number;
  // Verifiers that answered "insufficient-context": they neither killed nor cleared it.
  skepticUnchecked?: number;
  // Every verifier shared a model family with a finder. The clearing still counts (fail
  // open: refusing it would delete findings on a single-family deployment, which is most
  // of them), but the reader is told the check was weaker than it looks.
  skepticSameFamily?: boolean;
  // Model findings only, set when they are anchored. The anchored lines touch nothing this
  // change added or removed: finalize files the finding as pre-existing rather than posting it
  // on a line the author did not write.
  untouched?: boolean;
  // Incremental runs only, for a finding filed as pre-existing: true when an earlier push of
  // this pull request wrote those lines (a finding the earlier review missed), false when they
  // predate the pull request, absent when the whole PR's diff could not be read.
  earlierPush?: boolean;
  // Model findings only: the suppression marker on or just above the anchored lines, by name
  // (`# noqa`, `eslint-disable`, libs/suppression.ts) — a check the author already silenced.
  silencedBy?: string;
  // Set by the fix check (gates/static.ts checkFixes): the fact-tier tool its suggested fix
  // typechecked with, or — the fix removed — what the fix broke.
  fixCheckedBy?: string;
  fixDropped?: string;
  // Why this finding did not reach an inline comment, when it didn't.
  suppressedBy?: "severity" | "cap" | "no-corroboration" | "dismissed" | "pre-existing" | "silenced";
}

// One verifier's answer to one finding (gates/skeptic.ts), and what the verifiers made of it.
export interface Verdict {
  // Three answers, not two: only "refuted" kills, only "holds" clears, and
  // "insufficient-context" does neither. See SKEPTIC_VERDICTS.
  verdict: SkepticVerdictKind;
  reason: string;
  // The line(s) the refutation rests on, as the model copied them. Kept so a refutation
  // that killed a real finding can be argued with against the code it cited.
  evidenceQuote?: string;
  confidence: number;
  suggestedSeverity?: Severity;
  model: string;
  error?: string;
  // Set when a "refuted" answer was downgraded to insufficient-context, and why. Saved
  // into skeptic.json: a verifier that tries to kill findings without evidence is a
  // configuration problem, and it is invisible if the downgrade leaves no trace.
  downgraded?: string;
  // This verifier shares a model family with a configured finder, so it shares its blind
  // spots. The verdict still counts (fail open), but it is weaker than it looks.
  sameFamily?: boolean;
  // What the verifier actually said. Saved into skeptic.json, because a refutation that
  // killed a real finding — or an "unparseable verdict" — cannot be argued with from a
  // parsed verdict alone.
  raw?: string;
  // This is a second reading: the first answered "insufficient-context" and was asked again
  // with looked-up code (gates/lookup.ts). The names searched, the files the context came
  // from, and what the first answer said it was missing.
  secondLook?: { names: string[]; files: number; first: string };
}

export interface SkepticOutcome {
  finding: AnchoredFinding;
  verdicts: Verdict[];
  // Majority of answering skeptics refuted it.
  killed: boolean;
  // What the skeptics were shown — the audit trail for debugging a wrong refutation.
  prompt?: string;
  // The second reading's prompt, when any verifier was asked again with looked-up code.
  lookupPrompt?: string;
}

// --- What the code axis hands to publishing ---

export interface AggregateResult {
  // Findings that anchored cleanly and passed the severity/cap filters — these get inline threads.
  inline: AnchoredFinding[];
  // Anchored but filtered out by severity or the comment cap; listed in the summary.
  belowBar: AnchoredFinding[];
  // Could not be anchored. Reported in the summary with the reason, never guessed inline.
  degraded: AnchoredFinding[];
  stats: {
    raw: number;
    afterDedupe: number;
    anchored: number;
    // Findings left after adversarial verification AND tool-finding merges — can exceed
    // `anchored` when static analysis contributed findings, so `anchored - survived` is
    // NOT the refutation count; use `refuted`.
    survived: number;
    // Findings the skeptic majority refuted (set by the orchestrator, which owns the
    // skeptic outcomes; 0 when verification didn't run).
    refuted: number;
    inline: number;
    byFailure: Record<string, number>;
    // Dropped before anchoring because their category is in PRR_EXCLUDE_CATEGORIES.
    excluded: number;
    // Suppressed because they match a finding a human previously dismissed.
    dismissed: number;
  };
}

/**
 * What the static-analysis tools established this run: the files each one analysed after
 * running cleanly, and the fingerprints of everything they reported on them, before any
 * filter. The only grounds on which a tool's comment is closed.
 */
export interface ToolEvidence {
  analysed: Readonly<Record<string, readonly string[]>>;
  reported: readonly string[];
}

// --- Model runner (the interface that keeps the core free of SDK imports) ---

/**
 * One model call. Two adapters satisfy it — models/runner.ts over HTTP and
 * models/opencode.ts over a CLI — and what an adapter cannot honour it must SAY, not
 * quietly drop: the fields below were typed as promises and treated by one adapter as
 * advisory, so PRR_SKEPTIC_MAX_TOKENS and the requirement axis's temperature: 0 configured
 * nothing under PRR_RUNNER=opencode while the type said they did.
 */
export interface ChatRequest {
  model: string;
  system: string;
  user: string;
  // JSON Schema. Enforced at the engine layer by backends with guided decoding; inlined
  // into the prompt as text everywhere else (models/schemas.ts, inlineSchema).
  schema?: object;
  schemaName?: string;
  // Honoured by the HTTP runner. The opencode CLI takes no sampling or output-length
  // arguments, so that adapter warns once per process instead of pretending.
  temperature?: number;
  maxTokens?: number;
  // Per-call timeout, honoured by both adapters. Defaults to PRR_LLM_TIMEOUT_MS
  // (PRR_AGENT_TIMEOUT_MS on the opencode path); the skeptic overrides it because verifying
  // one finding against 25 lines is nothing like reading a whole diff.
  timeoutMs?: number;
}

export interface ChatResponse {
  text: string;
  model: string;
  promptTokens?: number;
  completionTokens?: number;
  // Set when the call failed after retries. `text` is usually empty, but a call that died
  // mid-output (a truncated completion, a timed-out CLI run) keeps what arrived so the
  // artifacts show it — the pair is still a failure, never an answer to parse.
  error?: string;
  // What kind of failure `error` is. Retries, streaming fallback and truncation salvage decide
  // on this, never on the message's wording, which is written for people and changes.
  errorKind?: ModelErrorKind;
  // The HTTP status of an "http" failure.
  status?: number;
  // What the endpoint's `Retry-After` asked for on a 429/503, in ms. The retry layer waits
  // at least this long: without it the backoff guesses, and usually retries straight back
  // into the window the endpoint just told us was closed.
  retryAfterMs?: number;
}

/**
 * Why a model call failed. Four of them are the model's answer being unusable — the same
 * question would get the same answer, so they are never retried: truncated (cut at the token
 * limit), reasoning-only (the budget went on thinking), empty, and not-json (a body that is not
 * JSON at all). "http" is retried unless it is a 4xx other than 408 and 429: those are the
 * request being refused. Everything else — the connection, the deadline, a stream that went silent or
 * was cut, an error the API reported in-band, a CLI that could not start or died — may well
 * succeed on a second attempt.
 */
export type ModelErrorKind =
  | "truncated"
  | "reasoning-only"
  | "empty"
  | "not-json"
  | "http"
  | "api"
  | "transport"
  | "timeout"
  | "stalled"
  | "stream-cut"
  | "process";

/** A failure as the runner reports it: what happened, for people, and its kind, for code. */
export interface ModelFailure {
  message: string;
  kind: ModelErrorKind;
}

/** What a runner's calls cost: one logical call each, every attempt's usage added up. */
export interface TokenTotals {
  calls: number;
  promptTokens: number;
  completionTokens: number;
}

export interface ModelRunner {
  chat(req: ChatRequest): Promise<ChatResponse>;
  /**
   * Everything this runner's calls have cost so far. The runner a review is given is that
   * review's, so these are the run's totals; a test double may leave it out, and counts as
   * having spent nothing.
   */
  tokens?(): TokenTotals;
}
