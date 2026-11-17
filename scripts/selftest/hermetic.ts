// The first import of every selftest entry point, and it does one thing: no .env is read.
//
// config.ts loads the .env file while it initialises, and ESM evaluates a module's imports in
// the order they are written — so this has to run before the first import that reaches
// config.ts, and being the first import is the only way to be sure it does. A developer's own
// .env (PRR_LLM_MAX_TOKENS, PRR_LLM_STRUCTURED=0, PRR_FINDER_MAX_CHUNKS) failed a batch of
// offline assertions that pass on a CI box with no .env: the tests pin prloop's defaults, and
// the file had changed them. The child processes the tests spawn inherit the setting too.
process.env.PRR_ENV_FILE = "none";
