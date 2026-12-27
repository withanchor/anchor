#!/usr/bin/env node
// Stand-in for the command. argv: out port form(own|shared)
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const [out, port, form] = process.argv.slice(2);
const child = spawn(process.execPath, ['--disable-sigusr1', fileURLToPath(new URL('./key.mjs', import.meta.url)), out, port, form], { stdio: 'inherit', detached: form === 'own' });
child.once('exit', (code) => { console.error(`key process ended ${code}`); process.exit(1); });
for (;;) {
  try { if (await (await fetch(`http://127.0.0.1:${port}/hello`)).text() === 'up') break; } catch {}
  await new Promise((r) => setTimeout(r, 150));
}
console.error('command: it is up, and this command ends');
child.unref();
process.exit(0);
