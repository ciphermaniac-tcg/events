// The Mac app's side of the site's pages (mac_page.rs), called with the
// app's invoke. The window shows once the page has drawn real content, a
// right click gets the system's text menu or none, never the browser's,
// Edit > Find goes to the page's own search, signing out drops what the Mac
// kept for the account, and the app keeps the page's address as it changes,
// to open there again.
(invoke => {
  // Real content: a heading in the page and no skeleton, told two frames on,
  // once that has been drawn (the Android shell's "shown").
  let shown = false;
  const observer = new MutationObserver(() => queue());
  const showWhenReady = () => {
    const main = document.querySelector('main.page');
    if (shown || !main?.querySelector('h1, h2')?.textContent.trim() || main.querySelector('.skeleton')) return;
    shown = true;
    observer.disconnect();
    requestAnimationFrame(() => requestAnimationFrame(() => invoke('page_shown')));
  };
  let queued = false;
  const queue = () => {
    if (!queued) {
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        showWhenReady();
      });
    }
  };
  const start = () => {
    queue();
    observer.observe(document.documentElement, { childList: true, subtree: true });
  };
  // The system's text menu (Look Up, Copy, Paste, spelling) in a field, or
  // on text that was selected before the click; none on a link or anywhere
  // else, as in an app, rather than WebKit's Download Linked File and the
  // rest. A right click selects the word under it before the menu is asked
  // for, so what was selected is read as the press starts, and that word is
  // let go again when no menu shows.
  let selected = false;
  addEventListener('mousedown', () => (selected = Boolean(window.getSelection()?.toString().trim())), true);
  document.addEventListener('contextmenu', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, [contenteditable]') || (selected && !target?.closest('a[href]'))) return;
    event.preventDefault();
    if (!selected) window.getSelection()?.removeAllRanges();
  });
  // The page's address, tab included, each time the site moves without
  // loading, so a launch opens where the last one left off.
  let address = location.href;
  const moved = () => {
    if (location.href !== address) {
      address = location.href;
      invoke('page_address', { url: address });
    }
  };
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name];
    history[name] = function (...args) {
      const result = original.apply(this, args);
      moved();
      return result;
    };
  }
  addEventListener('popstate', moved);
  // Signing out leaves the next person on a shared Mac nothing of the
  // account: TOM's marks and the files matched to events, setup drafts,
  // decklists, and which player it was. The site then opens its home, which
  // the app keeps as the page to reopen.
  const accountKeys = /^cm-(tom-|tdf-write:|event-setup:|decklist:|tournament-(me|not-me|player|report):)/;
  const fetchFirst = window.fetch;
  window.fetch = async function (...args) {
    const answer = await fetchFirst.apply(this, args);
    if (answer.ok && new URL(args[0]?.url ?? args[0], location.href).pathname === '/api/auth/logout') {
      for (const store of [localStorage, sessionStorage]) {
        for (const key of Object.keys(store).filter(key => accountKeys.test(key))) store.removeItem(key);
      }
    }
    return answer;
  };
  // Edit > Find (menu.rs): the page's own search where it shows one, the
  // open dialog's over the page's. Whether there is one is told as it
  // changes, a moment after the page does, so Find dims without one.
  const search = () =>
    [...(document.querySelector('dialog[open]') ?? document.querySelector('main'))?.querySelectorAll('input[type="search"]') ?? []].find(
      input => input.offsetParent
    );
  addEventListener('cm-app-find', () => {
    const field = search();
    field?.focus();
    field?.select();
  });
  // TOM > Write results to .tdf (menu.rs) dims too where the page shows no
  // TOM head: a TOM-run event's console, with TOM on.
  let told = null;
  let looking = 0;
  const look = () => {
    looking = 0;
    const page = { has: Boolean(search()), tom: Boolean(document.querySelector('.tm-tom-status')) };
    if (JSON.stringify(page) !== told) invoke('page_find', JSON.parse((told = JSON.stringify(page))));
  };
  // A page back from the back-forward cache tells it again: the app took it
  // for a new page, with neither, as it committed.
  addEventListener('pageshow', event => {
    if (event.persisted) {
      told = null;
      look();
    }
  });
  const watchSearch = () => {
    look();
    new MutationObserver(() => (looking ||= setTimeout(look, 250))).observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'hidden', 'open'],
    });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
    document.addEventListener('DOMContentLoaded', watchSearch, { once: true });
  } else {
    start();
    watchSearch();
  }
})
