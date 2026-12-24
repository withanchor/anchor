/**
 * The HTTP method a seller says its resource is called with.
 *
 * x402 says how a seller asks for payment and how a buyer pays. It does not
 * say what the request underneath looks like. A seller may say that in the
 * `bazaar` extension, under `extensions.bazaar.info.input`: a `method`, and
 * for a request that carries a body, a `bodyType` and a `body`. The same
 * extension is in a seller's 402 answer and in a directory's listing of it.
 *
 * This adapter sends one kind of request: a GET with no body. A seller that
 * asks for payment on a GET while declaring that it is called another way
 * could take the money and hand back nothing useful, so `quote` and `pay`
 * refuse it before anything is signed, and `find` marks its listing.
 *
 * Everything read here was written by somebody else. Only a method that is a
 * short word is ever repeated; anything else is described, not quoted.
 */
import { isObject } from './text.ts';

/** The methods this adapter sends, for the unpaid question and for the paid request alike. */
export const SENT_METHODS: readonly string[] = ['GET', 'POST'];

/** `extensions.bazaar.info.input`, where the bazaar extension says how the resource is called. */
function declaredInput(extensions: unknown): Record<string, unknown> | undefined {
  const bazaar = isObject(extensions) ? extensions.bazaar : undefined;
  const info = isObject(bazaar) ? bazaar.info : undefined;
  const input = isObject(info) ? info.input : undefined;
  return isObject(input) ? input : undefined;
}

/** The method the extension declares, upper case, when it is a short word. Otherwise undefined. */
export function declaredMethod(extensions: unknown): string | undefined {
  const method = declaredInput(extensions)?.method;
  return typeof method === 'string' && /^[A-Za-z]{1,10}$/.test(method) ? method.toUpperCase() : undefined;
}

/** What a seller declares that a GET with no body is not. */
export interface OtherCall {
  /** The method it declares, upper case, when that is a short word. */
  method?: string;
  /** Words that finish "is called with ...": that method, or a description of what was declared. Never the seller's own text. */
  calledWith: string;
}

const given = (value: unknown) => value !== undefined && value !== null;

/**
 * How the extension says the resource is called, when that is not the way
 * this adapter calls it. Undefined when it declares GET, in either case, or
 * declares neither a method nor a body: such a seller is paid as before.
 *
 * A declared method decides alone. With none, a declared `bodyType` or
 * `body` means the request carries a body, which a GET here never does.
 */
export function otherCall(extensions: unknown, sent: 'GET' | 'POST' = 'GET'): OtherCall | undefined {
  const input = declaredInput(extensions);
  if (!input) return undefined;
  if (given(input.method)) {
    const method = declaredMethod(extensions);
    if (method === sent) return undefined;
    return method === undefined ? { calledWith: `a method that is not ${sent}` } : { method, calledWith: method };
  }
  // A body and no method is a POST by the official packages' own reading. A POST is what it asks for.
  if (sent === 'POST') return undefined;
  return given(input.bodyType) || given(input.body) ? { calledWith: 'a request body' } : undefined;
}

/**
 * For a listing, before any request is chosen: how it says it is called, if
 * that is with a method this adapter does not send at all. A listing that
 * declares GET, POST, a body, or nothing can be paid for, with the request it
 * describes.
 */
export function unsentCall(extensions: unknown): OtherCall | undefined {
  const input = declaredInput(extensions);
  if (!input || !given(input.method)) return undefined;
  const method = declaredMethod(extensions);
  if (method === undefined) return { calledWith: `a method that is not ${SENT_METHODS.join(' or ')}` };
  return SENT_METHODS.includes(method) ? undefined : { method, calledWith: method };
}
