// The start-up runtime check (ENGINE_DESIGN s.17 S2, s.30; docs/research/telegram-8g.md s.11; VERIFIED_FACTS s.12):
// Node 26.13.0's fetch (undici 8.12.2) prints every request's origin, path and query to stderr when NODE_DEBUG turns
// on its undici, fetch or websocket section (any case, comma lists, wildcards), and Node reads that variable once,
// at start: the bot token in the Bot API's path, or an RPC key in a query, would be printed on every request.
// NODE_OPTIONS can carry --inspect, --require, --report-*, --tls-keylog or --use-env-proxy; NODE_USE_ENV_PROXY sends
// fetch through a proxy; NODE_DEBUG_NATIVE dumps internals (no request data was found in it, refused anyway).
// So every entry point that can reach the network runs this first, before the token is read, before any request
// and before the first log write, and refuses to start when:
// - NODE_DEBUG, NODE_DEBUG_NATIVE, NODE_OPTIONS or NODE_USE_ENV_PROXY is set and non-empty, whatever the value (never
//   parsed: Node's own matcher has wildcards and case folding), its name matched in any letter case (Windows reads
//   environment names so);
// - a switch that weakens TLS or sends requests elsewhere is set and non-empty (review X security 1, review AJ
//   security 1): NODE_TLS_REJECT_UNAUTHORIZED (unless exactly 1, the default), NODE_EXTRA_CA_CERTS, HTTP_PROXY,
//   HTTPS_PROXY, ALL_PROXY, SSL_CERT_FILE, SSL_CERT_DIR, OPENSSL_CONF, and NODE_USE_SYSTEM_CA (Node 24.6+: the system's
//   certificate store, where an antivirus or a corporate root would read the token; AJ re-check, security 1); Node
//   reads NODE_TLS_REJECT_UNAUTHORIZED at every connection, so an entry that ever loads more environment after the start
//   runs this again. The list holds for NODE_VERSION only: a new Node version means the docs are read again;
// - a Node flag outside the exact allow-list was given on the command line (process.execArgv);
// - --disallow-code-generation-from-strings was not given (review AK, security 1): with it eval, Function and
//   new Function (and the async and generator Function constructors) throw an EvalError before running, so code
//   made from them (a dynamic import inside one included) cannot load a module past the import rules; the
//   architecture test bans the names in all of src/, and the flag is the lock behind that tripwire for these only.
//   It does not stop node:module, node:repl, node:vm or the contextify binding (process.binding, _linkedBinding),
//   nor what runs code elsewhere: node:cluster, node:worker_threads, node:child_process, node:inspector, node:ffi,
//   node:test, process.execve and process.dlopen. The architecture test closes those it knows by name, and every
//   other Node built-in by an allowlist (crypto, fs, path, process, sqlite and util), in every folder, the network
//   files included (AK re-check, security 2; R1 security 2; R1 re-check, security 1): a tripwire on src/, not a lock
//   at run time (a computed key could still reach a member);
// - --disable-sigusr1 was not given (R1 re-check, security 1): without it any local process can open this one's
//   debugger (SIGUSR1, or process._debugProcess(pid) from another Node) and run any code in it. Seen on Linux with
//   Node 26.13.0; on Windows the attach goes another way and the flag's effect there is unproven;
// - Node is not the version the research holds for (another version means the research is redone).
// The refusal names the variables only, never a value. Pure: the entry point hands in process.env, process.execArgv
// and process.version.

export const NODE_VERSION = 'v26.13.0';
/** The only Node flags the bot's start command may give, exactly as written. */
export const ALLOWED_EXEC_ARGV: readonly string[] = Object.freeze(['--frozen-intrinsics', '--disallow-code-generation-from-strings', '--disable-sigusr1']);
const CODEGEN_FLAG = '--disallow-code-generation-from-strings';
const DEBUG_SIGNAL_FLAG = '--disable-sigusr1';
/**
 * The Node flags the bot's start command must give, each also allowed: without the code-generation flag a
 * `new Function('return import(...)')` that slipped past the import rules would run (review AK, security 1); without
 * --disable-sigusr1 another local process could open the debugger (R1 re-check, security 1).
 */
export const REQUIRED_EXEC_ARGV: readonly string[] = Object.freeze([CODEGEN_FLAG, DEBUG_SIGNAL_FLAG]);
/** EX_CONFIG of sysexits: the runtime is set up wrong. */
export const REFUSAL_EXIT_CODE = 78;

// review X security 1 (CHAIN_DESIGN s.4) and review AJ security 1: the switches that weaken TLS (the token is in the URL
// path, so with verification off anyone in the middle reads it on every poll) or send requests through someone else
const VARIABLES = [
  'NODE_DEBUG',
  'NODE_DEBUG_NATIVE',
  'NODE_OPTIONS',
  'NODE_USE_ENV_PROXY',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'OPENSSL_CONF',
  'NODE_USE_SYSTEM_CA',
] as const;
/** Set to exactly this, the variable asks for what is the default anyway: verification on. */
const TLS_VERIFY_ON = '1';

export type RuntimeRefusal = (typeof VARIABLES)[number] | 'exec-argv' | 'code-generation' | 'debug-signal' | 'node-version';

export interface RuntimeDescription {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly execArgv: readonly string[];
  readonly version: string;
}

/** What refuses a start, in a fixed order, each once; [] when the runtime is clean. */
export function runtimeRefusals(r: RuntimeDescription): readonly RuntimeRefusal[] {
  if (r === null || typeof r !== 'object' || r.env === null || typeof r.env !== 'object' || !Array.isArray(r.execArgv) || typeof r.version !== 'string') {
    throw new TypeError('a runtime is its environment, its Node flags and its version');
  }
  if (!r.execArgv.every((a: unknown) => typeof a === 'string')) {
    throw new TypeError('Node flags are text');
  }
  const set = new Set<string>();
  for (const key of Object.keys(r.env)) {
    const value = r.env[key];
    const name = key.toUpperCase();
    if (value !== undefined && value !== '' && !(name === 'NODE_TLS_REJECT_UNAUTHORIZED' && value === TLS_VERIFY_ON)) {
      set.add(name);
    }
  }
  const refusals: RuntimeRefusal[] = VARIABLES.filter((name) => set.has(name));
  if (!r.execArgv.every((a) => ALLOWED_EXEC_ARGV.includes(a))) {
    refusals.push('exec-argv');
  }
  if (!r.execArgv.includes(CODEGEN_FLAG)) {
    refusals.push('code-generation');
  }
  if (!r.execArgv.includes(DEBUG_SIGNAL_FLAG)) {
    refusals.push('debug-signal');
  }
  if (r.version !== NODE_VERSION) {
    refusals.push('node-version');
  }
  return Object.freeze(refusals);
}

const WHY: Readonly<Record<RuntimeRefusal, string>> = Object.freeze({
  NODE_DEBUG: 'is set: Node would print every request address, the bot token included; unset it',
  NODE_DEBUG_NATIVE: 'is set: Node would print its internals; unset it',
  NODE_OPTIONS: 'is set: it can open a debugger, load code or write reports; unset it',
  NODE_USE_ENV_PROXY: 'is set: requests would go through a proxy; unset it',
  NODE_TLS_REJECT_UNAUTHORIZED: 'is set to something but 1: certificates would not be checked and the bot token could be read on the way; unset it',
  NODE_EXTRA_CA_CERTS: 'is set: another certificate authority would be trusted with the bot token; unset it',
  HTTP_PROXY: 'is set: requests could go through a proxy; unset it',
  HTTPS_PROXY: 'is set: requests could go through a proxy; unset it',
  ALL_PROXY: 'is set: requests could go through a proxy; unset it',
  SSL_CERT_FILE: 'is set: other certificates could be trusted; unset it',
  SSL_CERT_DIR: 'is set: other certificates could be trusted; unset it',
  OPENSSL_CONF: 'is set: the TLS library could be set up differently; unset it',
  NODE_USE_SYSTEM_CA: "is set: the system's certificate store would be trusted with the bot token; unset it",
  'exec-argv': `a Node flag other than ${ALLOWED_EXEC_ARGV.join(', ')} was given; start the bot with its own command`,
  'code-generation': `Node was started without ${CODEGEN_FLAG}: code could be made from text; start the bot with its own command`,
  'debug-signal': `Node was started without ${DEBUG_SIGNAL_FLAG}: another program on this machine could open its debugger; start the bot with its own command`,
  'node-version': `Node is not ${NODE_VERSION}, the version the bot was checked on; install ${NODE_VERSION}`,
});

/** The message for the owner: ASCII, one line per refusal, each named by its code, never a value. */
export function refusalText(refusals: readonly RuntimeRefusal[]): string {
  const list: readonly unknown[] = Array.isArray(refusals) ? refusals : [];
  if (list.length === 0 || !list.every((x): x is RuntimeRefusal => typeof x === 'string' && Object.hasOwn(WHY, x))) {
    throw new TypeError('a refusal text names at least one refusal');
  }
  return ['refusing to start:', ...refusals.map((x) => `- ${x}: ${WHY[x]}`)].join('\n');
}
