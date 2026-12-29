/**
 * Plays the payment on the landing page (components/landing/Run.astro). It is
 * a drawing: it asks nothing of any network. The states are the engine's, in
 * the order the engine writes them, and a killed payment is found again the
 * way the engine finds it: by asking the chain, never by sending again.
 *
 * It runs by itself only while it is on the screen, can be paused, and with
 * reduced motion waits for the reader to press something.
 */
const BUYS = [
  { item: 'pool data', price: 5 },
  { item: 'a web search', price: 7 },
  { item: 'the weather', price: 2 },
  { item: 'a market report', price: 50 },
  { item: 'a translation', price: 3 },
  { item: 'a company profile', price: 8 },
] as const;
/** The rule that `setup` offers allows 0.01 a payment. Prices here are thousandths. */
const MOST = 10;
const LINES = 6;
const START = 'Kill the process just after the money is sent. That is when other payers pay twice.';

function play(root: HTMLElement): void {
  const find = <T extends HTMLElement>(name: string) => root.querySelector<T>(`[data-run-${name}]`)!;
  const [item, price, steps, ledger, said, paidCount, killCount] = ['item', 'price', 'steps', 'ledger', 'said', 'paid', 'kills'].map((name) => find(name)) as HTMLElement[];
  const [pause, kill] = [find<HTMLButtonElement>('pause'), find<HTMLButtonElement>('kill')];
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');

  let paused = still.matches;
  let seen = false;
  /** Set by the button, until the payment that is on its way has been killed. */
  let wanted = false;
  let paid = 0;
  let kills = 0;

  const at = (step: number) => (steps!.dataset.at = String(step));
  const is = (state: string) => (root.dataset.is = state);
  const say = (text: string) => (said!.textContent = text);
  function write(what: string, state: string, kind?: string): void {
    const line = document.createElement('li');
    for (const text of [what, state]) line.append(Object.assign(document.createElement('span'), { textContent: text }));
    if (kind) line.dataset.kind = kind;
    ledger!.append(line);
    while (ledger!.children.length > LINES) ledger!.firstElementChild!.remove();
  }
  function showPause(): void {
    pause.textContent = paused ? 'Play' : 'Pause';
  }

  /** Time passes only while it is looked at and not paused. A kill that is wanted cuts short what comes before it. */
  async function wait(ms: number, hold = false): Promise<void> {
    for (let left = ms; left > 0; ) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (paused || !seen || document.hidden) continue;
      left -= wanted && !hold ? 160 : 40;
    }
  }

  async function buy({ item: what, price: cost }: (typeof BUYS)[number]): Promise<void> {
    item!.textContent = what;
    price!.textContent = (cost / 1000).toFixed(3);
    is('');
    at(0);
    write(what, 'created');
    await wait(700);
    at(1);
    if (cost > MOST) {
      is('refused');
      write(what, 'rejected', 'no');
      if (!wanted) say('Refused: your rule allows 0.01 a payment. Nothing was signed.');
      await wait(2400);
      if (!wanted) say(START);
      return;
    }
    write(what, 'authorized');
    await wait(700);
    at(2);
    write(what, 'submitting');
    await wait(700);
    at(3);
    await wait(500);
    if (wanted) {
      is('dead');
      write(what, 'process killed', 'dead');
      killCount!.textContent = String(++kills);
      say('Killed. The money may have moved, and nothing is running to know.');
      wanted = false;
      await wait(2200, true);
      is('asking');
      write(what, 'unknown');
      say('Started again. The ledger says it was sending, so Anchor asks the chain and sends nothing.');
      await wait(2600, true);
      is('');
      say('The chain has the payment. Bought once, paid once.');
      kill.removeAttribute('aria-disabled');
    } else {
      write(what, 'submitted');
      await wait(500);
    }
    at(4);
    write(what, 'completed', 'done');
    paidCount!.textContent = String(++paid);
    await wait(1500);
    if (still.matches) {
      paused = true;
      showPause();
    }
  }

  pause.addEventListener('click', () => {
    paused = !paused;
    showPause();
  });
  kill.addEventListener('click', () => {
    if (kill.getAttribute('aria-disabled') === 'true') return;
    kill.setAttribute('aria-disabled', 'true');
    wanted = true;
    paused = false;
    showPause();
  });
  new IntersectionObserver(([entry]) => (seen = entry!.isIntersecting), { threshold: 0.25 }).observe(root);
  showPause();

  void (async () => {
    // What was drawn stays until it is first seen and moving.
    await wait(1200);
    ledger!.replaceChildren();
    paidCount!.textContent = killCount!.textContent = '0';
    for (let i = 0; ; i++) await buy(BUYS[i % BUYS.length]!);
  })();
}

document.querySelectorAll<HTMLElement>('[data-run]').forEach(play);
