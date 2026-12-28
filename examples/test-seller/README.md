# Anchor's test seller

A tiny API and a seller in front of it, for trying a first payment with
Anchor, the open-source payments engine. It is sold for test money only:
nothing here costs or earns real money, and it does not start on a network
that has any.

It is not running anywhere yet. This folder is the program, its tests and
the files a server needs; putting it on a server is a step of its own, below.

## What it sells

| Route | Answer | Price |
|---|---|---|
| `GET /hello` | One line of plain text | 0.005 USDC, or 0.005 OUSD |
| `POST /echo` | The size and the SHA-256 of the body sent, up to 1024 bytes | 0.005 USDC, or 0.005 OUSD |
| `GET /` | What this is, in a few lines | free |

Both priced routes are sold two ways from one process and one address: over
x402 on Base Sepolia, in USDC, and over MPP on Tempo's test network
(Moderato), in OUSD. The answer is the same either way. For `GET /hello` it
is this line, every time:

```
It worked. You paid with test money, and this line is what you bought.
```

`POST /echo` never sends the body back: it says how many bytes arrived and
their SHA-256, so a buyer can see the body arrived whole and nobody can make
this seller say words of their choosing.

The price is 0.005 and not 0.01 for a reason. Over MPP the buyer pays the
network fee, and Anchor's buyer counts the most that fee can cost (0.000576
OUSD on the test network) against the rule. At 0.005 a purchase counts at
most 0.005576, so a rule of 0.01 a payment covers it both ways.

## What it is made of

- `api.ts` is the API. It knows nothing about payments, listens on this
  machine only, calls nothing and keeps nothing.
- `seller.ts` writes the seller's file, the one `withanchor sell init`
  writes with what a person adds by hand (MPP, where it listens, smaller
  limits), and then runs `withanchor sell start` on it. Selling is done by
  `@withanchor/seller`, as for any seller: there is no second implementation
  here.
- `main.ts` runs it until Ctrl-C.

It holds no key. A seller is paid at an address, and the two addresses are
settings with no default: `TEST_SELLER_PAY_TO` for Base Sepolia and
`TEST_SELLER_MPP_PAY_TO` for Tempo. With either one missing it starts
nothing and writes nothing. A key typed where an address goes is refused and
not repeated. `TEST_SELLER_DATA` names the folder for the seller's file,
both sales ledgers and the kept answers, and has no default either.
`.env.example` lists every setting with one line each.

## Run it locally

Node 22.18 or newer, from the root of the repository, after `npm ci`.

1. Copy `examples/test-seller/.env.example` to `examples/test-seller/.env`
   and fill in the two addresses (of a test wallet you hold; `withanchor
   wallet` shows yours) and a folder for `TEST_SELLER_DATA`, such as
   `./.anchor/test-seller`.
2. Start it:

   ```bash
   node --env-file=examples/test-seller/.env examples/test-seller/main.ts
   ```

   It prints where it listens (`http://127.0.0.1:4021` unless set otherwise)
   and, once the facilitator has answered, that priced routes are open. It
   reaches the x402 facilitator and the two test networks, and nothing else.
3. In a second terminal, read the price, which pays nothing:

   ```bash
   npx @withanchor/cli@beta quote http://127.0.0.1:4021/hello
   npx @withanchor/cli@beta quote http://127.0.0.1:4021/hello --network tempo-moderato
   ```

4. Buy it, with a test wallet and a rule that allow it (`withanchor init`,
   then a rule that names the address above or may pay any seller):

   ```bash
   npx @withanchor/cli@beta fetch http://127.0.0.1:4021/hello --max 0.01
   ```

   It prints the line. Over MPP, the same command with the settings for
   Tempo (`--profile` or `--env`; the docs page "MPP" says what they hold).

The tests are offline and run with the rest: `npm test`, or alone with
`node --test examples/test-seller/test/*.test.ts`.

## Putting it on a server

Nothing here has been run on a server. These are the steps for the owner,
for a server that already has Docker and an HTTPS front (Traefik, as for the
site). `test-seller.example` stands for the host name, which is not chosen
yet and is in no file but the front's route.

Decide first:

- the address to be paid on Base Sepolia, and the one on Tempo's test
  network. Addresses of a test wallet whose key is kept somewhere else: the
  server never holds a key;
- the host name, and a DNS record for it that points at the server;
- that the HTTPS front is the one on the server already. If its container is
  not named `dokploy-traefik`, or its network not `dokploy-network`, change
  those two names in `deploy/compose.yml`.

Then:

1. On the server, get the repository at the commit to run (a clone, or a
   clean export of it). The image is built from the repository, not from the
   packages on npm, so it runs exactly that commit.
2. Copy `examples/test-seller/.env.example` to
   `examples/test-seller/deploy/.env` and fill in `TEST_SELLER_PAY_TO` and
   `TEST_SELLER_MPP_PAY_TO`. Leave the rest empty: the compose file sets the
   folder, the port and the front. The file holds nothing secret, and git
   ignores it.
3. Build and start it:

   ```bash
   docker compose -f examples/test-seller/deploy/compose.yml up -d --build
   ```

   It runs as user 10001, not root, publishes no port on the host, and
   keeps its data on the volume `test-seller-data`. It sees the server's
   process ids (`pid: host`), and so the names and arguments of the programs
   that run there: a sales ledger's lock names its writer by process id, and
   only so does the seller start again by itself after a power cut.
4. Read its log: `docker logs anchor-test-seller`. It must say that it
   listens, name both networks and both addresses, and say that priced
   routes are open and that they take MPP payments. Those two lines come
   once the x402 facilitator and Tempo's endpoint have answered: the seller
   reaches out to the facilitator and to the public endpoints of the two
   test networks, and to nothing else. A line that the front could not be
   looked up means the front's name in the compose file is wrong.
5. Copy `deploy/traefik-test-seller.yml` to the front's dynamic
   configuration folder, with the real host name in place of
   `test-seller.example` in both rules. The front asks for the certificate
   when it reads the file, so the DNS record must be there first.

Check afterwards, from your own machine:

6. The free route answers over HTTPS, and an unpaid request is asked to
   pay: `curl https://test-seller.example/` prints what the seller is, and
   `curl -si https://test-seller.example/hello` answers 402 with a
   `payment-required` header and
   `www-authenticate: Payment realm="test-seller.example"`.
7. A quote each way, which pays nothing. The first must say 0.005 USDC on
   base-sepolia, paid to the first address. The second must say 0.005576
   OUSD on tempo-moderato, of which 0.005 to the seller and at most 0.000576
   for the network fee, paid to the second address.

   ```bash
   npx @withanchor/cli@beta quote https://test-seller.example/hello
   npx @withanchor/cli@beta quote https://test-seller.example/hello --network tempo-moderato
   ```

8. The seller's own check of itself, run in the container:

   ```bash
   docker exec anchor-test-seller node packages/cli/src/main.ts sell check --config /data/seller.json --url https://test-seller.example
   ```

9. One test purchase each way, with a test wallet. Each prints the line
   above; the second is run with the settings for Tempo.

   ```bash
   npx @withanchor/cli@beta fetch https://test-seller.example/hello --max 0.01
   npx @withanchor/cli@beta fetch https://test-seller.example/hello --max 0.01 --profile YourTempoProfile
   ```

10. The two sales are in the ledgers, each confirmed once its chain shows it
    at its finalised block (minutes on Base Sepolia):

    ```bash
    docker exec anchor-test-seller node packages/cli/src/main.ts sell earnings --config /data/seller.json
    ```

11. Restart it (`docker restart anchor-test-seller`) and run step 10 again:
    the same two sales are there. Then once as a power cut would do it:
    `docker kill anchor-test-seller`, then `docker start anchor-test-seller`.
    It must start, and the same two sales are there.

The seller looks the front's address up when it starts, and not again. If
the front's container is made again and gets another address, restart the
seller (`docker restart anchor-test-seller`): until then it does not
believe the front, names an `http://` address in its 402 answers, and
counts every buyer as one source for its rate limit.

To change an address later, give the seller a new volume as well: a sales
ledger is bound to its network and its address for good, and the seller does
not start on a ledger made for another. To stop it:
`docker compose -f examples/test-seller/deploy/compose.yml down`, which
keeps the volume.

## What it does not do

- Real funds, on any network. The refusal is in `seller.ts` and held by a
  test.
- Redelivery over MPP. A buyer over x402 that lost the answer is sent it
  again for the same payment, for a day; over MPP the seller keeps no answer
  to send again, as for every Anchor seller today.
- Refunds worth anything: test money is worth nothing.
