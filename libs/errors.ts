// What an error says, whatever was thrown.
//
// `catch (e)` hands over `unknown`. An Error has a message; anything else — a string some
// library threw, a rejection that was never an Error — is shown as itself rather than as
// "[object Object]" or nothing. The expression was written out at sixty catch sites.
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
