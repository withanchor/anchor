/**
 * The process the wrapper's tests kill: `openAnchor` with the settings of its
 * environment, one `fetch`, and what came of it as JSON on standard output.
 * Not a test file.
 */
import { openAnchor, PaymentError } from '@withanchor/fetch';

const { url, max, intentId } = JSON.parse(process.argv[2]!) as { url: string; max: string; intentId?: string };
const anchor = await openAnchor({ log: (line) => console.error(line) });
try {
  const response = await anchor.fetch(url, { maxAmount: max, ...(intentId === undefined ? {} : { intentId }) });
  console.log(JSON.stringify({ body: await response.text(), payment: response.payment }));
} catch (error) {
  if (!(error instanceof PaymentError)) throw error;
  console.log(JSON.stringify({ refused: error.message, paid: error.paid, state: error.state, reference: error.reference }));
} finally {
  await anchor.close();
}
