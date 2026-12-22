/** Kept from the page's own handlers, which all listen on the document. */
const stop = (event: Event) => {
  event.preventDefault();
  event.stopPropagation();
};

/**
 * Makes the request a press on `control` (a button, or a group of them) asks
 * for, and answers with it. Until then the control is faded and busy, and a
 * press on it or anything in it does nothing. It is not `disabled`, which
 * would drop the focus; one something else disabled meanwhile takes it back.
 */
export async function hold<T>(control: HTMLElement, ask: () => T | Promise<T>): Promise<T> {
  const mark = (on: 'true' | null) => Object.assign(control, { ariaBusy: on, ariaDisabled: on, onclick: on && stop });
  mark('true');
  try {
    return await ask();
  } finally {
    mark(null);
    if (document.activeElement === document.body) {
      // Without the scroll that brings it into view: whoever pressed it may be reading further down by now.
      control.focus({ preventScroll: true });
    }
  }
}
