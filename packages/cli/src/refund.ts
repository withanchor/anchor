/**
 * `withanchor sell refund <sale>`: send a buyer's money back, once
 * (docs/refunds.md).
 *
 *   sell refund <sale>                       send the refund, through the signer
 *   sell refund <sale> --sent <transaction>  record a refund made with another wallet
 *   sell refund <sale> --cancel              give up a refund that was started and not sent
 *
 * A refund is a new transfer, and a transfer cannot be taken back. So every
 * form needs a person at a terminal, who is shown the sale and types a word
 * before anything happens. No option, variable or input stands in for that
 * person.
 *
 * The command never writes in the sales ledger: the running proxy is its
 * one writer. It reads the ledger, and leaves a refund file beside it. The
 * proxy checks the chain at its finalised block and only then records the
 * refund (`@withanchor/seller`).
 *
 * Sending is done by `send`, with every guard `send` has: the signed rule,
 * the signer, the hard caps, the ledger registry and its one writer. This
 * file calls that command and reads its answer. What it adds can only stop
 * a transfer:
 *
 *   the refund file     is on disk, flushed, before the signer is asked. It
 *                       names the wallet and the ledger. A run with another
 *                       wallet or ledger is refused, because there `send`
 *                       could not know about the first.
 *   one name            the transfer is `refund-<sale id>`. `send` makes one
 *                       name one transfer, so a second run asks the chain
 *                       and sends nothing while the first is open or done.
 *   three attempts      once the chain has shown all three attempts under a
 *                       name failed, the next name is written in the file
 *                       first, and only then used.
 *
 *   exit 0   the refund was sent and the chain confirms it; or recorded; or cancelled
 *   exit 1   nothing was sent, recorded or removed, and the reason is said
 *   exit 2   the command could not be used: no person at a terminal, or the settings
 *   exit 3   the refund may have been sent and the chain has not confirmed it:
 *            do not send it any other way; run this again later
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { decimalFromUnits, hardCapFor, Ledger, MAX_ATTEMPTS, type Payment, type Sale } from '@withanchor/core';
import { assertLedgersAsRecorded, HOME } from '@withanchor/mcp';
import type { RefundFile, RefundOwed, SellerConfig } from '@withanchor/seller';
import type { ChainReader } from '@withanchor/x402';
import { madeAt, plain, wasDelivered } from './earnings.ts';
import type { PolicyIo } from './policy.ts';
import { findSale } from './receipt.ts';
import { runSend, SIGN_A_RULE, type SendAnswer, type SendIo, type SendWatch } from './send.ts';

export interface RefundIo extends PolicyIo, SendIo {
  cwd: string;
  /** For tests: the chain as it is read at the finalised block, in place of the network's endpoint. */
  sellerReach?: { finalised?: Pick<ChainReader, 'transferTo'> };
}

/** What `sell.ts` has already found: the seller, its ledger, and how this command line is run. */
export interface RefundContext {
  config: SellerConfig;
  /** The sales ledger, as a whole path. */
  ledger: string;
  sales: Sale[];
  /** `npx @withanchor/cli`, as it must be typed to reach this version. */
  npx: string;
  /** How this seller is named on the command line: ` --seller x`, ` --config file`, or nothing. */
  naming: string;
  seller: typeof import('@withanchor/seller');
}

/** The command was not written as it must be. `sell.ts` prints it with the usage. */
export class RefundUsage extends Error {}

export interface RefundArgs {
  /** What is left for `sell.ts` to read: the sale, and `--seller` or `--config`. */
  rest: string[];
  sent?: string;
  cancel: boolean;
  env?: string;
  profile?: string;
  /** How long `send` keeps asking the chain for its answer, in seconds. Left out, `send`'s own default. */
  wait?: string;
}

/** Take this command's own options out of its arguments. */
export function refundArgs(args: string[]): RefundArgs {
  const parsed: RefundArgs = { rest: [], cancel: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--cancel') {
      parsed.cancel = true;
    } else if (arg === '--sent' || arg === '--env' || arg === '--profile' || arg === '--wait') {
      const value = args[++i];
      if (value === undefined || value === '' || value.startsWith('--')) throw new RefundUsage(`${arg} needs a value`);
      if (arg === '--sent') parsed.sent = value;
      else if (arg === '--env') parsed.env = value;
      else if (arg === '--wait') parsed.wait = value;
      else parsed.profile = value;
    } else {
      parsed.rest.push(arg);
    }
  }
  if (parsed.sent !== undefined && parsed.cancel) throw new RefundUsage('--sent records a refund and --cancel gives one up: give one of them, not both');
  if (parsed.sent !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(parsed.sent)) throw new RefundUsage('--sent takes the refund\'s transaction: 0x and 64 hexadecimal digits');
  if (parsed.env !== undefined && parsed.profile !== undefined) throw new RefundUsage('--env names a settings file and --profile names a profile: give one of them, not both');
  if ((parsed.sent !== undefined || parsed.cancel) && (parsed.env !== undefined || parsed.profile !== undefined || parsed.wait !== undefined)) {
    throw new RefundUsage(`${parsed.cancel ? '--cancel' : '--sent'} sends nothing, so it takes no payment settings: leave out --env, --profile and --wait`);
  }
  if (parsed.wait !== undefined && (!/^\d{1,4}$/.test(parsed.wait) || Number(parsed.wait) > 600)) throw new RefundUsage('--wait is a whole number of seconds, from 0 to 600');
  return parsed;
}

/**
 * Whether there is nobody to ask. Said once, and nothing else is done: every
 * form of this command needs a person at a terminal, as `approve` does.
 */
export function refundNeedsPerson(io: Pick<RefundIo, 'terminal' | 'line' | 'err'>): boolean {
  if (io.terminal && io.line !== undefined) return false;
  io.err('sell refund: this needs a person at a terminal. A refund is a transfer, which cannot be taken back, and a person types a word there to make, record or cancel one. Nothing was done');
  return true;
}

const same = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
/** Two names for one file. Windows does not tell capitals apart in a path. */
const samePath = (a: string, b: string) => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));
const DAY_MS = 86_400_000;
/** The most names one refund goes through in a single run. Each is used only after the chain showed the one before failed three times. */
const MOST_NAMES = 16;

/** Run `withanchor sell refund ...` for the sale `asked` names. Returns the exit code. */
export async function runRefund(asked: string, options: RefundArgs, context: RefundContext, io: RefundIo): Promise<number> {
  const { config, sales, seller, npx } = context;
  const { token } = config.network;
  const units = (amount: string) => `${decimalFromUnits(amount, token.decimals)} ${token.label}`;
  const say = (line: string, more: string[] = []) => {
    io.err(`sell refund: ${line}`);
    for (const next of more) io.err(`             ${next}`);
  };

  // A person, at a terminal, before anything is looked at. Nothing else can say yes for them.
  const ask = io.line;
  if (refundNeedsPerson(io) || ask === undefined) return 2;

  const sale = findSale(sales, asked);
  if (!sale) {
    say(`the sales ledger ${context.ledger} holds no sale ${plain(asked, 80)}. Name a sale by its id or its transaction: "${npx} sell earnings${context.naming}" lists them. Nothing was done`);
    return 1;
  }
  const folder = seller.refundsFolderFor(context.ledger);
  const filePath = join(folder, `${sale.id}.json`);
  const again = `${npx} sell refund ${sale.id}${context.naming}`;
  const where = `${config.network.name} (${config.network.id})${config.network.realFunds ? ', REAL FUNDS' : ''}`;
  const proxyNote = 'The proxy reads the chain at its finalised block and then records the refund in the sales ledger: on its next pass if it is running, and when it next starts if it is not.';

  /** What the person is shown before they type anything. */
  const show = (owed: Pick<RefundOwed, 'amount' | 'buyer'>, heading: string) => {
    io.out(heading);
    io.out(`  amount      ${units(owed.amount)}, all the sale received`);
    io.out(`  to          ${owed.buyer}, the address that paid`);
    io.out(`  network     ${where}`);
    io.out(`  bought      ${plain(sale.request.route, 200)}, ${madeAt(sale)}`);
    io.out(`  delivered   ${wasDelivered(sale) ? 'yes' : 'no'}`);
    io.out(`  sale        ${sale.id}, ${sale.state}${sale.facts.includes('late_payment') ? ', and paid anyway after that' : ''}`);
    const made = Date.parse(madeAt(sale));
    const now = (io.now?.() ?? new Date()).getTime();
    const { windowDays } = config.refunds;
    if (!Number.isNaN(made) && now - made > windowDays * DAY_MS) {
      io.out(`  The refund window you state, ${windowDays} ${windowDays === 1 ? 'day' : 'days'}, has passed for this sale. That is yours to decide: nothing here stops a refund after it.`);
    }
  };

  // --- Give up a refund that was started ---------------------------------------

  if (options.cancel) {
    const file = seller.readRefundFile(folder, sale.id);
    if (file === undefined) {
      say(`no refund was started for sale ${sale.id}: there is no refund file to remove. Nothing was done`);
      return 1;
    }
    const keep = (why: string, more: string[] = []) => {
      say(`the refund of sale ${sale.id} is not cancelled: ${why}`, [...more, `The refund file is left as it is: ${filePath}`]);
      return 1;
    };
    if (sale.facts.includes('refunded') || sale.facts.includes('refund_sent')) return keep('the sales ledger already records it');
    if ('problem' in file) return keep(`its refund file cannot be read (${file.problem}), so nothing shows whether a transfer was sent`);
    if (file.by === 'send') {
      // Only the ledger the transfer was sent from knows whether it was. It is read, and not opened for writing.
      if (!existsSync(file.ledger!)) return keep(`the ledger it was started with, ${file.ledger}, is not there, and a ledger that is missing does not show that nothing was sent`);
      let payments: Payment[];
      try {
        if (config.network.realFunds) assertLedgersAsRecorded(io.fundsHome ?? HOME);
        payments = Ledger.read(file.ledger!, config.network);
      } catch (error) {
        return keep(`the ledger it was started with, ${file.ledger}, cannot be read (${plain((error as Error).message, 300)})`);
      }
      const under = payments.filter((payment) => payment.request.intentId !== undefined && file.transfers!.includes(payment.request.intentId));
      // `failed`: the chain showed the transfer was not made. `rejected`: the rule refused it and nothing was signed. Anything else was sent, or may have been.
      const moved = under.find((payment) => payment.state !== 'failed' && payment.state !== 'rejected');
      if (moved !== undefined) {
        const tx = moved.verifiedRef ?? moved.providerRef;
        return moved.state === 'completed'
          ? keep(`it was sent. Payment ${moved.id} is completed${tx ? `, transaction ${plain(tx, 80)}` : ''}`, [`Run "${again}" once more: it sends nothing, and notes the transaction for the proxy.`])
          : keep(`a transfer for it is open. Payment ${moved.id} is ${moved.state}, and its money may have moved`, [`Run "${again}" later: it asks the chain, and sends nothing while the transfer is open.`]);
      }
      io.out(`The refund of sale ${sale.id} was started on ${plain(file.startedAt, 40)} and not sent: the ledger ${file.ledger} shows ${under.length === 0 ? 'no transfer for it' : `${under.length} ${under.length === 1 ? 'try' : 'tries'}, and no money moved in any`}.`);
    } else {
      // A refund the person made themselves: only the chain can say it is not one.
      let found: Awaited<ReturnType<NonNullable<ChainReader['transferTo']>>>;
      const received = seller.saleReceived(sale);
      try {
        const reader = await finalisedReader(config, io);
        found = 'refused' in received ? undefined : await reader(token.address, received.buyer as `0x${string}`, received.amount, file.transaction as `0x${string}`);
      } catch (error) {
        return keep(`the chain could not be read at its finalised block (${plain((error as Error).message, 200)}), so nothing shows that ${file.transaction} is not the refund`);
      }
      if (found === 'no_receipt') return keep(`the chain has no receipt for ${file.transaction} at its finalised block yet, so it may still turn out to be the refund`);
      if (found !== undefined && !('refused' in received) && seller.refundTransferProblem(received, file, found) === undefined) {
        return keep(`the chain shows it: ${file.transaction} paid the buyer back. ${proxyNote}`);
      }
      io.out(`The refund of sale ${sale.id} was recorded on ${plain(file.startedAt, 40)} as made by ${file.transaction}, and the chain at its finalised block does not show that transaction refunding this sale.`);
    }
    io.out('Cancelling removes the refund file. The proxy then hands out this sale\'s kept answer again, for as long as it is kept.');
    if ((await ask('Type "cancel" to remove it: ')).trim() !== 'cancel') {
      say('not cancelled. Nothing was changed');
      return 1;
    }
    seller.removeRefundFile(folder, sale.id);
    io.out(`Cancelled: the refund file for sale ${sale.id} is removed. Nothing was sent.`);
    return 0;
  }

  // --- A refund, made here or recorded -----------------------------------------

  const owed = seller.refundOwed(sale);
  if ('refused' in owed) {
    say(`sale ${sale.id} cannot be refunded: ${owed.refused}. Nothing was sent`);
    return owed.later ? 3 : 1;
  }
  const started = seller.readRefundFile(folder, sale.id);
  if (started !== undefined && 'problem' in started) {
    say(`a refund of sale ${sale.id} was started, and its refund file cannot be read (${started.problem}). Nothing was sent`, [`Look at ${filePath}. While it is there, nothing shows whether a transfer was already sent.`]);
    return 1;
  }

  if (options.sent !== undefined) {
    const transaction = options.sent.toLowerCase();
    if (started !== undefined) {
      if (started.by === 'sent' && same(started.transaction, transaction)) {
        io.out(`Already recorded: ${transaction} is named as the refund of sale ${sale.id}. ${proxyNote}`);
        return 0;
      }
      say(
        started.by === 'send'
          ? `a refund of sale ${sale.id} was already started with this command, from the wallet ${started.wallet}. Nothing was recorded`
          : `sale ${sale.id} already has a refund recorded, ${started.transaction}. A sale is refunded once. Nothing was recorded`,
        [`If that one was given up, cancel it first: ${again} --cancel`],
      );
      return 1;
    }
    const refuse = (why: string) => {
      say(`${transaction} is not recorded as the refund of sale ${sale.id}: ${why}. Nothing was recorded`);
      return 1;
    };
    const used = seller.refundTransactionProblem(sale, sales, transaction);
    if (used !== undefined) return refuse(used);
    for (const other of seller.refundFileSales(folder)) {
      const file = other === sale.id ? undefined : seller.readRefundFile(folder, other);
      if (file !== undefined && !('problem' in file) && same(file.transaction, transaction)) return refuse(`it is already named as the refund of another sale, ${other}`);
    }
    let found: Awaited<ReturnType<NonNullable<ChainReader['transferTo']>>>;
    try {
      found = await (await finalisedReader(config, io))(token.address, owed.buyer as `0x${string}`, owed.amount, transaction as `0x${string}`);
    } catch (error) {
      return refuse(`the chain could not be read at its finalised block (${plain((error as Error).message, 200)})`);
    }
    if (found === 'no_receipt') {
      say(`the chain has no receipt for ${transaction} at its finalised block yet. Nothing was recorded`, ['A finalised block trails the newest by minutes. Run this again in a while.']);
      return 3;
    }
    if (found === undefined) return refuse(`at the finalised block it does not show ${units(owed.amount)} (${owed.amount} of ${token.address}) reaching ${owed.buyer}. A refund is the whole amount, in the token that was paid, to the address that paid`);
    const wrong = seller.refundTransferProblem(owed, { by: 'sent' }, found);
    if (wrong !== undefined) return refuse(wrong);

    show(owed, `Record a refund of sale ${sale.id} that was already made. This sends nothing.`);
    io.out(`  made by     ${transaction}, from ${found.from}, in block ${found.block}`);
    io.out('The chain shows that transfer. It cannot show that it was meant as this refund: that is your word.');
    if ((await ask('Type "refund" to record it: ')).trim() !== 'refund') {
      say('not recorded. Nothing was changed');
      return 1;
    }
    const file: RefundFile = { version: 1, sale: sale.id, network: config.network.id, asset: owed.asset, amount: owed.amount, buyer: owed.buyer, by: 'sent', transaction, startedAt: (io.now?.() ?? new Date()).toISOString() };
    try {
      seller.createRefundFile(folder, file);
    } catch (error) {
      if (!(error instanceof seller.RefundFileExists)) throw error;
      say(`a refund of sale ${sale.id} was started while this ran. Nothing was recorded`, [`Run "${again}" to see how it stands.`]);
      return 1;
    }
    io.out(`Recorded: ${filePath}`);
    io.out(proxyNote);
    return 0;
  }

  if (started !== undefined && started.by === 'sent') {
    say(`sale ${sale.id} already has a refund recorded, made by ${started.transaction}. A sale is refunded once. Nothing was sent`, [proxyNote]);
    return 1;
  }
  // Where funds are real, a transfer above the hard cap is refused by `send`. Said here, before the person types anything.
  const cap = hardCapFor(config.network, token.label);
  if (cap !== undefined && BigInt(owed.amount) > BigInt(cap.maxPerPayment)) {
    say(`sale ${sale.id} received ${units(owed.amount)}, and where funds are real one transfer is at most ${units(cap.maxPerPayment)}. This command cannot send it, and nothing changes that limit. Nothing was sent`, [
      `Refund it with a wallet of your own, then record it: ${again} --sent <transaction>`,
    ]);
    return 1;
  }

  show(owed, `Refund sale ${sale.id}`);
  if (started !== undefined) io.out(`  A refund of this sale was started on ${plain(started.startedAt, 40)}, from the wallet ${started.wallet}. This goes on with it: it asks the chain first, and never sends a second one.`);
  io.out('A transfer cannot be taken back.');
  if ((await ask('Type "refund" to send it: ')).trim() !== 'refund') {
    say('not sent. Nothing was changed');
    return 1;
  }

  const settings = options.env !== undefined ? ['--env', options.env] : options.profile !== undefined ? ['--profile', options.profile] : [];
  /**
   * What to sign when no rule allows this refund: the exact line, for this
   * address, this amount, one hour. `inForce`: these settings have a rule in
   * force, which `policy create` replaces only when told to.
   */
  const ruleHelp = (inForce: boolean) => [
    'A refund is a transfer, and a transfer goes only to an address that a rule you signed lists. Sign one for this refund, at a terminal:',
    `  ${npx} policy create --asset ${token.label} --max-per-payment ${owed.amount} --max-total ${owed.amount} --destination ${owed.buyer} --expires-in 1h --id refund-${sale.id}` +
      (inForce ? ' --replace' : '') +
      (settings.length > 0 ? ` ${settings.join(' ')}` : ''),
    `It allows this address, this amount, for one hour.${inForce ? ' --replace puts it in place of the rule these settings have now, which is kept beside it under a dated name.' : ''} Then run this again.`,
    `To leave your everyday rule as it is, give refunds a profile of their own: "${npx} init --profile refunds", then the line above and this command with --profile refunds.`,
  ];

  let names = started?.transfers?.length ?? 1;
  for (let round = 0; round < MOST_NAMES; round++) {
    const name = seller.refundTransferName(sale.id, names);
    let noRule: string | undefined;
    let ledgerPath: string | undefined;
    const lines: string[] = [];
    let printed: string | undefined;
    const watch: SendWatch = {
      opened: (about) => {
        if (about.network !== config.network.id) return `these payment settings are for ${about.network}, and the sale was paid on ${config.network.id}. A refund is made on the network the sale was paid on`;
        if (!same(about.token, owed.asset)) return `these payment settings pay in the token ${about.token}, and the sale was paid in ${owed.asset}`;
        if (about.amount !== owed.amount || !same(about.to, owed.buyer)) return 'the transfer is not the refund that was shown';
        const file = seller.readRefundFile(folder, sale.id);
        if (file !== undefined) {
          if ('problem' in file) return `the refund file cannot be read (${file.problem})`;
          if (file.by !== 'send') return `a refund of this sale is already recorded, made by ${file.transaction}`;
          if (!samePath(file.ledger!, about.ledger)) {
            return `this sale's refund was started with another ledger, ${file.ledger}, and these settings name ${about.ledger}. Only the ledger it was started with knows whether a transfer was already sent: run this with those settings`;
          }
          if (file.transfers!.at(-1) !== name) return 'the refund file changed while this ran';
        }
        if (!about.policy.allowedDestinations.some((listed) => same(listed, owed.buyer))) {
          noRule = `the rule these settings have does not list the buyer's address, ${owed.buyer}`;
          return noRule;
        }
        if (BigInt(about.policy.maxPerPayment) < BigInt(owed.amount)) {
          noRule = `the rule these settings have allows at most ${units(about.policy.maxPerPayment)} a payment, and the refund is ${units(owed.amount)}`;
          return noRule;
        }
        ledgerPath = about.ledger;
        return undefined;
      },
      signing: ({ wallet }) => {
        const check = (file: RefundFile) =>
          same(file.wallet, wallet)
            ? undefined
            : `this sale's refund was started from another wallet, ${file.wallet}, and the signer now signs as ${wallet}. A refund is sent from the wallet it was started with: start that signer, or cancel the refund first with "${again} --cancel"`;
        const file = seller.readRefundFile(folder, sale.id);
        if (file !== undefined) return 'problem' in file ? `the refund file cannot be read (${file.problem})` : file.by !== 'send' ? 'a refund of this sale is already recorded' : check(file);
        // On disk, whole and flushed, before the signer is asked for anything.
        const fresh: RefundFile = {
          version: 1,
          sale: sale.id,
          network: config.network.id,
          asset: owed.asset,
          amount: owed.amount,
          buyer: owed.buyer,
          by: 'send',
          wallet,
          ledger: resolve(ledgerPath!),
          transfers: Array.from({ length: names }, (_, index) => seller.refundTransferName(sale.id, index + 1)),
          startedAt: (io.now?.() ?? new Date()).toISOString(),
        };
        try {
          seller.createRefundFile(folder, fresh);
        } catch (error) {
          if (!(error instanceof seller.RefundFileExists)) throw error;
          const theirs = seller.readRefundFile(folder, sale.id);
          return theirs === undefined || 'problem' in theirs || theirs.by !== 'send' || !samePath(theirs.ledger!, fresh.ledger!) || theirs.transfers!.at(-1) !== name ? 'another run started a refund of this sale just now' : check(theirs);
        }
        io.out(`The refund file is written: ${filePath}`);
        io.out('From now on the proxy does not hand out this sale\'s kept answer.');
        return undefined;
      },
    };
    const code = await runSend([owed.buyer, decimalFromUnits(owed.amount, token.decimals), '--intent', name, '--label', name, '--json', ...settings, ...(options.wait === undefined ? [] : ['--wait', options.wait])], {
      ...io,
      watch,
      // What `send` says to a person is passed on. Its one line for a program is read here.
      out: (line) => {
        printed = line;
      },
      err: (line) => {
        lines.push(line);
        io.err(line);
      },
    });
    let answer: SendAnswer | undefined;
    try {
      answer = printed === undefined ? undefined : (JSON.parse(printed) as SendAnswer);
    } catch {
      answer = undefined;
    }
    const file = seller.readRefundFile(folder, sale.id);
    const ours = file !== undefined && !('problem' in file) && file.by === 'send' ? file : undefined;
    const startedNote = ours ? [`The refund is started and not sent. Run "${again}${settings.length > 0 ? ` ${settings.join(' ')}` : ''}" again to send it, or give it up with --cancel.`] : [];

    if (answer === undefined || answer.state === 'not_sent') {
      say('nothing was sent.', [...(noRule !== undefined ? ruleHelp(true) : lines.includes(SIGN_A_RULE) ? ruleHelp(false) : []), ...startedNote]);
      return answer === undefined ? (code === 0 ? 1 : code) : 1;
    }
    if (answer.state === 'rejected') {
      say('nothing was sent: the rule refused the transfer.', [...(/approve/.test(lines.join('\n')) ? [] : ruleHelp(true)), ...startedNote]);
      return 1;
    }
    if (answer.state === 'failed') {
      const used = answer.attempt !== undefined && answer.attempt >= MAX_ATTEMPTS;
      if (!used) {
        say('the refund was not sent, and no money moved.', startedNote);
        return 1;
      }
      // The chain showed every attempt under this name failed. The next name goes in the file first, and is used only then.
      names += 1;
      const next = seller.refundTransferName(sale.id, names);
      if (ours) seller.updateRefundFile(folder, { ...ours, transfers: [...ours.transfers!, next] });
      io.out(`All ${MAX_ATTEMPTS} attempts under the name ${name} failed, and the chain shows no money moved. Going on under ${next}${ours ? ', which is written in the refund file first' : ''}.`);
      continue;
    }
    if (answer.state === 'completed' && answer.transaction !== undefined && answer.transaction_verified === true) {
      if (!ours) {
        say(`the ledger already held a transfer under the name ${name}, sent before this command started a refund: ${answer.transaction}. Nothing was sent now, and nothing was recorded`, [
          `If that transfer is this sale's refund, record it: ${again} --sent ${answer.transaction}`,
        ]);
        return 1;
      }
      if (!same(ours.transaction, answer.transaction)) seller.updateRefundFile(folder, { ...ours, transaction: answer.transaction.toLowerCase() });
      io.out(`${answer.sent_now ? 'Refund sent' : 'The refund was already sent, and nothing was sent now'}: ${units(owed.amount)} to ${owed.buyer} on ${where}, transaction ${answer.transaction}, confirmed on the chain.`);
      io.out(proxyNote);
      return 0;
    }
    say(`the refund of sale ${sale.id} may have been sent, and the chain has not confirmed it. Do not send it any other way`, [
      `Run "${again}${settings.length > 0 ? ` ${settings.join(' ')}` : ''}" again later: it asks the chain, and sends nothing while the transfer is open.`,
      ...(ours ? [] : ['This command did not start that transfer, so there is no refund file for it.']),
    ]);
    return 3;
  }
  say(`the refund of sale ${sale.id} was not sent: ${MOST_NAMES} names for its transfer have each used their attempts. Nothing more is tried in this run`);
  return 1;
}

/** The chain as the proxy reads it for a refund: at the finalised block, on every network. */
async function finalisedReader(config: SellerConfig, io: RefundIo): Promise<NonNullable<ChainReader['transferTo']>> {
  let reader: Pick<ChainReader, 'transferTo'> | undefined = io.sellerReach?.finalised;
  if (reader === undefined) {
    const { rpcChainReader } = await import('@withanchor/x402');
    reader = rpcChainReader(config.network.rpcUrl, { chainId: config.network.chainId, chainName: config.network.name, logRange: config.network.logRange, blockTag: 'finalized' });
  }
  const read = reader.transferTo?.bind(reader);
  if (read === undefined) throw new Error('this chain reader cannot read a transfer');
  return read;
}
