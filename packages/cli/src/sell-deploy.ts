/**
 * `withanchor sell setup --deploy <domain>`: a folder to copy to a server,
 * which runs a seller there with HTTPS in front of it.
 *
 *   compose.yml        the proxy and the HTTPS front, restarted by themselves
 *   Caddyfile          the front, Caddy: one host name, passed to the proxy
 *   image/Dockerfile   the proxy's image: this version of the command, from npm
 *   .gitignore         keeps `data` and `.env` out of git
 *   .env.example       the names of the credentials, where the seller has any
 *   data/              the seller's file and the examples it names. On the
 *                      server the ledgers, the kept answers and the MPP secret
 *                      are made in it
 *
 * It writes files and does nothing else: it starts nothing, reads no value of
 * a credential, and contacts nothing. For a seller with real funds only
 * `sell setup --real-funds --deploy` writes it, with two differences: the
 * state folder is inside `data`, because the sales with real funds are kept
 * there and would be gone with the container; and it says what to do about a
 * lock that is left, which with real funds no start takes over.
 *
 * What the files hold to, and why:
 *
 *   network_mode: host   from inside a container 127.0.0.1 is the container.
 *                        On the server's own network the seller's file is
 *                        right as it is: an API on the server's 127.0.0.1 is
 *                        reached, the proxy listens on 127.0.0.1 and only a
 *                        program on the server reaches it, and Caddy comes
 *                        from 127.0.0.1, which `limits.forwardedFrom` believes.
 *   pid: host            the lock of a sales ledger names its writer by
 *                        process id. In a container's own numbering the proxy
 *                        gets the same id at each start, so after a power cut
 *                        it would take its own old lock for a running writer
 *                        and never start again; and another container could
 *                        take a running writer for a gone one. With the
 *                        server's ids the lock means what it says.
 *   user 10001           a user the server does not have. With the server's
 *                        ids in view, it must not be one a person there uses.
 *   keepalive off        each request to the proxy has a connection of its
 *                        own. On one that is used again, a paid request could
 *                        meet the proxy just as it closes it.
 *   no time limit        Caddy has none on a request's body, on the proxy's
 *                        answer or on sending it. A limit there could cut off
 *                        a paid request that the proxy is still settling.
 *
 * Every value that goes into a file is a host name, a port, a version or a
 * variable's name, each held to its own form first.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { domainToASCII } from 'node:url';
import type { SellerConfig } from '@withanchor/seller';
import { plain, Stop } from './rule-terms.ts';
import type { SellerNamed } from './sell-setup.ts';
import type { SellIo } from './sell.ts';
import { UNFINISHED, writeWhole } from './whole-file.ts';

/** The user the proxy runs as on the server: none that a server has by itself. */
export const SERVER_USER = 10001;
/** Pinned to a major. The tests run on it: it is the long-term release now. */
export const NODE_IMAGE = 'node:26-slim';
export const CADDY_IMAGE = 'caddy:2-alpine';
const HERE = '127.0.0.1';

export interface Deploy {
  domain: string;
  /** Where to write, as the person named it. Left out: a folder named for the domain, where the command runs. */
  to?: string;
}

/** Names no certificate authority gives a certificate for. */
const NOT_PUBLIC = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|invalid|example|onion|arpa)$/;
const HOST_NAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;

/** The host name as it goes into the files: lower case, no dot at the end, in ASCII. Undefined when it is anything else. */
export function hostNameFrom(text: string): string | undefined {
  // What is ASCII is held to the characters of a host name before anything reads it, so that nothing is cut off and let through.
  if (/[\x00-\x7f]/.test(text.replace(/[A-Za-z0-9.-]/g, ''))) return undefined;
  const name = domainToASCII(text).toLowerCase().replace(/\.$/, '');
  return HOST_NAME.test(name) && !NOT_PUBLIC.test(name) ? name : undefined;
}

export const NOT_A_HOST_NAME = '--deploy takes a public host name and nothing else, such as api.example.com: no https://, no path, no port, no IP address, no * and not localhost';

/** Where the folder goes. */
export const folderFor = (deploy: Deploy, cwd: string): string => resolve(cwd, deploy.to ?? `anchor-seller-${deploy.domain}`);

// ---- What is there already

/** Every file in a folder, by its path from there with `/`. A link is listed and not followed. */
function filesIn(folder: string, under = ''): string[] {
  return readdirSync(join(folder, under), { withFileTypes: true }).flatMap((entry) => {
    const name = posix.join(under, entry.name);
    return entry.isDirectory() ? filesIn(folder, name) : [name];
  });
}

/**
 * Stops at a folder that holds anything but what would be written now: a
 * file of another content, or one that is none of these. The person's `.env`
 * may be there, and what a stop in the middle of a write left. Without
 * `files` nothing is known yet of what would be written, and it must be empty.
 */
export function refuseOther(folder: string, files?: ReadonlyMap<string, string>): void {
  const no = (what: string): never => {
    throw new Stop(`${folder} is there already, and ${what}. Nothing in it is ever replaced, and nothing was written there. Name another folder with --deploy-to <folder>, or move that one away and run this again`);
  };
  const there = lstatSync(folder, { throwIfNoEntry: false });
  if (there === undefined) return;
  if (!there.isDirectory()) no('is not a folder');
  let names: string[];
  try {
    names = filesIn(folder);
  } catch (error) {
    return no(`cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  for (const name of names) {
    if (files === undefined) return no('is not empty');
    if (name === '.env') continue;
    const known = files.get(name.endsWith(UNFINISHED) ? name.slice(0, -UNFINISHED.length) : name);
    if (known === undefined || !lstatSync(join(folder, name)).isFile()) return no(`holds something else, ${plain(name, 100)}`);
    if (!name.endsWith(UNFINISHED) && readFileSync(join(folder, name), 'utf8') !== known) return no(`its ${name} says something else`);
  }
}

// ---- What cannot be put on a server this way

/** The networks behind a door: an address there means nothing from anywhere else. */
const PRIVATE = new BlockList();
for (const [net, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['fc00::', 7], ['fe80::', 10]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');
const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('0.0.0.0', 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');
LOOPBACK.addAddress('::', 'ipv6');

function whereIs(api: URL): 'on that machine' | 'private' | 'elsewhere' {
  const host = api.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  const family = isIP(host);
  if (family === 0) return /(^|\.)localhost$/.test(host) ? 'on that machine' : !host.includes('.') || NOT_PUBLIC.test(host) ? 'private' : 'elsewhere';
  const kind = family === 4 ? 'ipv4' : 'ipv6';
  return LOOPBACK.check(host, kind) ? 'on that machine' : PRIVATE.check(host, kind) ? 'private' : 'elsewhere';
}

/** Files that are the seller's own and never leave it, whatever names them. */
export const NEVER_COPIED = /\.ledger\.jsonl|\.secret$|\.answers\/|\.refunds\/|(^|\/)\.env/i;

/** Why the files here would not run this seller rightly, and what to change. Undefined: they would. `realFunds`: whether the person asked for real funds. */
export function serverProblem(config: SellerConfig, realFunds = false): string | undefined {
  if (config.realFunds && !realFunds) return 'this is a seller for REAL FUNDS, and this command is for test networks only. For real funds it is "sell setup --real-funds --deploy <domain>", with the name of the test seller it was made from';
  const { host, port } = config.listen;
  if (host !== HERE) return `the proxy listens on "${plain(host, 60)}". On a server it has to listen on ${HERE}, so that nobody reaches it but through the HTTPS front. Change "listen" to { "host": "${HERE}", "port": ${port || 4021} }`;
  if (port < 1024) return `the proxy's port is ${port}. On a server it has to be one from 1024 to 65535, such as 4021: it does not run as root, and 80 and 443 are the HTTPS front's. Change it under "listen"`;
  if (!config.limits.forwardedFrom.includes(HERE)) return `"limits.forwardedFrom" does not hold "${HERE}", where the HTTPS front comes from. Without it every buyer would count as one, and the price would name an http:// address. Add it`;
  const api = new URL(config.upstream.url);
  const apiPort = Number(api.port || (api.protocol === 'https:' ? 443 : 80));
  if (whereIs(api) === 'on that machine' && (apiPort === 80 || apiPort === 443)) return `the API is on port ${apiPort} of the machine the proxy runs on, and on a server the HTTPS front needs 80 and 443. Give the API another port there, and change "upstream.url"`;
  for (const file of schemasOf(config)) {
    if (file.includes('\\')) return `the example ${plain(file, 100)} is named with \\, which a server does not read as a folder. Write it with /`;
    if (NEVER_COPIED.test(posix.normalize(file))) return `a route names ${plain(file, 100)} as an example, and that file is never copied. Name another one`;
  }
  return undefined;
}

export const schemasOf = (config: SellerConfig): string[] => [...new Set(config.routes.flatMap((route) => [route.inputSchema, route.outputSchema]).filter((file) => file !== undefined))];

// ---- The files

/** The variables whose values the proxy needs from its environment. Names only. */
const credentialsOf = (config: SellerConfig, coinbase: readonly string[]): string[] => [
  ...new Set([...Object.values(config.upstream.headersFromEnv), ...(config.facilitator.use === 'coinbase' ? coinbase : []), ...(config.saleWebhookFromEnv === undefined ? [] : [config.saleWebhookFromEnv])]),
];

/** The state folder on the server, for a seller with real funds, as the container sees it: inside `data`. */
export const SERVER_STATE = '/data/state';
/** The sales with real funds, by their path in `data`. What `salesLedgerFor` gives with that state folder. */
export const serverLedger = (config: SellerConfig): string => `state/anchor/funds/sales-${config.network.name}-${config.payTo.toLowerCase()}.ledger.jsonl`;

const compose = (domain: string, credentials: readonly string[], real: string | undefined): string => `# Anchor's seller proxy, and an HTTPS front for it, on a Linux server with Docker.
# Written by "withanchor sell setup ${real === undefined ? '' : '--real-funds '}--deploy ${domain}". ${real === undefined ? 'Test networks only.' : 'REAL FUNDS, on Base.'}
#
#   once:     sudo chown -R ${SERVER_USER}:${SERVER_USER} data
#   start:    docker compose up -d --build
#   log:      docker compose logs proxy
#   earned:   docker compose exec proxy withanchor sell earnings --config /data/seller.json
#   stop:     docker compose down
#
# Back up the folder "data": it has the seller's file and, once this has run,
# the sales, the kept answers and the secret that ties an MPP payment to its
# price. Never run a second seller on a copy of it.
${
  real === undefined
    ? ''
    : `#
# After a crash or a power cut the proxy may not start: "docker compose logs
# proxy" then names a lock. With real funds no start takes one over. Make sure
# that no other seller writes these sales, and then:
#   docker compose down
#   sudo rm data/${real}.lock
#   docker compose up -d
`
}
name: anchor-seller-${domain.replaceAll('.', '_')}

services:
  proxy:
    build: ./image
    restart: unless-stopped
    # The server's own network. The proxy listens on ${HERE} there, and only
    # the front, below, is reached from outside. Linux only.
    network_mode: host
    # The server's process ids. A sales ledger's lock names its writer by one,
    # and only so can the next start tell a writer that is gone.
    pid: host
${credentials.length === 0 && real === undefined ? '' : '    environment:\n'}${
  real === undefined
    ? ''
    : `      # The sales with real funds are kept in the state folder. Outside "data"
      # they would be gone with the container.
      XDG_STATE_HOME: ${SERVER_STATE}
`
}${
  credentials.length === 0
    ? ''
    : `      # Credentials, by name. The values are in ".env" beside this file, on this
      # server only: see .env.example. Without one, nothing starts.
${credentials.map((name) => `      ${name}: \${${name}:?is not set. Put it in .env, beside compose.yml}\n`).join('')}`
}    volumes:
      # A folder here, and not a volume of Docker's: "down -v" does not delete it.
      - { type: bind, source: ./data, target: /data }
    stop_grace_period: 30s
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "3" }

  front:
    image: ${CADDY_IMAGE}
    restart: unless-stopped
    network_mode: host
    volumes:
      - { type: bind, source: ./Caddyfile, target: /etc/caddy/Caddyfile, read_only: true }
      # The certificate and its key. Lost, they are asked for again.
      - certificates:/data
    cap_drop: [ALL]
    # For ports 80 and 443, and nothing else.
    cap_add: [NET_BIND_SERVICE]
    security_opt: ["no-new-privileges:true"]
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "3" }

volumes:
  certificates: {}
`;

const caddyfile = (domain: string, port: number): string => `# The HTTPS front: ${domain}, passed to the proxy on this server.
# Caddy gets the certificate by itself, and sends http:// on to https://.

{
	# Caddy's admin interface is off, and it keeps no copy of this file.
	admin off
	persist_config off
	servers {
		# TCP only, so the one thing to open besides port 80 is TCP port 443.
		protocols h1 h2
		# More than the proxy takes (16 KB), so that the proxy is the one to refuse.
		max_header_size 64KB
	}
}

${domain} {
	# No limit is set here on size or on time. The proxy has its own, and a
	# shorter one here could cut off a paid request that is still being settled.
	reverse_proxy ${HERE}:${port} {
		# What the proxy believes of a request, written here whatever a buyer sent.
		header_up Host ${domain}
		header_up X-Forwarded-For {remote_host}
		header_up X-Forwarded-Proto https
		transport http {
			versions 1.1
			# A connection for each request: none is met as the proxy closes it.
			keepalive off
			# The answer reaches the buyer as the proxy sent it.
			compression off
		}
	}
}
`;

const dockerfile = (version: string): string => `# The proxy: Anchor's command line, from npm, at one version.
# To update: change the version, then run
#   docker compose build --pull && docker compose pull front && docker compose up -d
FROM ${NODE_IMAGE}

# Not root, and not a user this server has. It owns the folder "data".
RUN groupadd --gid ${SERVER_USER} seller && useradd --uid ${SERVER_USER} --gid ${SERVER_USER} --create-home seller

# No package's install script is run.
RUN npm install --global --ignore-scripts @withanchor/cli@${version} && npm cache clean --force

USER ${SERVER_USER}:${SERVER_USER}
WORKDIR /home/seller

CMD ["withanchor", "sell", "start", "--config", "/data/seller.json"]
`;

const GITIGNORE = `# Never in git: the sales and the seller's own files, and the credentials.
/data/
/.env
`;

const envExample = (credentials: readonly string[]): string => `# On the server: copy this file to .env, beside compose.yml, and put each value
# between the quotes. The values stay in that file, on that server.
${credentials.map((name) => `${name}=''\n`).join('')}`;

/** A file's text with the line endings of the system it goes to. */
const onLinux = (text: string): string => text.replace(/\r\n/g, '\n');

/** Every file, by its path in the folder, in the order they are written: `compose.yml` last, so that a folder that has it is whole. */
export function serverFiles(domain: string, version: string, config: SellerConfig, sellerText: string, examples: ReadonlyMap<string, string>, credentials: readonly string[]): Map<string, string> {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Stop('the version of this command could not be read, and the server has to install the same one. Nothing was written');
  return new Map([
    ['.gitignore', GITIGNORE],
    ['data/seller.json', onLinux(sellerText)],
    ...[...examples].map(([name, text]): [string, string] => [`data/${name}`, onLinux(text)]),
    ['image/Dockerfile', dockerfile(version)],
    ['Caddyfile', caddyfile(domain, config.listen.port)],
    ...(credentials.length === 0 ? [] : [['.env.example', envExample(credentials)] as [string, string]]),
    ['compose.yml', compose(domain, credentials, config.realFunds ? serverLedger(config) : undefined)],
  ]);
}

// ---- The command

export interface DeployFrom {
  deploy: Deploy;
  named: SellerNamed;
  config: SellerConfig;
  /** The sales ledgers here, which stay here. */
  ledgers: { x402: string; mpp?: string };
  seller: typeof import('@withanchor/seller');
  version: string;
  npx: string;
  /** Whether the person asked for real funds. Without it, a seller for real funds is refused. */
  realFunds?: boolean;
}

/** Write the folder for a seller that is there, and say what to do with it. */
export function runDeploy({ deploy, named, config, ledgers, seller, version, npx, realFunds = false }: DeployFrom, io: SellIo): number {
  const { domain } = deploy;
  const problem = serverProblem(config, realFunds);
  if (problem !== undefined) throw new Stop(`${named.path}: ${problem}. The file is left as it is, and no folder was written`);
  const examples = new Map<string, string>();
  try {
    // Held to what the proxy holds them to: inside the seller's folder, JSON, and not too long.
    for (const route of config.routes) seller.readRouteSchemas(named.path, route, `the route ${route.method} ${route.path}`);
    for (const file of schemasOf(config)) examples.set(posix.normalize(file), readFileSync(join(dirname(named.path), file), 'utf8'));
  } catch (error) {
    throw new Stop(`${plain((error as Error).message)}. No folder was written`);
  }
  const credentials = credentialsOf(config, seller.CDP_VARIABLES);
  const files = serverFiles(domain, version, config, readFileSync(named.path, 'utf8'), examples, credentials);
  const folder = folderFor(deploy, io.cwd);

  let wrote = 0;
  try {
    refuseOther(folder, files);
    for (const [name, text] of files) {
      const file = join(folder, name);
      if (existsSync(file)) continue;
      mkdirSync(dirname(file), { recursive: true });
      writeWhole(file, text, 'Run this again to see what it says');
      wrote++;
      io.wrote?.(name);
    }
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (error instanceof Stop || typeof code !== 'string') throw error;
    throw new Stop(`the folder ${folder} could not be written (${code}), and is not whole. Put that right and run this again: it goes on from there`);
  }

  const here = relative(io.cwd, folder);
  const shown = here !== '' && !here.startsWith('..') && !isAbsolute(here) ? here : folder;
  const quoted = /^[A-Za-z0-9._/\\:-]+$/.test(shown) ? shown : `"${shown}"`;
  const what: Record<string, string> = {
    'compose.yml': 'starts the proxy and the HTTPS front, again too after a crash or a reboot',
    Caddyfile: `the HTTPS front, Caddy: https://${domain}, passed to the proxy`,
    'image/Dockerfile': `the proxy: @withanchor/cli ${version}, from npm`,
    '.gitignore': 'keeps data and .env out of git',
    '.env.example': 'the names of the credentials the proxy needs, with no value',
    'data/seller.json': 'the seller, as it is in your file',
  };
  const width = Math.max(...[...files.keys()].map((name) => name.length));
  io.out('');
  io.out(`${wrote > 0 ? 'WRITTEN' : 'THERE ALREADY, AS IT WOULD BE WRITTEN NOW'}, for a server of yours${config.realFunds ? ', FOR REAL FUNDS' : ''}. Nothing was started, here or anywhere, and nothing was sent.`);
  io.out('');
  io.out(`  ${folder}`);
  for (const name of [...files.keys()].reverse()) io.out(`    ${name.padEnd(width)}   ${what[name] ?? 'an example that buyers see'}`);
  io.out('');
  io.out(`On the server the folder "data" also gets the sales${config.redelivery.keepHours > 0 ? ', the kept answers' : ''}${config.mpp ? ' and the secret that ties an MPP payment to its price' : ''}.`);
  io.out('It is the one to back up. Never run a second seller on a copy of it.');
  if ([ledgers.x402, ledgers.mpp].some((ledger) => ledger !== undefined && existsSync(ledger))) io.out('The sales made on this machine were not copied. They stay here, and the server starts with none.');
  if (config.realFunds) io.out('Sell to this address from the server or from this machine, and not from both: each knows only its own sales.');

  const place = whereIs(new URL(config.upstream.url));
  const about: string[] = [];
  if (place === 'on that machine') about.push(`Your API is at ${config.upstream.url}: it has to run on that server too, at that address there.`);
  if (place === 'private') about.push(`Your API is at ${config.upstream.url}, an address in a private network: the server has to be in that network.`);
  if (place !== 'on that machine' && config.upstream.url.startsWith('http:')) about.push(`Your API is asked over http://, which is not encrypted: what passes between the server and it can be read on the way${Object.keys(config.upstream.headersFromEnv).length > 0 ? ', its credential too' : ''}.`);

  io.out('');
  io.out('What to do, in this order. The server has to be Linux, with Docker and its compose plugin:');
  const steps: string[][] = [
    [`Where your domain's DNS is kept, add a record for ${domain}: A, with the server's IPv4 address.`, 'Add an AAAA record only if the server has an IPv6 address.'],
    ['On the server, open TCP ports 80 and 443 to the internet. Nothing else may use them there.'],
    ['Copy the folder, from this machine:', `  scp -r ${quoted} you@your-server:anchor-seller`],
    ...(credentials.length === 0
      ? []
      : [['On the server, give the proxy its credentials:', '  cd ~/anchor-seller && cp .env.example .env && chmod 600 .env', `  Then put a value in .env for ${credentials.join(' and ')}.`]]),
    ['On the server, start both. The first line is needed once: it gives "data" to the proxy\'s user.', '  cd ~/anchor-seller && sudo chown -R ' + `${SERVER_USER}:${SERVER_USER} data`, '  docker compose up -d --build'],
    ['From this machine, check what buyers get. The certificate can take a minute:', `  ${npx} sell check --url https://${domain}${named.naming}`],
  ];
  steps.forEach(([first, ...rest], i) => {
    io.out(`  ${i + 1}. ${first}`);
    for (const line of rest) io.out(`     ${line}`);
  });
  if (about.length > 0) {
    io.out('');
    for (const line of about) io.out(line);
  }
  io.out('');
  io.out('Afterwards, on the server, in that folder:');
  io.out('  docker compose exec proxy withanchor sell earnings --config /data/seller.json   what it earned');
  io.out('  docker compose logs proxy    what it says');
  io.out('  docker compose down          stop it. The folder "data" stays');
  io.out('  To update: change the version in image/Dockerfile, then');
  io.out('  docker compose build --pull && docker compose pull front && docker compose up -d');
  if (config.realFunds) {
    io.out('');
    io.out('After a crash or a power cut the proxy may not start, and its log then names a lock. With real funds');
    io.out('no start takes one over. Make sure that no other seller writes those sales, and then, in that folder:');
    io.out('  docker compose down');
    io.out(`  sudo rm data/${serverLedger(config)}.lock`);
    io.out('  docker compose up -d');
  }
  io.out('');
  io.out(`Not done and not checked: the server, the DNS record, the certificate, and whether your API answers there. "sell check" in step ${steps.length} ${config.realFunds ? 'shows that buyers can pay it. It pays nothing, and no sale with real USDC has been shown to work' : 'is what shows that it works'}.`);
  return 0;
}
