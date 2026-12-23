// pc-check.mjs: U50, U51, U52 and U55 on the owner's PC. Uses a new temp folder only; no network, no secrets.
// node pc-check.mjs lock | env | keys | keys-hup | sleep
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
const ME = fileURLToPath(import.meta.url);
const [what, arg] = process.argv.slice(2);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (ok, text) => console.log(`${ok ? 'PASS' : 'FAIL'} ${text}`);
function take(file, timeout) {
  const db = new DatabaseSync(file, { timeout });
  try { db.exec('PRAGMA journal_mode = DELETE'); db.exec('BEGIN EXCLUSIVE'); return db; } catch (e) { db.close(); return e.errcode; }
}
if (what === 'hold') {
  globalThis.db = take(arg, 0);
  console.log(typeof globalThis.db === 'number' ? 'no' : 'held');
  setInterval(() => {}, 1000);
} else if (what === 'lock') {
  const file = join(mkdtempSync(join(tmpdir(), 'u50-')), 'lock.sqlite');
  const holder = () => new Promise((ok) => { const p = spawn(process.execPath, [ME, 'hold', file], { stdio: ['ignore', 'pipe', 'inherit'] }); p.stdout.once('data', (b) => ok({ p, held: String(b).trim() === 'held', gone: new Promise((r) => p.once('exit', r)) })); });
  let h = await holder(); line(h.held, 'first start takes the lock');
  let t = performance.now(); let r = take(file, 0); line(r === 5, `second start refused, code ${typeof r === 'number' ? r : 'TAKEN'}, ${Math.round(performance.now() - t)} ms`);
  t = performance.now(); r = take(file, 2000); line(r === 5, `second start with a 2 s wait refused, ${Math.round(performance.now() - t)} ms`);
  if (process.platform === 'win32') { let gone = true; try { unlinkSync(file); } catch { gone = false; } line(!gone, 'the held file cannot be deleted'); }
  const ms = []; let bad = 0; let direct = 0;
  for (let i = 0; i < 10; i += 1) {
    if (i > 0) h = await holder();
    if (!h.held) bad += 1;
    h.p.kill('SIGKILL'); await h.gone;
    const at = performance.now(); const now = take(file, 0); if (typeof now !== 'number') { direct += 1; now.close(); ms.push(0); continue; }
    const later = take(file, 5000); if (typeof later === 'number') bad += 1; else { later.close(); ms.push(Math.round(performance.now() - at)); }
  }
  line(bad === 0, `free after a kill, 10 times; at the first try ${direct} of 10; waits in ms: ${ms.join(' ')}`);
} else if (what === 'env') {
  process.env.U55_MADE_UP = 'made-up-value-4711';
  const r = spawnSync(process.execPath, [ME, 'env-child'], { stdio: 'inherit' }); process.exitCode = r.status;
} else if (what === 'env-child') {
  const seen = () => spawnSync(process.execPath, ['-e', "process.stdout.write(String('U55_MADE_UP' in process.env))"], { encoding: 'utf8' }).stdout;
  line('U55_MADE_UP' in process.env && seen() === 'true', 'before: this process and its child see the name');
  delete process.env.U55_MADE_UP;
  line(!('U55_MADE_UP' in process.env) && !('u55_made_up' in process.env) && seen() === 'false', 'after delete: neither sees it');
  console.log(`process number ${process.pid}, its parent ${process.ppid}; look now, Ctrl+C ends`); setInterval(() => {}, 1000);
} else if (what === 'keys' || what === 'keys-hup') {
  const log = join(tmpdir(), 'u51.txt'); const note = (s) => { appendFileSync(log, `${new Date().toISOString()} ${s}\n`); console.log(s); };
  note(`--- start ${what}, notes in ${log}`); let t0 = null;
  const on = (s) => { if (t0 !== null) { note(`${s} again after ${Math.round(performance.now() - t0)} ms`); return; } t0 = performance.now(); note(`${s}: a stop of 30 s begins`); setInterval(() => appendFileSync(log, `alive ${Math.round(performance.now() - t0)} ms\n`), 250); setTimeout(() => { note('PASS the stop finished'); process.exit(0); }, 30_000); };
  for (const s of ['SIGINT', 'SIGBREAK', ...(what === 'keys-hup' ? ['SIGHUP'] : [])]) process.on(s, on);
  setInterval(() => {}, 1000); note('ready');
} else if (what === 'sleep') {
  let m = performance.now(); let w = Date.now(); const m0 = m; const w0 = w; const long = performance.now();
  setTimeout(() => console.log(`the 120 s timer fired after ${Math.round(performance.now() - long)} ms monotonic, ${Date.now() - w0} ms wall`), 120_000);
  setInterval(() => { const a = performance.now(); const b = Date.now(); if (a - m > 5000 || b - w > 5000) console.log(`gap: monotonic ${Math.round(a - m)} ms, wall ${b - w} ms, drift since start ${Math.round((b - w0) - (a - m0))} ms`); m = a; w = b; }, 1000);
  console.log('running; put the PC to sleep now for 5 minutes, wake it, wait 1 minute, Ctrl+C');
} else console.log('lock | env | keys | keys-hup | sleep');
void readFileSync;
