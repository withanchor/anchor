/** Runs the sample API (server.ts) until stopped. */
import { DEFAULT_PORT, startSampleApi } from './server.ts';

const port = Number(process.env.SAMPLE_API_PORT ?? DEFAULT_PORT);
const server = await startSampleApi(port);
const address = server.address();
const at = typeof address === 'object' && address ? `http://127.0.0.1:${address.port}` : String(address);
console.log(`Anchor sample API on ${at} (no price on it yet)`);
