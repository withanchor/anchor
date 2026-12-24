/**
 * How each priced route says it is called: x402's `bazaar` extension.
 *
 * x402 says how a seller asks for payment and not what request it serves.
 * The `bazaar` extension fills that in: the method, the shape of the query
 * or the body, and what comes back. A buyer reads it to know that a route is
 * called with POST and not GET before it pays; a directory reads it to list
 * the route. The proxy declares it for every priced route, in the form the
 * official `@x402/extensions` package gives it. It is built here by hand,
 * so that a seller installs nothing more; the tests hold it to that
 * package's own builder and to its own check, byte for byte.
 *
 * What is declared comes from the route's own configuration:
 *
 *   method        always: the route has exactly one
 *   inputSchema   a JSON Schema file for the query (GET, DELETE) or the
 *                 JSON body (POST, PUT, PATCH)
 *   outputSchema  a JSON Schema file for the answer
 *
 * A declaration carries an example beside each schema, and a directory may
 * check the one against the other. The example is the schema's own first
 * `examples` entry. So:
 *
 *   - An input schema that requires fields and gives no example that has
 *     them is not declared: the route says its method only, and the
 *     declaration's `problems` say why. An empty example would contradict
 *     the schema, and a directory that checks would drop the route.
 *   - An output is declared only with an example, as the official package
 *     does it.
 *   - Beyond the fields a schema requires, an example is not checked
 *     against its schema here: that needs a JSON Schema validator, which
 *     the seller does not carry.
 *
 * Everything here is the seller's own text, published in every 402 answer.
 * Nothing in it is ever followed as an instruction by Anchor.
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { SellerRoute } from './config.ts';

/** The extension's name in a 402 answer's `extensions`. */
export const BAZAAR = 'bazaar';

/**
 * The most one schema may be, in bytes, once its spacing is removed. A
 * route's schemas travel in the PAYMENT-REQUIRED header of every 402 answer,
 * and the official buyer client sends them back inside its payment. With
 * both at this size that header stays near 6 KB, and the payment's under
 * the 8 KB that nginx takes for one request header by default.
 */
export const MAX_SCHEMA_BYTES = 1024;
/** A file larger than this is not read at all. */
const MAX_SCHEMA_FILE_BYTES = 16 * MAX_SCHEMA_BYTES;

const QUERY_METHODS = ['GET', 'HEAD', 'DELETE'];
const BODY_METHODS = ['POST', 'PUT', 'PATCH'];

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A route's schema files, read. */
export interface RouteSchemas {
  input?: Json;
  output?: Json;
}

/** A schema file could not be used. The message says which and why, for the person who runs the seller. */
export class SchemaRefused extends Error {}

const tooLarge = (what: string, path: string, size: number): string =>
  `${what}: ${path.slice(0, 200)} is ${size} bytes without its spacing, and a schema is at most ${MAX_SCHEMA_BYTES}. It is sent with every 402 answer`;

/**
 * Read one schema file a route names. The path is relative to the folder of
 * the seller's configuration and stays inside it: what the file holds is
 * published to anyone who asks the route its price.
 */
export function readSchema(configFile: string | undefined, path: string, what: string): Json {
  if (configFile === undefined) throw new SchemaRefused(`${what} names a file, ${path.slice(0, 200)}, and this configuration was not read from a file, so there is no folder to find it in`);
  const folder = dirname(resolve(configFile));
  if (isAbsolute(path)) throw new SchemaRefused(`${what} must be a path inside the seller's folder, such as schemas/search-in.json, not an absolute one`);
  const file = resolve(folder, path);
  const inside = relative(folder, file);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) throw new SchemaRefused(`${what} must be a file inside the seller's folder: ${path.slice(0, 200)} is not`);
  let text: string;
  try {
    const size = statSync(file).size;
    if (size > MAX_SCHEMA_FILE_BYTES) throw new SchemaRefused(tooLarge(what, path, size));
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error instanceof SchemaRefused) throw error;
    throw new SchemaRefused(`${what}: ${path.slice(0, 200)} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SchemaRefused(`${what}: ${path.slice(0, 200)} is not JSON`);
  }
  if (!isObject(parsed)) throw new SchemaRefused(`${what}: ${path.slice(0, 200)} must hold a JSON Schema, which is an object`);
  const size = Buffer.byteLength(JSON.stringify(parsed));
  if (size > MAX_SCHEMA_BYTES) throw new SchemaRefused(tooLarge(what, path, size));
  return parsed;
}

/** Both schema files of a route, read. Throws `SchemaRefused`. */
export function readRouteSchemas(configFile: string | undefined, route: SellerRoute, at: string): RouteSchemas {
  return {
    ...(route.inputSchema === undefined ? {} : { input: readSchema(configFile, route.inputSchema, `${at}.inputSchema`) }),
    ...(route.outputSchema === undefined ? {} : { output: readSchema(configFile, route.outputSchema, `${at}.outputSchema`) }),
  };
}

/** A schema's own first example, if it gives one. */
function exampleOf(schema: Json): { value: unknown } | undefined {
  const { examples } = schema;
  return Array.isArray(examples) && examples.length > 0 ? { value: examples[0] } : undefined;
}

/** What a priced route declares of how it is called. */
export interface RouteDeclaration {
  /** The `bazaar` extension as it is sent: `{ info, schema }`. */
  extension: { info: Json; schema: Json };
  /** What it says, in a few words, for a person. */
  said: string;
  /** What the route's configuration names and the declaration leaves out, each with why. Empty when nothing is. */
  problems: string[];
}

/** Why a route's input schema is left out of its declaration, or undefined when it is declared. */
function inputProblem(input: Json): string | undefined {
  const example = exampleOf(input);
  if (example !== undefined && !isObject(example.value)) return 'its first example is not an object';
  const required = Array.isArray(input.required) ? input.required.filter((name): name is string => typeof name === 'string') : [];
  const given = example === undefined ? {} : (example.value as Json);
  const missing = required.filter((name) => !Object.hasOwn(given, name));
  if (missing.length === 0) return undefined;
  const names = missing.slice(0, 5).join(', ').slice(0, 200);
  return example === undefined ? `it requires ${names} and gives no example. Add "examples": [ { ... } ] with one valid input` : `its first example lacks ${names}, which it requires`;
}

/**
 * The `bazaar` declaration of one priced route: the same value as
 * `declareDiscoveryExtension` of `@x402/extensions/bazaar` gives, with the
 * method set, since each route here has exactly one.
 */
export function declarationFor(route: SellerRoute, schemas: RouteSchemas = {}): RouteDeclaration {
  const body = BODY_METHODS.includes(route.method);
  const problems: string[] = [];
  const problem = schemas.input === undefined ? undefined : inputProblem(schemas.input);
  if (problem !== undefined) problems.push(`inputSchema is not declared: ${problem}`);
  const useInput = schemas.input !== undefined && problem === undefined;
  const { examples: _examples, ...inputSchema } = useInput ? schemas.input! : ({} as Json);
  const inputExample = useInput ? ((exampleOf(schemas.input!)?.value as Json | undefined) ?? {}) : {};

  const outputExample = schemas.output === undefined ? undefined : exampleOf(schemas.output);
  if (schemas.output !== undefined && outputExample === undefined) problems.push('outputSchema is not declared: it gives no example. Add "examples": [ ... ] with one answer');
  const { examples: _outputExamples, ...outputSchema } = schemas.output ?? ({} as Json);

  const input: Json = body ? { type: 'http', method: route.method, bodyType: 'json', body: inputExample } : { type: 'http', method: route.method, queryParams: inputExample };
  const inputProperties: Json = body
    ? {
        type: { type: 'string', const: 'http' },
        method: { type: 'string', enum: BODY_METHODS },
        bodyType: { type: 'string', enum: ['json', 'form-data', 'text'] },
        body: useInput ? inputSchema : { properties: {} },
      }
    : {
        type: { type: 'string', const: 'http' },
        method: { type: 'string', enum: QUERY_METHODS },
        queryParams: useInput ? { type: 'object', ...inputSchema } : { type: 'object', properties: {} },
      };
  const said = [route.method, ...(useInput ? [body ? "the JSON body's schema" : "the query's schema"] : []), ...(outputExample ? ["the answer's schema and an example"] : [])].join(', ');
  return {
    extension: {
      info: { input, ...(outputExample === undefined ? {} : { output: { type: 'json', example: outputExample.value } }) },
      schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          input: { type: 'object', properties: inputProperties, required: body ? ['type', 'method', 'bodyType', 'body'] : ['type', 'method'], additionalProperties: false },
          ...(outputExample === undefined ? {} : { output: { type: 'object', properties: { type: { type: 'string' }, example: outputSchema }, required: ['type'] } }),
        },
        required: ['input'],
      },
    },
    said,
    problems,
  };
}
