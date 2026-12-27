// The trial on macOS and Linux: form 2 with a session of its own, and the fall-back, each run directly and under npx.
import { spawn, spawnSync, execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const here = import.meta.dirname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
console.log(process.platform, process.version, execSync('python3 --version').toString().trim(), 'npx', execSync('npx --version').toString().trim());
// A package with a command, so that npx runs it as it runs an installed one.
const project = mkdtempSync(join(tmpdir(), 'trial-'));
mkdirSync(join(project, 'pkg'));
for (const f of ['key.mjs', 'command.mjs']) copyFileSync(join(here, f), join(project, 'pkg', f));
writeFileSync(join(project, 'pkg', 'package.json'), JSON.stringify({ name: 'trial-pkg', version: '1.0.0', bin: { 'trial-cmd': './command.mjs' } }));
writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'p', private: true }));
execSync('npm install --no-audit --no-fund ./pkg', { cwd: project, stdio: 'ignore' });
let failed = 0;
let port = 42100;
for (const form of ['own', 'shared']) for (const how of ['node', 'npx']) {
  port++;
  const out = join(project, `${form}-${how}.jsonl`);
  const term = spawn('python3', [join(here, 'terminal.py'), 'sh', '-i'], { cwd: project, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, PS1: '$ ' } });
  let seen = '';
  term.stdout.on('data', (d) => (seen += d));
  const type = (text) => term.stdin.write(JSON.stringify({ type: text }) + '\n');
  const until = async (re, ms = 30000) => { const end = Date.now() + ms; while (!re.test(seen)) { if (Date.now() > end) return false; await sleep(50); } return true; };
  const up = async (path = '/') => { try { return (await (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { connection: 'close' } })).text()) === 'up'; } catch { return false; } };
  const r = {};
  type(`${how === 'npx' ? 'npx --no-install trial-cmd' : `${process.execPath} node_modules/trial-pkg/command.mjs`} ${out} ${port} ${form}\r`);
  r.prompted = await until(/nothing is shown/);
  await sleep(500);
  type('made up for the trial\r');
  r.commandEnded = await until(/this command ends/);
  type('echo back-$((40+2))\r');
  r.shellBack = await until(/back-42/);
  await sleep(1000);
  r.upAfterCommand = await up('/after-command');
  type('\u0003');
  await sleep(700);
  type('\u0003');
  await sleep(700);
  r.upAfterCtrlC = await up('/after-ctrl-c');
  const lines = () => (existsSync(out) ? readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const pid = lines()[0]?.pid;
  r.ps = pid ? spawnSync('ps', ['-o', 'pid,ppid,pgid,sess,tty,stat', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().split('\n').at(-1) : undefined;
  r.shownTyped = seen.includes('made up for the trial');
  term.stdin.write(JSON.stringify({ close: true }) + '\n');
  await new Promise((d) => term.once('exit', d));
  await sleep(1500);
  r.upAfterClose = await up('/after-close-1');
  r.upAfterWrite = (await up('/after-close-2')) && (await sleep(500), await up('/after-close-3'));
  console.log(`\n=== ${form} session, ${how}`, JSON.stringify(r, null, 1));
  for (const l of lines()) console.log('   ', JSON.stringify({ ...l, t: undefined }));
  if (form === 'own' && !(r.prompted && r.commandEnded && r.shellBack && r.upAfterCommand && r.upAfterCtrlC && !r.shownTyped && r.upAfterClose && r.upAfterWrite)) { failed++; console.log('SEEN:', JSON.stringify(seen)); }
  await up('/stop');
}
process.exit(failed ? 1 : 0);
