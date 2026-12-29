---
title: "On a server of your own"
description: "withanchor sell setup --deploy: the files that run a seller on a Linux server you rent, with HTTPS in front of it."
---

Anchor, the open-source payments engine, sells an API through a proxy that
listens on one machine. For buyers anywhere, it has to run on a server with
HTTPS in front. `withanchor sell setup --deploy <domain>` writes the files for
that. The server is yours: Anchor hosts nothing.

It comes with version 0.2.0. This page is about test networks; for real money
the command is [another one](/docs/sell-real-funds/#on-a-server). **Nobody has run
these files on a server yet**: see [what is tested](#what-is-tested).

```bash
withanchor sell setup --deploy api.example.com
```

If you have a seller already, made with [`sell setup`](/docs/sell-setup/) or
[step by step](/docs/sell/), this asks nothing and copies its file. If not, it
asks what `sell setup` asks and writes that file first. Then it writes a
folder, says what to do with it, and ends. It starts nothing and contacts
nobody, your API included.

## What is in the folder

| File | What it is |
|---|---|
| `compose.yml` | Starts the proxy and the HTTPS front, again too after a crash or a reboot |
| `Caddyfile` | The HTTPS front, [Caddy](https://caddyserver.com/): your domain, passed to the proxy |
| `image/Dockerfile` | The proxy: `@withanchor/cli` from npm, at the version of the command that wrote it |
| `data/` | Your `seller.json` and the examples it names |
| `.gitignore` | Keeps `data` and `.env` out of git |
| `.env.example` | The names of the credentials the proxy needs, if it needs any |

Your sales, the kept answers, the MPP secret and the value of a credential are
never copied. The server makes its own sales ledgers and MPP secret in `data`
at the first start.

The folder is `anchor-seller-<domain>`, where you run the command, or the one
you name with `--deploy-to <folder>`. A folder that holds anything else is
refused, and nothing in it is replaced.

## On the server

It has to be Linux, with Docker and its compose plugin. The command prints
these steps with your own names in them.

1. **DNS.** Add an A record for the domain with the server's IPv4 address.
   Add an AAAA record only if the server has an IPv6 address.
2. **Ports.** Open TCP 80 and 443 to the internet. Nothing else on the server
   may use them.
3. **Copy the folder**, for instance with `scp -r`.
4. **Credentials**, if there are any: copy `.env.example` to `.env` there and
   put each value between the quotes. `docker compose config` prints them, so
   show its output to nobody.
5. **Start.** The first line is needed once. It gives `data` to the proxy's
   own user, 10001. If you are root, leave out `sudo`.

   ```bash
   sudo chown -R 10001:10001 data
   docker compose up -d --build
   ```

6. **Check**, from your own machine:

   ```bash
   withanchor sell check --url https://api.example.com
   ```

Caddy gets the certificate by itself, from Let's Encrypt or ZeroSSL. Running
it accepts their terms.

## Where your API runs

The proxy uses the server's own network. An API at `http://127.0.0.1:8080` in
your seller's file is then the one at that address **on the server**, so it
has to run there, and not on port 80 or 443. For an address in a private
network, the server has to be in that network. An `http://` address anywhere
else is not encrypted on the way.

If your API is in a container on the same server, publish its port on
`127.0.0.1` there.

## Afterwards

Run these on the server, in the folder:

```bash
docker compose exec proxy withanchor sell earnings --config /data/seller.json
docker compose logs proxy
docker compose down
```

- **`docker compose down` stops it.** `data` is a folder and not a volume of
  Docker's, so it stays, also with `-v`.
- **Back up `data`**, and never run a second seller on a copy of it: each
  would know only its own sales.
- **To change the seller**, edit `data/seller.json` there and run
  `docker compose restart proxy`. Leave `listen` on `127.0.0.1`: with another
  address the proxy could be reached without the front.
- **To update**, change the version in `image/Dockerfile`, then run
  `docker compose build --pull && docker compose pull front && docker compose up -d`.
- **To refund** an x402 sale, pay the buyer from a wallet of your own and
  record it on the server with
  `docker compose exec proxy withanchor sell refund <sale> --sent <transaction> --config /data/seller.json`.
  The server has no signer and holds no key. An MPP sale is
  [paid back by hand](/docs/sell-mpp/), and nothing records it.

## What the files hold to

- **Only the front is reached from outside.** The proxy listens on
  `127.0.0.1`. A seller's file that says otherwise is refused.
- **A buyer cannot write its own address.** Caddy sets `X-Forwarded-For`,
  `X-Forwarded-Proto` and `Host` itself, so each buyer is counted by its own
  address and the price names your `https://` address. If you put another
  service in front of Caddy, such as a CDN, all buyers count as that one.
- **Caddy does not give up first.** No limit on time is set in it. The proxy
  has [its own](/docs/sell-limits/).
- **Little to misuse.** The proxy does not run as root and has no
  privileges. The front has one, for ports 80 and 443. No wallet key is
  passed to either.
- **The proxy sees the server's process ids** (`pid: host`). A sales ledger
  has one writer, named by its process id in a lock file beside it. With
  ids of its own a container gets the same one at each start, and after a
  power cut it would take its own old lock for a running writer.

If the ids say that the old writer still runs, because the server has given
its id to another process, the proxy does not start, and `docker compose logs
proxy` says so. Make sure that no other seller uses `data`, then remove the
`.lock` file it names.

If the connection breaks after a buyer has sent a payment, Anchor's buyer
does not pay again. It counts the payment as unknown and asks the chain.

## What is tested

[`packages/cli/test/sell-deploy.test.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/test/sell-deploy.test.ts)
runs the command, copies the folder and starts the real proxy from the copy.
It sells over x402 and MPP, is started again with the locks a power cut
leaves, and keeps both sales ledgers and the MPP secret. A stand-in for the
front sets the headers the Caddyfile names. `docker compose config` reads the
compose file.

Not tried: the image, Caddy with this file, a server, a certificate. The API,
the facilitator and both chains are stand-ins.
