/**
 * The landing page's behaviour, in plain script: the hero's code tabs, the
 * copy buttons and the FAQ accordion. The page works without it: both code
 * panels and every answer are then shown, and the copy buttons are hidden.
 */

const COPIED_FOR_MS = 1600;

/** Tabs, after the ARIA tabs pattern: arrows, Home and End move between them. */
function setUpTabs(root: HTMLElement): void {
  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const panelOf = (tab: HTMLButtonElement) => document.getElementById(tab.getAttribute('aria-controls') ?? '');

  function select(chosen: HTMLButtonElement, focus: boolean): void {
    for (const tab of tabs) {
      const on = tab === chosen;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      const panel = panelOf(tab);
      if (!panel) continue;
      panel.hidden = !on;
      panel.toggleAttribute('data-active', on);
    }
    if (focus) chosen.focus();
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => select(tab, false));
    tab.addEventListener('keydown', (event) => {
      const at = tabs.indexOf(tab);
      const to =
        event.key === 'ArrowRight' ? (at + 1) % tabs.length
        : event.key === 'ArrowLeft' ? (at - 1 + tabs.length) % tabs.length
        : event.key === 'Home' ? 0
        : event.key === 'End' ? tabs.length - 1
        : -1;
      if (to < 0) return;
      event.preventDefault();
      select(tabs[to]!, true);
    });
  }
  const first = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true') ?? tabs[0];
  if (first) select(first, false);
}

/** A polite live region, shared by the copy buttons, for screen readers. */
function liveRegion(): HTMLElement {
  let region = document.getElementById('copy-status');
  if (!region) {
    region = document.createElement('p');
    region.id = 'copy-status';
    region.className = 'visually-hidden';
    region.setAttribute('aria-live', 'polite');
    document.body.append(region);
  }
  return region;
}

/** Copy buttons: copy the target's text; if that cannot be done, select it. */
function setUpCopy(button: HTMLButtonElement): void {
  const target = document.getElementById(button.dataset.copyTarget ?? '');
  const label = button.querySelector<HTMLElement>('[data-copy-text]');
  if (!target) return;
  let timer: ReturnType<typeof setTimeout> | undefined;

  button.addEventListener('click', async () => {
    const text = (target.textContent ?? '').trim();
    const status = liveRegion();
    try {
      if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
      await navigator.clipboard.writeText(text);
      button.dataset.copied = '';
      if (label) label.textContent = 'Copied';
      status.textContent = 'Copied';
      clearTimeout(timer);
      timer = setTimeout(() => {
        delete button.dataset.copied;
        if (label) label.textContent = 'Copy';
        status.textContent = '';
      }, COPIED_FOR_MS);
    } catch {
      const selection = window.getSelection();
      selection?.removeAllRanges();
      const range = document.createRange();
      range.selectNodeContents(target);
      selection?.addRange(range);
      status.textContent = 'The command is selected. Copy it with your keyboard.';
    }
  });
}

/** The accordion: one answer open at a time, the first open on load. */
function setUpAccordion(root: HTMLElement): void {
  const buttons = [...root.querySelectorAll<HTMLButtonElement>('button[aria-controls]')];

  function open(chosen: HTMLButtonElement | undefined): void {
    for (const button of buttons) {
      const on = button === chosen;
      button.setAttribute('aria-expanded', String(on));
      const answer = document.getElementById(button.getAttribute('aria-controls') ?? '');
      if (answer) answer.hidden = !on;
      button.closest('.faq__item')?.toggleAttribute('data-open', on);
    }
  }

  for (const button of buttons) {
    button.addEventListener('click', () => {
      open(button.getAttribute('aria-expanded') === 'true' ? undefined : button);
    });
  }
  open(buttons[0]);
}

/** The rule's scale: a price, and what the example rule says to it. Its limits are those of src/data/examples.ts, in thousandths. */
function setUpScale(root: HTMLElement): void {
  const price = root.querySelector<HTMLInputElement>('[data-scale-price]');
  const amount = root.querySelector<HTMLElement>('[data-scale-amount]');
  if (!price || !amount) return;
  const show = () => {
    const asked = Number(price.value);
    const at = asked <= 5 ? 'pays' : asked <= 10 ? 'asks' : 'refuses';
    root.dataset.at = at;
    amount.textContent = (asked / 1000).toFixed(3);
    price.setAttribute('aria-valuetext', `${amount.textContent} USDC: ${root.querySelector(`[data-zone="${at}"] h3`)?.textContent}`);
  };
  price.addEventListener('input', show);
  show();
}

document.querySelectorAll<HTMLElement>('[data-scale]').forEach(setUpScale);
document.querySelectorAll<HTMLElement>('[data-tabs]').forEach(setUpTabs);
document.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach(setUpCopy);
document.querySelectorAll<HTMLElement>('[data-accordion]').forEach(setUpAccordion);
