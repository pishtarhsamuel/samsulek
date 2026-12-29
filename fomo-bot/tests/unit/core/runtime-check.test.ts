// The start-up runtime check (ENGINE_DESIGN s.17 S2, s.30; docs/research/telegram-8g.md s.11): Node 26.13.0's fetch
// (undici 8.12.2) prints every request's origin, path and query to stderr under NODE_DEBUG (undici, fetch,
// websocket, any case, lists and wildcards), so the bot token in the Bot API's path, and an RPC key in a query,
// would be printed on every call. Before anything reads the token or sends a request, every entry point refuses
// to run when NODE_DEBUG, NODE_DEBUG_NATIVE, NODE_OPTIONS or NODE_USE_ENV_PROXY is set and non-empty (whatever the
// value, never parsed, never repeated), when a Node flag outside the exact allow-list was given, or under another
// Node version than the one the research holds for. The canary (research s.11.6 c): real child processes with
// an environment built from scratch and a canary token, against a local server that counts requests:
// - a positive control that is not the bot: plain fetch under NODE_DEBUG=fetch prints the canary path (if a Node
//   change ever stops that, this test fails and the research is redone; it never passes silently);
// - the guarded child under each refused variable and flag exits non-zero naming the variable only, and the
//   server received nothing; the baseline guarded child polls once and prints nothing of the token.
// Written before src/core/runtime-check.ts.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ALLOWED_EXEC_ARGV, NODE_VERSION, REFUSAL_EXIT_CODE, REQUIRED_EXEC_ARGV, refusalText, runtimeRefusals } from '../../../src/core/runtime-check.ts';

const TOKEN = '1234567890:CANARYcanaryCANARYcanary0123456789ab';
const SECRET_PART = TOKEN.slice(TOKEN.indexOf(':') + 1);
const VALUE = 'CANARYVALUE';
const SRC = path.resolve(import.meta.dirname, '../../../src');

/** The flag every start must give (review AK, security 1): code from text throws. */
const CODEGEN_FLAG = '--disallow-code-generation-from-strings';
/** The other flag every start must give (R1 re-check, security 1): no process opens this one's debugger with SIGUSR1. */
const DEBUG_FLAG = '--disable-sigusr1';
const ok = { env: {}, execArgv: [CODEGEN_FLAG, DEBUG_FLAG], version: NODE_VERSION };
/** The switches that weaken TLS or send requests elsewhere (review X security 1, CHAIN_DESIGN s.4; review AJ security 1). */
const TLS_AND_PROXY = [
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'OPENSSL_CONF',
  // the system's certificate store (Node 24.6+): an antivirus or a corporate root there reads the token (AJ re-check, security 1)
  'NODE_USE_SYSTEM_CA',
] as const;

describe('runtimeRefusals: what refuses a start', () => {
  it('a clean runtime, and the allowed flags, pass', () => {
    assert.deepEqual(runtimeRefusals(ok), []);
    assert.deepEqual(runtimeRefusals({ ...ok, env: { PATH: '/usr/bin', HOME: '/home/bot', NODE_ENV: 'production', NODE_DEBUG: '', NODE_OPTIONS: '' } }), [], 'set but empty is not set');
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [...ALLOWED_EXEC_ARGV] }), []);
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [...ALLOWED_EXEC_ARGV].reverse() }), [], 'in any order');
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [CODEGEN_FLAG, CODEGEN_FLAG, DEBUG_FLAG] }), [], 'twice is still the flag');
    assert.deepEqual(ALLOWED_EXEC_ARGV, ['--frozen-intrinsics', CODEGEN_FLAG, DEBUG_FLAG]);
    assert.ok(Object.isFrozen(ALLOWED_EXEC_ARGV));
    assert.deepEqual(REQUIRED_EXEC_ARGV, [CODEGEN_FLAG, DEBUG_FLAG]);
    assert.ok(Object.isFrozen(REQUIRED_EXEC_ARGV));
    assert.ok(REQUIRED_EXEC_ARGV.every((f) => ALLOWED_EXEC_ARGV.includes(f)), 'every required flag is allowed');
    assert.equal(NODE_VERSION, 'v26.13.0');
    assert.equal(process.version, NODE_VERSION, 'the suite runs on the pinned runtime: another one means the research is redone (s.11.6 c.4)');
  });

  it('each variable, whatever its value (whitespace included), in any letter case of its name', () => {
    const values = ['undici', 'fetch', 'websocket', 'UNDICI', '*', 'f*', 'net', 'x', ' ', ',', `undici,${VALUE}*`];
    for (const name of ['NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'NODE_OPTIONS', 'NODE_USE_ENV_PROXY']) {
      for (const value of values) {
        assert.deepEqual(runtimeRefusals({ ...ok, env: { [name]: value } }), [name], `${name}=${JSON.stringify(value)}`);
      }
      // Windows reads environment names in any case: a copy of its environment keeps the case it was given
      assert.deepEqual(runtimeRefusals({ ...ok, env: { [name.toLowerCase()]: 'fetch' } }), [name]);
      assert.deepEqual(runtimeRefusals({ ...ok, env: { [`${name[0]}${name.slice(1).toLowerCase()}`]: '1' } }), [name]);
    }
    // names that only look like one are not
    assert.deepEqual(runtimeRefusals({ ...ok, env: { NODE_DEBUGGER: 'x', XNODE_DEBUG: 'x', NODE_OPTION: 'x', NODE_USE_ENV_PROXY_X: '1', DEBUG: '*' } }), []);
    // all at once, in a fixed order, each once
    assert.deepEqual(runtimeRefusals({ env: { NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: '--inspect', NODE_DEBUG_NATIVE: 'tls', NODE_DEBUG: 'fetch', node_debug: 'x' }, execArgv: ['--inspect'], version: 'v26.14.0' }), [
      'NODE_DEBUG',
      'NODE_DEBUG_NATIVE',
      'NODE_OPTIONS',
      'NODE_USE_ENV_PROXY',
      'exec-argv',
      'code-generation',
      'debug-signal',
      'node-version',
    ]);
  });

  it('the TLS, CA and proxy switches (review X security 1; review AJ security 1): set and non-empty, in any case; NODE_TLS_REJECT_UNAUTHORIZED passes only as exactly 1', () => {
    for (const name of TLS_AND_PROXY) {
      for (const value of ['0', 'x', ' ', `http://127.0.0.1:1/${VALUE}`, '/tmp/ca.pem']) {
        if (name === 'NODE_TLS_REJECT_UNAUTHORIZED' && value === '1') {
          continue;
        }
        assert.deepEqual(runtimeRefusals({ ...ok, env: { [name]: value } }), [name], `${name}=${JSON.stringify(value)}`);
      }
      assert.deepEqual(runtimeRefusals({ ...ok, env: { [name.toLowerCase()]: '0' } }), [name], `${name} in lower case`);
      assert.deepEqual(runtimeRefusals({ ...ok, env: { [name]: '' } }), [], `${name} set but empty`);
    }
    assert.deepEqual(runtimeRefusals({ ...ok, env: { NODE_TLS_REJECT_UNAUTHORIZED: '1' } }), [], 'exactly 1: verification on, as by default');
    for (const name of ['NODE_USE_SYSTEM_CA', 'node_use_system_ca', 'Node_Use_System_Ca']) {
      for (const value of ['1', '0', 'true']) {
        assert.deepEqual(runtimeRefusals({ ...ok, env: { [name]: value } }), ['NODE_USE_SYSTEM_CA'], `${name}=${value}: any non-empty value`);
      }
    }
    assert.deepEqual(runtimeRefusals({ ...ok, env: { NODE_USE_SYSTEM: '1', USE_SYSTEM_CA: '1', NODE_USE_SYSTEM_CA_X: '1' } }), [], 'its look-alikes are not');
    for (const value of ['01', '1 ', ' 1', 'true', 'yes', '2']) {
      assert.deepEqual(runtimeRefusals({ ...ok, env: { NODE_TLS_REJECT_UNAUTHORIZED: value } }), ['NODE_TLS_REJECT_UNAUTHORIZED'], JSON.stringify(value));
    }
    assert.deepEqual(runtimeRefusals({ ...ok, env: { NO_PROXY: '*', SSL_CERT: 'x', HTTP_PROXY_X: 'x', OPENSSL: 'x' } }), [], 'look-alikes are not');
    const all = Object.fromEntries(TLS_AND_PROXY.map((n) => [n, '0']));
    assert.deepEqual(runtimeRefusals({ ...ok, env: { ...all, NODE_DEBUG: 'x' } }), ['NODE_DEBUG', ...TLS_AND_PROXY], 'in a fixed order, after the debug switches');
    const text = refusalText([...TLS_AND_PROXY]);
    for (const name of TLS_AND_PROXY) {
      assert.ok(text.includes(name), name);
    }
    assert.match(text, /^[\x20-\x7e\n]+$/);
  });

  it('any flag outside the exact allow-list, and any other Node version', () => {
    for (const flag of ['--inspect', '--inspect=127.0.0.1:0', '--inspect-brk', '--report-on-signal', '--tls-keylog=k.log', '--use-env-proxy', '--require=x.js', '--import=x.mjs', '--trace-warnings', '--max-old-space-size=200', '--frozen-intrinsics=1', '--FROZEN-INTRINSICS', ' --frozen-intrinsics', '']) {
      assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [...ALLOWED_EXEC_ARGV, flag] }), ['exec-argv'], JSON.stringify(flag));
    }
    for (const version of ['v26.13.1', 'v26.12.0', 'v27.0.0', '26.13.0', 'v26.13.0 ', '']) {
      assert.deepEqual(runtimeRefusals({ ...ok, version }), ['node-version'], version);
    }
  });

  it('the code-generation flag is required, not only allowed (review AK, security 1): without it a `new Function` or eval that slipped past the import rules would run', () => {
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [DEBUG_FLAG] }), ['code-generation'], 'the other required flag alone');
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: ['--frozen-intrinsics', DEBUG_FLAG] }), ['code-generation'], 'the other allowed flags alone');
    // a look-alike is a foreign flag and not the flag: both refusals
    for (const flag of [`${CODEGEN_FLAG}=1`, CODEGEN_FLAG.toUpperCase(), ` ${CODEGEN_FLAG}`, `${CODEGEN_FLAG} `, '--disallow-code-generation-from-string', '--allow-code-generation-from-strings']) {
      assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [flag, DEBUG_FLAG] }), ['exec-argv', 'code-generation'], JSON.stringify(flag));
    }
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: ['--inspect', DEBUG_FLAG] }), ['exec-argv', 'code-generation']);
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: ['--inspect', CODEGEN_FLAG, DEBUG_FLAG] }), ['exec-argv'], 'the flags given, a foreign one too');
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [DEBUG_FLAG], version: 'v27.0.0' }), ['code-generation', 'node-version'], 'after the flags, before the version');
    const text = refusalText(['code-generation']);
    assert.ok(text.includes('code-generation') && text.includes(CODEGEN_FLAG), text);
    assert.match(text, /^[\x20-\x7e\n]+$/);
  });

  it('--disable-sigusr1 is required too (R1 re-check, security 1): without it any local process opens the debugger with SIGUSR1 or process._debugProcess', () => {
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [CODEGEN_FLAG] }), ['debug-signal'], 'the code-generation flag alone');
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: ['--frozen-intrinsics', CODEGEN_FLAG] }), ['debug-signal']);
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [] }), ['code-generation', 'debug-signal'], 'no flag at all: both, in that order');
    for (const flag of [`${DEBUG_FLAG}=1`, DEBUG_FLAG.toUpperCase(), ` ${DEBUG_FLAG}`, '--disable-sigusr2', '--enable-sigusr1', '--disable-sigusr']) {
      assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [CODEGEN_FLAG, flag] }), ['exec-argv', 'debug-signal'], JSON.stringify(flag));
    }
    assert.deepEqual(runtimeRefusals({ ...ok, execArgv: [CODEGEN_FLAG], version: 'v27.0.0' }), ['debug-signal', 'node-version'], 'after the flags, before the version');
    const text = refusalText(['debug-signal']);
    assert.ok(text.includes('debug-signal') && text.includes(DEBUG_FLAG), text);
    assert.match(text, /^[\x20-\x7e\n]+$/);
  });

  it('what is not a runtime description is a TypeError', () => {
    for (const bad of [null, {}, { env: {}, execArgv: [] }, { env: null, execArgv: [], version: NODE_VERSION }, { env: {}, execArgv: 'x', version: NODE_VERSION }, { env: {}, execArgv: [7], version: NODE_VERSION }, { env: {}, execArgv: [], version: 26 }]) {
      assert.throws(() => runtimeRefusals(bad as unknown as Parameters<typeof runtimeRefusals>[0]), TypeError, JSON.stringify(bad));
    }
    // a value that is not text (an odd environment object) still counts as set
    assert.deepEqual(runtimeRefusals({ ...ok, env: { NODE_DEBUG: 1 as unknown as string } }), ['NODE_DEBUG']);
    assert.deepEqual(runtimeRefusals({ ...ok, env: { NODE_DEBUG: undefined } }), []);
  });

  it('the refusal text names the variables and why, in ASCII, and never a value', () => {
    const text = refusalText(['NODE_DEBUG', 'NODE_OPTIONS', 'exec-argv', 'code-generation', 'node-version']);
    assert.match(text, /^[\x20-\x7e\n]+$/);
    for (const part of ['NODE_DEBUG', 'NODE_OPTIONS', 'refusing to start', 'unset', 'v26.13.0']) {
      assert.ok(text.includes(part), part);
    }
    assert.ok(!text.includes(VALUE) && !text.includes('fetch'));
    assert.equal(REFUSAL_EXIT_CODE, 78);
    assert.throws(() => refusalText([]), TypeError);
  });
});

/**
 * A throwaway self-signed certificate for 127.0.0.1 (openssl, one day) and an HTTPS server with it, or null when
 * openssl is not on the machine. Its key lives in a temp folder for the test only and is deleted with it.
 */
async function selfSigned(): Promise<{ readonly port: number; readonly cert: string; requests(): number; sockets(): { readonly opened: number; readonly ended: number }; close(): Promise<void> } | null> {
  const where = mkdtempSync(path.join(tmpdir(), 'fomo-tls-'));
  const cert = path.join(where, 'cert.pem');
  const keyFile = path.join(where, 'k.pem');
  try {
    // openssl gets the search path only, never the test's environment (AJ re-check, security 3)
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', keyFile, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], {
      stdio: 'ignore',
      env: { PATH: process.env['PATH'] ?? '' },
    });
  } catch {
    rmSync(where, { recursive: true, force: true });
    return null;
  }
  let n = 0;
  let ended = 0;
  const upgraded: { destroy(): unknown }[] = [];
  let https: ReturnType<typeof createHttpsServer>;
  try {
    https = createHttpsServer({ cert: readFileSync(cert), key: readFileSync(keyFile) }, (req, res) => {
      n += 1;
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true,"result":[]}');
    });
    const server = https;
    // a WebSocket's peer that says yes and then nothing more, not even to a close
    server.on('upgrade', (req, socket) => {
      const accept = createHash('sha1').update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      upgraded.push(socket);
      socket.on('error', () => undefined);
      socket.on('end', () => (ended += 1));
      socket.resume();
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (e) {
    // the throwaway key never outlives a failed start (AJ re-check, security 3)
    rmSync(where, { recursive: true, force: true });
    throw e;
  }
  return {
    port: (https.address() as AddressInfo).port,
    cert,
    requests: () => n,
    sockets: () => ({ opened: upgraded.length, ended }),
    close: async () => {
      https.closeAllConnections();
      upgraded.forEach((s) => s.destroy());
      await new Promise<void>((resolve) => https.close(() => resolve()));
      rmSync(where, { recursive: true, force: true });
    },
  };
}

describe('the canary: real processes, a canary token, a local server (research s.11.6 c)', () => {
  let server: Server;
  let port = 0;
  let requests = 0;
  let dir = '';

  before(async () => {
    server = createServer((req, res) => {
      requests += 1;
      req.resume();
      req.on('end', () => {
        const body = '{"ok":true,"result":[]}';
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) });
        res.end(body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    dir = mkdtempSync(path.join(tmpdir(), 'fomo-s2-'));
    const url = (rel: string): string => pathToFileURL(path.join(SRC, rel)).href;
    // not the bot: a plain fetch of the canary path, for the positive control
    writeFileSync(path.join(dir, 'plain.mjs'), `await (await fetch('http://127.0.0.1:${port}/bot${TOKEN}/getUpdates', { method: 'POST', body: '{}' })).text();\n`);
    // the guarded entry: the check first, before the token is read or anything is sent, then one poll
    writeFileSync(
      path.join(dir, 'guarded.mjs'),
      [
        "import process from 'node:process';",
        `import { REFUSAL_EXIT_CODE, refusalText, runtimeRefusals } from '${url('core/runtime-check.ts')}';`,
        'const refusals = runtimeRefusals({ env: process.env, execArgv: process.execArgv, version: process.version });',
        'if (refusals.length > 0) {',
        "  process.stderr.write(refusalText(refusals) + '\\n');",
        '  process.exit(REFUSAL_EXIT_CODE);',
        '}',
        `const { createBotTransport } = await import('${url('telegram/transport.ts')}');`,
        `const { createConnections } = await import('${url('core/connections.ts')}');`,
        'const timers = { timeoutSignal: (ms) => AbortSignal.timeout(ms), after: () => () => undefined };',
        `const fetchImpl = (u, init) => fetch(u.replace('https://api.telegram.org', 'http://127.0.0.1:${port}'), init);`,
        `const t = createBotTransport({ token: process.argv[2], connections: createConnections(), timers, shutdown: new AbortController().signal, fetchImpl });`,
        'const o = await t.getUpdates({ offset: null, limit: 1 });',
        "process.stdout.write(o.kind + '\\n');",
      ].join('\n'),
    );
  });

  after(async () => {
    rmSync(dir, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Runs a script with an environment built from scratch (only PATH, plus what the case adds). */
  const run = (script: string, env: Record<string, string>, flags: readonly string[] = []): Promise<{ code: number | null; out: string; err: string }> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [...flags, path.join(dir, script), TOKEN], { env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
      child.stderr.on('data', (c: Buffer) => (err += c.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err }));
    });

  it('the positive control: under NODE_DEBUG=fetch, plain fetch prints the token in its path (if this fails, Node changed: redo the research)', { timeout: 20_000 }, async () => {
    const before = requests;
    const r = await run('plain.mjs', { NODE_DEBUG: 'fetch' });
    assert.equal(r.code, 0, r.err);
    assert.equal(requests, before + 1);
    assert.ok(r.err.includes(`/bot${TOKEN}/getUpdates`), 'the debug line carries the canary path');
    const quiet = await run('plain.mjs', {});
    assert.ok(!quiet.err.includes(SECRET_PART) && !quiet.out.includes(SECRET_PART), 'without it, nothing');
  });

  it('the guarded entry refuses under each variable and foreign flag: non-zero, the variable named, no value, no token, nothing sent', { timeout: 60_000 }, async () => {
    const cases: [Record<string, string>, readonly string[], string][] = [
      ...['undici', 'fetch', 'websocket', 'UNDICI', '*', 'f*', 'net', 'x', ' ', `undici,${VALUE}*`].map((v): [Record<string, string>, readonly string[], string] => [{ NODE_DEBUG: v }, ALLOWED_EXEC_ARGV, 'NODE_DEBUG']),
      ...[',', 'tls', '*', 'x', `tls,${VALUE}`].map((v): [Record<string, string>, readonly string[], string] => [{ NODE_DEBUG_NATIVE: v }, ALLOWED_EXEC_ARGV, 'NODE_DEBUG_NATIVE']),
      [{ NODE_OPTIONS: '--trace-env' }, ALLOWED_EXEC_ARGV, 'NODE_OPTIONS'],
      [{ NODE_USE_ENV_PROXY: '1' }, ALLOWED_EXEC_ARGV, 'NODE_USE_ENV_PROXY'],
      [{}, [...ALLOWED_EXEC_ARGV, '--trace-warnings'], 'exec-argv'],
      // review AK, security 1: started without the flag (only the other required one, or the other allowed ones)
      [{}, [DEBUG_FLAG], 'code-generation'],
      [{}, ['--frozen-intrinsics', DEBUG_FLAG], 'code-generation'],
      // R1 re-check, security 1: started without --disable-sigusr1
      [{}, [CODEGEN_FLAG], 'debug-signal'],
      [{}, ['--frozen-intrinsics', CODEGEN_FLAG], 'debug-signal'],
    ];
    const before = requests;
    for (const [env, flags, name] of cases) {
      const r = await run('guarded.mjs', env, flags);
      const all = r.out + r.err;
      const what = `${JSON.stringify(env)} ${flags.join(' ')}`;
      assert.equal(r.code, REFUSAL_EXIT_CODE, `${what}: ${r.err.slice(0, 300)}`);
      assert.ok(r.err.includes(name) && r.err.includes('refusing to start'), what);
      assert.equal(r.err.split('\n').filter((l) => l.startsWith('- ')).length, 1, `${what}: refused for its own cause alone`);
      assert.ok(!all.includes(SECRET_PART) && !all.includes(VALUE), `${what}: no token and no value`);
    }
    assert.equal(requests, before, 'no refused run sent anything');
  });

  it('the code-generation control (review AK, security 1): under the flag eval, Function and a dynamic import inside new Function throw before running; without it they run (if this fails, Node changed: redo the research)', { timeout: 20_000 }, async () => {
    writeFileSync(
      path.join(dir, 'codegen.mjs'),
      [
        'const tries = {',
        "  eval: () => (0, eval)('1 + 1'),",
        "  Function: () => Function('return 2')(),",
        "  newFunction: () => new Function('return 2')(),",
        "  importInFunction: () => new Function(\"return import('node:fs')\")(),",
        '};',
        'const out = [];',
        'for (const [name, f] of Object.entries(tries)) {',
        '  try {',
        '    const r = await f();',
        "    out.push(`${name}:ran:${typeof r}`);",
        '  } catch (e) {',
        "    out.push(`${name}:${e instanceof EvalError ? 'EvalError' : 'other'}`);",
        '  }',
        '}',
        "process.stdout.write(out.join(','));",
      ].join('\n'),
    );
    const under = await run('codegen.mjs', {}, REQUIRED_EXEC_ARGV);
    assert.equal(under.code, 0, under.err);
    assert.equal(under.out, 'eval:EvalError,Function:EvalError,newFunction:EvalError,importInFunction:EvalError');
    const without = await run('codegen.mjs', {});
    assert.equal(without.code, 0, without.err);
    assert.equal(without.out, 'eval:ran:number,Function:ran:number,newFunction:ran:number,importInFunction:ran:object', 'without the flag each runs: the flag is what stops them');
  });

  it('the debug-signal control (R1 re-check, security 1): process._debugProcess(pid) opens another process\'s debugger; under --disable-sigusr1 it does not, and the process runs on (if this fails, Node changed: redo the research)', { timeout: 20_000 }, async (t) => {
    if (process.platform === 'win32') {
      // Windows attaches a debugger another way (no SIGUSR1): whether the flag stops it there is unproven (s.15.2)
      t.skip('POSIX only: on Windows the attach does not go through SIGUSR1');
      return;
    }
    /** A child that waits 1.5 s; after 300 ms this process asks it to open its debugger; true when it began to. */
    const attach = (flags: readonly string[]): Promise<{ readonly code: number | null; readonly opened: boolean }> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [...flags, '-e', 'setTimeout(() => {}, 1500)'], { env: { PATH: process.env['PATH'] ?? '' }, stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        child.stderr.on('data', (c: Buffer) => (err += c.toString('utf8')));
        child.on('error', reject);
        const timer = setTimeout(() => {
          if (child.pid !== undefined) {
            (process as unknown as { _debugProcess(pid: number): void })._debugProcess(child.pid);
          }
        }, 300);
        // 'Starting inspector' too: a busy port 9229 still shows that the attach began
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code, opened: err.includes('Debugger listening') || err.includes('Starting inspector') });
        });
      });
    const without = await attach([]);
    assert.deepEqual(without, { code: 0, opened: true }, 'without the flag the debugger opens: the flag is what stops it');
    const under = await attach(REQUIRED_EXEC_ARGV);
    assert.deepEqual(under, { code: 0, opened: false }, 'under the flags: no debugger, and the signal does not end the process');
  });

  it('the TLS controls (if openssl is here to make a throwaway certificate): plain fetch refuses a self-signed server, and reaches it under NODE_TLS_REJECT_UNAUTHORIZED=0 or NODE_EXTRA_CA_CERTS', { timeout: 30_000 }, async (t) => {
    const tls = await selfSigned();
    if (tls === null) {
      t.skip('no openssl on this machine: the switches are still refused (the next test)');
      return;
    }
    try {
      writeFileSync(path.join(dir, 'tls.mjs'), `const r = await fetch('https://127.0.0.1:${tls.port}/bot${TOKEN}/getUpdates', { method: 'POST', body: '{}' }).then(() => 'reached', () => 'refused');\nprocess.stdout.write(r);\n`);
      const before = tls.requests();
      assert.equal((await run('tls.mjs', {})).out, 'refused', 'verification is on by default');
      assert.equal(tls.requests(), before);
      assert.equal((await run('tls.mjs', { NODE_TLS_REJECT_UNAUTHORIZED: '0' })).out, 'reached', 'with =0 anyone in the middle reads the token in the path');
      assert.equal((await run('tls.mjs', { NODE_EXTRA_CA_CERTS: tls.cert })).out, 'reached', 'an extra CA is trusted for the token too');
      assert.equal(tls.requests(), before + 2);
    } finally {
      await tls.close();
    }
  });

  it("the bot's own connections check TLS as Node's do (PHASE3_DESIGN P304; if openssl is here): a certificate nobody signed is refused, and a known one for another name, for reads and for sockets; and an open wss connection is ended by cut()", { timeout: 30_000 }, async (t) => {
    const tls = await selfSigned();
    if (tls === null) {
      t.skip('no openssl on this machine');
      return;
    }
    try {
      writeFileSync(
        path.join(dir, 'own.mjs'),
        [
          `const { createConnections } = await import('${pathToFileURL(path.join(SRC, 'core/connections.ts')).href}');`,
          'const c = createConnections();',
          "const why = (e) => e?.cause?.code ?? e?.code ?? 'no code';",
          `const read = (host) => fetch('https://' + host + ':${tls.port}/', { method: 'POST', body: '{}', dispatcher: c.requests }).then(() => 'reached', why);`,
          'const socket = (host) => new Promise((resolve) => {',
          '  const own = c.socket();',
          `  const w = new WebSocket('wss://' + host + ':${tls.port}/', { dispatcher: own.dispatcher });`,
          "  let said = 'refused';",
          '  w.onopen = () => {',
          '    w.close();',
          '    setTimeout(() => {',
          "      said = w.readyState === WebSocket.CLOSED ? 'closed by itself' : 'cut';",
          '      own.cut();',
          '    }, 200);',
          '  };',
          '  w.onerror = () => undefined;',
          '  w.onclose = () => resolve(said);',
          '});',
          "const out = [await read('127.0.0.1'), await read('localhost'), await socket('127.0.0.1'), await socket('localhost')];",
          "process.stdout.write(out.join(' '));",
        ].join('\n'),
      );
      assert.equal((await run('own.mjs', {}, REQUIRED_EXEC_ARGV)).out, 'DEPTH_ZERO_SELF_SIGNED_CERT DEPTH_ZERO_SELF_SIGNED_CERT refused refused');
      assert.deepEqual([tls.requests(), tls.sockets()], [0, { opened: 0, ended: 0 }], 'nothing of a request reached it');
      assert.equal((await run('own.mjs', { NODE_EXTRA_CA_CERTS: tls.cert }, REQUIRED_EXEC_ARGV)).out, 'reached ERR_TLS_CERT_ALTNAME_INVALID cut refused');
      assert.deepEqual([tls.requests(), tls.sockets()], [1, { opened: 1, ended: 1 }]);
    } finally {
      await tls.close();
    }
  });

  it('the guarded entry refuses under each TLS, CA and proxy switch: the variable named, no value, no token, nothing sent', { timeout: 60_000 }, async () => {
    const before = requests;
    for (const name of TLS_AND_PROXY) {
      const value = name.endsWith('PROXY') ? `http://127.0.0.1:${port}/${VALUE}` : name === 'NODE_TLS_REJECT_UNAUTHORIZED' ? '0' : name === 'NODE_USE_SYSTEM_CA' ? '1' : `/tmp/${VALUE}`;
      const r = await run('guarded.mjs', { [name]: value }, ALLOWED_EXEC_ARGV);
      const all = r.out + r.err;
      assert.equal(r.code, REFUSAL_EXIT_CODE, `${name}: ${r.err.slice(0, 300)}`);
      assert.equal(r.err.split('\n').filter((l) => l.startsWith('- ')).length, 1, `${name}: refused for its own cause alone`);
      assert.ok(r.err.includes(name) && r.err.includes('refusing to start'), name);
      assert.ok(!all.includes(SECRET_PART) && !all.includes(VALUE), `${name}: no token and no value`);
    }
    const one = await run('guarded.mjs', { NODE_TLS_REJECT_UNAUTHORIZED: '1' }, ALLOWED_EXEC_ARGV);
    assert.equal(one.out, 'ok\n', 'exactly 1 starts');
    assert.equal(requests, before + 1, 'no refused run sent anything');
  });

  it('the baseline: with none set, the guarded entry polls once and prints nothing of the token', { timeout: 20_000 }, async () => {
    const before = requests;
    const r = await run('guarded.mjs', {}, ALLOWED_EXEC_ARGV);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, 'ok\n');
    assert.equal(requests, before + 1);
    assert.ok(!(r.out + r.err).includes(SECRET_PART));
  });
});
