// The digest every identity prloop writes is cut from: SHA-1, its first 12 hex characters.
//
// Fingerprints and span marks sit in hidden markers on live pull requests and in
// dismissals.jsonl, and a run stamp groups every calibrate and bench report, so the algorithm
// and the length are fixed: change either and nothing already posted is recognised again. It
// was spelled out five times, one edit away from five answers.
//
// What goes INTO the hash stays with its owner, on purpose. The code-axis fingerprint
// lowercases the quote, the requirement-axis one does not, a tool finding hashes the line's
// own text and never the message — each for a reason written where the recipe is.
import { createHash } from "node:crypto";

export function hash12(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 12);
}
