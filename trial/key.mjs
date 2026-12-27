// Stand-in for the key process. No key. argv: out port form
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
const [out, port, form] = process.argv.slice(2);
const log = (o) => appendFileSync(out, JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + '\n');
for (const s of ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGTTOU', 'SIGTTIN', 'SIGCONT', 'SIGPIPE']) process.on(s, () => log({ signal: s }));
for (const [n, s] of [['stdin', process.stdin], ['stderr', process.stderr]]) s.on('error', (e) => log({ streamError: n, code: e.code }));
process.on('exit', (code) => log({ exit: code }));
log({ start: form, stdin: !!process.stdin.isTTY, stderr: !!process.stderr.isTTY });
process.stderr.write('Made-up text (nothing is shown): ');
try { process.stdin.setRawMode(true); log({ raw: 'ok' }); } catch (e) { log({ raw: e.message }); }
let typed = '';
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString()) {
    if (ch === '\r' || ch === '\n') {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      log({ read: typed === 'made up for the trial', length: typed.length });
      createServer((req, res) => {
        // Each request makes the process write to the terminal it was started in, there or not.
        let wrote = 'ok';
        try { process.stderr.write('a line for the terminal\n'); } catch (e) { wrote = e.code; }
        log({ asked: req.url, wrote });
        res.end('up');
        if (req.url === '/stop') setTimeout(() => process.exit(0), 50);
      }).listen(Number(port), '127.0.0.1', () => { process.stderr.write('\nlistening\n'); });
    } else typed += ch;
  }
});
process.stdin.resume();
