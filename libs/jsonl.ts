// What the two per-repository stores share (libs/learnings.ts, libs/outcomes.ts): a JSONL file
// that is only ever appended to, holding one record per fingerprint with the FIRST one winning,
// deduplicated when it is read. Each store had its own copy of the reader and of the filter
// that decides what is new — and the copies had already drifted once: one checked a batch
// against itself and the other did not.
import * as fs from "node:fs";
import { logVerbose } from "./log";

/** Every record in `file`, one per fingerprint, first winning. A missing file is an empty store. */
export function loadFirstPerFingerprint<T extends { fingerprint: string }>(file: string, store: string): T[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: T[] = [];
  const seen = new Set<string>();
  for (const line of raw.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try {
      const v = JSON.parse(s) as T;
      // A corrupt line loses one record, never the store.
      if (typeof v?.fingerprint !== "string" || !v.fingerprint) continue;
      if (seen.has(v.fingerprint)) continue;
      seen.add(v.fingerprint);
      out.push(v);
    } catch {
      logVerbose(`${store}: skipping corrupt line in ${file}`);
    }
  }
  return out;
}

/**
 * The records the store does not hold yet. Checked against the batch as well as the store: two
 * threads carrying one fingerprint, harvested together, are one record.
 */
export function notYetStored<T extends { fingerprint: string }>(records: readonly T[], stored: readonly { fingerprint: string }[]): T[] {
  const known = new Set(stored.map((r) => r.fingerprint));
  const fresh: T[] = [];
  for (const r of records) {
    if (!r.fingerprint || known.has(r.fingerprint)) continue;
    known.add(r.fingerprint);
    fresh.push(r);
  }
  return fresh;
}
