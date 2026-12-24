/**
 * A relay that loses a paid answer on its way to the buyer, for a live run
 * of redelivery on a test network (docs/redelivery.md).
 *
 * It stands between a buyer and a seller's proxy, both on this machine, and
 * passes every request and answer through unchanged, but for this: the
 * answer to the first paid request is read whole from the seller and then
 * never sent. The buyer's connection is cut instead. The seller has settled
 * and sent all of it; the buyer has read none of it, and cannot tell whether
 * the money moved. That is the case redelivery is for.
 *
 * A request that asks for an answer again carries the same header as a paid
 * one, with an empty payment. It is passed through: only a request that
 * holds a payment has its answer lost, and only a 2xx answer counts as one.
 *
 * It holds no key, signs nothing and pays nothing. It keeps the buyer's
 * Host header, so the seller names the relay's address as the resource, and
 * the buyer is quoted the URL it asked.
 *
 *   SELLER_URL   where the seller's proxy listens (default http://127.0.0.1:4021)
 *   RELAY_PORT   where this listens, on 127.0.0.1 (default 4046; 4045 is a port fetch refuses)
 *   LOSE         how many paid answers to lose (default 1)
 *
 * One line is printed for each request, with the time, so that a run can be
 * read beside the two ledgers.
 */
import { createServer, request, type IncomingHttpHeaders } from 'node:http';

const seller = new URL(process.env.SELLER_URL ?? 'http://127.0.0.1:4021');
const port = Number(process.env.RELAY_PORT ?? 4046);
let toLose = Number(process.env.LOSE ?? 1);
if (seller.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(seller.hostname)) {
  console.error('lose-answer: SELLER_URL must be a seller on this machine, over http');
  process.exit(2);
}
if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(toLose) || toLose < 0) {
  console.error('lose-answer: RELAY_PORT must be a port and LOSE a whole number');
  process.exit(2);
}

/** What a request is: one that pays, one that asks for an answer again, or neither. */
function kindOf(headers: IncomingHttpHeaders): 'paid' | 'asks again' | 'unpaid' {
  const header = headers['payment-signature'] ?? headers['x-payment'];
  if (typeof header !== 'string') return 'unpaid';
  try {
    const said = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { payload?: unknown };
    const payload = said.payload;
    return typeof payload === 'object' && payload !== null && Object.keys(payload).length > 0 ? 'paid' : 'asks again';
  } catch {
    // Not what this relay can read: it is the seller's to refuse, and nothing of it is lost here.
    return 'unpaid';
  }
}

const say = (line: string) => console.log(`${new Date().toISOString()}  ${line}`);

const server = createServer((req, res) => {
  const kind = kindOf(req.headers);
  const what = `${req.method} ${req.url}  ${kind}`;
  const upstream = request(
    { host: seller.hostname.replace(/^\[|\]$/g, ''), port: seller.port || 80, method: req.method, path: req.url, headers: req.headers },
    (answer) => {
      const chunks: Buffer[] = [];
      answer.on('data', (chunk: Buffer) => chunks.push(chunk));
      answer.on('end', () => {
        const body = Buffer.concat(chunks);
        const status = answer.statusCode ?? 502;
        if (kind === 'paid' && toLose > 0 && status >= 200 && status < 300) {
          toLose -= 1;
          say(`${what}  seller answered ${status}, ${body.length} bytes: LOST, the buyer's connection is cut`);
          req.socket.destroy();
          return;
        }
        say(`${what}  seller answered ${status}, ${body.length} bytes: passed on`);
        res.writeHead(status, answer.headers);
        res.end(body);
      });
      answer.on('error', () => req.socket.destroy());
    },
  );
  upstream.on('error', (error) => {
    say(`${what}  the seller could not be reached: ${(error as Error).message}`);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('lose-answer: the seller could not be reached\n');
  });
  req.pipe(upstream);
});

server.listen(port, '127.0.0.1', () => {
  say(`lose-answer on http://127.0.0.1:${port}, in front of ${seller.origin}; the next ${toLose} paid answer(s) will be lost`);
});
