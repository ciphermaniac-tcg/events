//! Focus rings for the keyboard and assistive navigation only. The webview
//! shows the site's ring on a link or button focused after a click, and on
//! the first button of a dialog that opens, as `:focus-visible` allows; a
//! native app shows one only once the keyboard is in use. The root carries
//! `data-app-keyboard` from a key press (a Cmd shortcut, or Shift, Control,
//! Option or Cmd alone, aside) until the next press of a pointer, and
//! without it a link or button draws no ring. Focus that neither the page
//! asked for nor a pointer gave, as a screen reader or another assistive app
//! moves it, marks it too; the element that had it taking it back as the
//! window comes forward does not. A press ends as the pointer lifts, or with
//! a context menu, a drag or the window losing focus. Fields keep their
//! rings, which show where typing goes. The site's skip link is the
//! keyboard's first stop alone: the webview focusing it as the window takes
//! a page does not show it, and the first Tab still does.

pub const CSS: &str = "\
:root:not([data-app-keyboard]) :focus-visible:not(input):not(textarea):not(select) { outline: none !important; }";

/// Tracks whether the keyboard or a pointer was used last. It runs before
/// the page has a root, so it marks the root only once there is one.
pub const SCRIPT: &str = "\
const markKeyboard = on => document.documentElement?.toggleAttribute('data-app-keyboard', on); \
let asked = 0; let pressed = false; let last = null; \
for (const [type, name] of [[HTMLElement, 'focus'], [HTMLElement, 'showPopover'], \
[HTMLElement, 'hidePopover'], [HTMLElement, 'togglePopover'], [HTMLDialogElement, 'showModal'], \
[HTMLDialogElement, 'show'], [HTMLDialogElement, 'close']]) { \
const original = type.prototype[name]; if (!original) continue; \
type.prototype[name] = function (...args) { asked++; try { return original.apply(this, args); } finally { asked--; } }; } \
document.addEventListener('keydown', event => { \
if (!event.metaKey && !['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) markKeyboard(true); }, true); \
document.addEventListener('pointerdown', () => { pressed = true; markKeyboard(false); }, true); \
const released = () => setTimeout(() => (pressed = false)); \
for (const name of ['pointerup', 'pointercancel', 'contextmenu', 'dragend']) document.addEventListener(name, released, true); \
addEventListener('blur', released); \
document.addEventListener('focusin', event => { \
const target = event.target; const keyboard = document.documentElement.hasAttribute('data-app-keyboard'); \
if (target instanceof Element && target.matches('.skip-link') && !keyboard) { target.blur(); return; } \
if (!asked && !pressed && target !== last) markKeyboard(true); last = target; }, true);";

#[cfg(test)]
mod tests {
    use super::{CSS, SCRIPT};

    #[test]
    fn shows_rings_only_once_the_keyboard_is_used() {
        assert!(CSS.contains(":root:not([data-app-keyboard]) :focus-visible"));
        assert!(
            CSS.contains(":not(input):not(textarea):not(select)"),
            "fields keep theirs"
        );
        assert!(SCRIPT.contains("'keydown'") && SCRIPT.contains("'pointerdown'"));
        assert!(
            SCRIPT.contains(
                "if (!event.metaKey && !['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) markKeyboard(true)"
            ),
            "Option-Tab and Control keys are the keyboard too; a Cmd shortcut or a modifier alone is not"
        );
        assert!(
            SCRIPT.contains(
                "for (const name of ['pointerup', 'pointercancel', 'contextmenu', 'dragend'])"
            ) && SCRIPT.contains("addEventListener('blur', released)"),
            "a press ends with a menu, a drag or the window losing focus too"
        );
        assert!(
            SCRIPT.contains("if (!asked && !pressed && target !== last) markKeyboard(true)"),
            "focus an assistive app moves shows its ring"
        );
        assert!(
            SCRIPT.contains("[HTMLElement, 'focus']")
                && SCRIPT.contains("[HTMLDialogElement, 'showModal']")
        );
        assert!(SCRIPT.contains("document.documentElement?."));
        assert!(
            SCRIPT.contains("matches('.skip-link') && !keyboard) { target.blur(); return; }"),
            "the skip link waits for the keyboard"
        );
    }
}
