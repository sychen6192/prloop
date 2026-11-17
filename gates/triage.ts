// Triage of the static gate's high-false-positive findings: a model judges each one against
// the lines it is about, in batches, and what it confirms joins the code axis already anchored.
// Deliberately fail-closed with no model configured — those findings are dropped, not posted
// unjudged — and a triage model that fails is a failed stage, never a clean one.
import {
  MAX_TRIAGE_ITEMS,
  TRIAGE_CONTEXT_LINES,
  TRIAGE_MODEL,
  excludedCategories,
} from "../config";
import { SEVERITIES, severityRank, type Severity } from "../libs/taxonomy";
import { type FileIndex } from "../libs/fileindex";
import { arrayField, parseJsonObject } from "../libs/json";
import { log, logVerbose } from "../libs/log";
import type { ToolFinding } from "../profiles/types";
import type { AnchoredFinding, ModelRunner } from "../libs/types";
import { TRIAGE_SCHEMA } from "../models/schemas";
import { TRIAGE_SYSTEM, buildTriagePrompt, type TriageItem } from "../prompts/triage";
import { sanitizeToolMessage } from "../prompts/untrusted";
import { categoryForRule } from "../profiles/categories";
import { toolFingerprint, type StaticResult } from "./static";

// Findings per triage call. Not a knob: the number that matters to an operator is the
// ceiling (PRR_MAX_TRIAGE_ITEMS), and this only decides how the ceiling is split so that
// one truncated completion cannot take the whole run's tool findings with it. Ten keeps a
// batch's answer well inside any sane output budget.
const TRIAGE_BATCH_SIZE = 10;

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
/** What triage made of the findings awaiting a verdict. */
interface Judged {
  /** The ones the model kept, in the order they were asked about, each at the severity it left them. */
  kept: ToolFinding[];
  triaged: number;
  dropped: number;
  error?: string;
  raw?: string;
}

/** Asks the triage model about `batch`, a few findings per call, and applies what it answered. */
async function judgeBatches(runner: ModelRunner, model: string, batch: ToolFinding[], index: FileIndex): Promise<Judged> {
  const kept: ToolFinding[] = [];
  let dropped = 0;
  let triaged = 0;
  let error: string | undefined;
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
  const raw = answers.map((r, i) => `${name(i)}${name(i) ? "\n" : ""}${r.text}`).join("\n\n");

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
  return { kept, triaged, dropped, raw, ...(error === undefined ? {} : { error }) };
}

/** Tool findings as the code axis carries them: already anchored, on the line the tool named. */
function toAnchoredFindings(kept: ToolFinding[], index: FileIndex): { findings: AnchoredFinding[]; excluded: number } {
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
  return { findings, excluded };
}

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
  const batch = result.needsTriage.slice(0, MAX_TRIAGE_ITEMS);
  if (batch.length < result.needsTriage.length) {
    log(
      `static triage: ${result.needsTriage.length} awaiting verdict, over the cap — only the first ${batch.length} processed` +
        ` (the rest are not commented; raise PRR_MAX_TRIAGE_ITEMS or tighten the tool rules)`,
    );
  }

  let judged: Judged = { kept: [], triaged: 0, dropped: 0 };
  if (batch.length > 0 && model) {
    judged = await judgeBatches(runner, model, batch, index);
  } else if (batch.length > 0) {
    log(`[WARN] PRR_TRIAGE_MODEL not set; ${batch.length} high-false-positive findings will not be commented`);
    judged.dropped += batch.length;
  }

  const { findings, excluded } = toAnchoredFindings([...result.facts, ...judged.kept], index);
  return {
    findings,
    triaged: judged.triaged,
    dropped: judged.dropped,
    excluded,
    ...(judged.error === undefined ? {} : { error: judged.error }),
    ...(judged.raw === undefined ? {} : { raw: judged.raw }),
  };
}
