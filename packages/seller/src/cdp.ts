/**
 * The Coinbase switch: how the proxy authenticates to Coinbase's
 * facilitator (docs/seller.md section 3, question 7).
 *
 * Read on 14 December 2026 (no page shows a last-updated date):
 *   https://docs.cdp.coinbase.com/api-reference/v2/authentication
 *   https://docs.cdp.coinbase.com/get-started/authentication/jwt-authentication
 *   https://docs.cdp.coinbase.com/x402/quickstart-for-sellers
 *   https://docs.cdp.coinbase.com/api-reference/v2/rest-api/x402-facilitator/x402-facilitator.md
 * They say: each call carries `Authorization: Bearer <JWT>`, the JWT signed
 * with the CDP API key's secret (Ed25519, or a legacy EC key), bound to the
 * call's method, host and path, valid for 2 minutes; the facilitator is
 * `https://api.cdp.coinbase.com/platform/v2/x402`, with `GET /supported`,
 * `POST /verify` and `POST /settle`; the key is held in `CDP_API_KEY_ID`
 * and `CDP_API_KEY_SECRET`. The token is made by Coinbase's own helper,
 * `generateJwt` from `@coinbase/cdp-sdk/auth` (1.64.1), not by Anchor.
 *
 * The SDK is loaded only when `coinbase` is chosen. The two values are read
 * from the environment once, when the proxy starts, and are held only in the
 * function returned here. Nothing here logs, and an error from the helper is
 * replaced by one that names the variable and quotes nothing.
 */
import { CDP_VARIABLES } from './config.ts';

type Env = Readonly<Record<string, string | undefined>>;
type AuthHeaders = { verify: Record<string, string>; settle: Record<string, string>; supported: Record<string, string> };

/** The Coinbase credential is missing or cannot sign. The message names the variable and never a value. */
export class CoinbaseCredentialError extends Error {}

/**
 * A `createAuthHeaders` for `HTTPFacilitatorClient`, for the facilitator at
 * `baseUrl`: one fresh token for each of `/verify`, `/settle` and
 * `/supported`, each bound to that call. It makes one token before it
 * returns, so a key that cannot sign stops the start.
 */
export async function coinbaseAuthHeaders(baseUrl: string, env: Env): Promise<() => Promise<AuthHeaders>> {
  const missing = CDP_VARIABLES.filter((name) => env[name] === undefined || env[name] === '');
  if (missing.length > 0) throw new CoinbaseCredentialError(`${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not set: Coinbase's facilitator needs a CDP API key, from the environment`);
  const credential = { apiKeyId: env.CDP_API_KEY_ID!, apiKeySecret: env.CDP_API_KEY_SECRET! };
  const { generateJwt } = await import('@coinbase/cdp-sdk/auth');
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/+$/, '');
  const token = async (method: string, path: string): Promise<string> => {
    try {
      return await generateJwt({ ...credential, requestMethod: method, requestHost: base.host, requestPath: `${prefix}${path}`, expiresIn: 120 });
    } catch {
      throw new CoinbaseCredentialError('CDP_API_KEY_SECRET could not sign a token: it must be the secret of a CDP API key, an Ed25519 key in base64 or an EC key in PEM');
    }
  };
  const headers = async (): Promise<AuthHeaders> => {
    const [verify, settle, supported] = await Promise.all([token('POST', '/verify'), token('POST', '/settle'), token('GET', '/supported')]);
    return { verify: { Authorization: `Bearer ${verify}` }, settle: { Authorization: `Bearer ${settle}` }, supported: { Authorization: `Bearer ${supported}` } };
  };
  await token('GET', '/supported');
  return headers;
}
