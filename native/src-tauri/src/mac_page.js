// The Mac app's side of the site's pages (mac_page.rs), called with the
// app's invoke, and on the big screen with `screen`. A right click gets the
// system's text menu or none, never the browser's. In the main window, the
// window shows once the page has drawn real content, Edit > Find goes to the
// page's own search, signing out drops what the Mac kept for the account,
// and the app keeps the page's address as it changes, to open there again.
((invoke, screen) => {
  // The system's text menu (Look Up, Copy, Paste, spelling) in a text field,
  // or on the selection under the pointer; none on a link or anywhere else,
  // as in an app, rather than WebKit's Download Linked File and the rest
  // (the app takes WebKit's own items out of the menu that shows). A right
  // click selects the word under it before the menu is asked for, so where
  // the selection was is read as the press starts, and when no menu shows
  // that word gives way to what was selected before. A menu asked for from
  // the keyboard, as VoiceOver asks, goes by the selection as it stands.
  const typed =
    'textarea, [contenteditable]:not([contenteditable="false"]), input:not([type]), ' +
    'input:is([type="text"], [type="search"], [type="email"], [type="url"], [type="tel"], [type="password"], [type="number"])';
  const selection = () => {
    const now = window.getSelection();
    return now && !now.isCollapsed && now.rangeCount ? now.getRangeAt(0) : null;
  };
  let pressedOnSelection = null;
  let before = null;
  addEventListener(
    'mousedown',
    event => {
      if (event.button === 2 || event.ctrlKey) {
        before = selection()?.cloneRange() ?? null;
        const rects = [...(before?.getClientRects() ?? [])];
        pressedOnSelection = rects.some(
          r => event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom
        );
        // The menu is asked for in the same turn as the press; a press that
        // asked for none leaves nothing for a later keyboard request.
        setTimeout(() => (pressedOnSelection = null));
      }
    },
    true
  );
  document.addEventListener('contextmenu', event => {
    const target = event.target instanceof Element ? event.target : null;
    const pointer = pressedOnSelection !== null;
    const onSelection = pressedOnSelection ?? Boolean(target && selection()?.intersectsNode(target));
    pressedOnSelection = null;
    if (target?.closest(typed) || (onSelection && !target?.closest('a[href]'))) return;
    event.preventDefault();
    // The word WebKit selected for the menu gives way to what was selected before.
    if (pointer) {
      window.getSelection()?.removeAllRanges();
      if (before) window.getSelection()?.addRange(before);
    }
  });
  // The big screen takes the right click alone: it has no search, no TOM, no
  // account and no page to reopen, and tells the app nothing.
  if (screen) return;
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
  // Signing out, or deleting the account, leaves the next person on a
  // shared Mac nothing of it: the files matched to events, reports accepted
  // for TOM but not sent yet, setup drafts, decklists, and which player it
  // was or watched. What this Mac sent to
  // TOM and its marks stay, as facts about this Mac that keep results from
  // going to TOM twice, as does the device's own id. The app then opens the
  // site's home afresh, with nothing to go back to (`page_signed_out`).
  // The scroll position kept for each page the account opened goes too.
  const SCROLLS = 'cm:scroll-positions';
  const accountKeys = /^cm-(tom-(event|accepted):|event-setup:|decklist:|tournament-(me|not-me|player|report|watching):)/;
  const fetchFirst = window.fetch;
  window.fetch = async function (...args) {
    const answer = await fetchFirst.apply(this, args);
    const path = new URL(args[0]?.url ?? args[0], location.href).pathname;
    const method = (args[1]?.method ?? args[0]?.method ?? 'GET').toUpperCase();
    if (answer.ok && (path === '/api/auth/logout' || (path === '/api/me' && method === 'DELETE'))) {
      for (const store of [localStorage, sessionStorage]) {
        for (const key of Object.keys(store).filter(key => accountKeys.test(key))) store.removeItem(key);
      }
      sessionStorage.removeItem(SCROLLS);
      // The page writes them again as it goes; this runs after it, so home starts with none.
      addEventListener('pagehide', () => sessionStorage.removeItem(SCROLLS));
      invoke('page_signed_out');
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
