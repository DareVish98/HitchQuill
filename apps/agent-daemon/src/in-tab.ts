/** Driving a page from inside the person's own browser tab, so it works while
 * the window is covered or HitchQuill is in front. Chrome (and Edge, Brave,
 * Chromium) runs it through Apple Events once the person turns on
 * View > Developer > Allow JavaScript from Apple Events.
 *
 * The model never supplies script: it picks an action and a point on the
 * screenshot, and this fixed script carries it out. It refuses pages with a
 * visible password field and never types into secret fields. */

export type InTabAction =
	| "click"
	| "type"
	| "key"
	| "scroll"
	| "read"
	| "navigate";

export type InTabCommand = {
	action: InTabAction;
	/** The point in window points (the screenshot point scaled to the window). */
	x?: number;
	y?: number;
	text?: string;
	key?: string;
	deltaY?: number;
	/** For navigate: the address, already checked by the caller. */
	url?: string;
};

/** A visible link or button on the page, for the model to pick by name. */
export type InTabTarget = {
	kind: "link" | "button";
	name: string;
	/** Links only: an absolute http(s) address without credentials, query or
	 * fragment. */
	href?: string;
};

export type InTabResult =
	| { ok: true; did: string; text?: string; targets?: InTabTarget[] }
	| {
			ok: false;
			/** secret: a password field is showing; frame: the point is inside a
			 * frame from another site; outside: the point is on the browser's own
			 * toolbar; unfocused: nothing to type into; key: a key the page cannot
			 * be sent (shortcuts with cmd go to the real keyboard instead). */
			reason: "secret" | "frame" | "outside" | "unfocused" | "key" | "failed";
			message: string;
	  };

/** Keys the page is sent itself; anything else (cmd shortcuts) goes to the
 * real keyboard. */
const PAGE_KEYS: Record<string, string> = {
	enter: "Enter",
	return: "Enter",
	tab: "Tab",
	escape: "Escape",
	esc: "Escape",
	backspace: "Backspace",
	delete: "Delete",
	space: " ",
	up: "ArrowUp",
	down: "ArrowDown",
	left: "ArrowLeft",
	right: "ArrowRight",
	arrowup: "ArrowUp",
	arrowdown: "ArrowDown",
	arrowleft: "ArrowLeft",
	arrowright: "ArrowRight",
	pageup: "PageUp",
	pagedown: "PageDown",
	home: "Home",
	end: "End",
};

export function inTabKey(key: string): string | undefined {
	return PAGE_KEYS[
		key
			.trim()
			.toLowerCase()
			.replace(/[\s_-]/g, "")
	];
}

/** The script, as one expression that evaluates to a JSON string. */
export function inTabScript(command: InTabCommand): string {
	const input = JSON.stringify({
		...command,
		key: command.key === undefined ? undefined : inTabKey(command.key),
	});
	return `(() => {
const P = ${input};
const out = (o) => JSON.stringify(o);
const fail = (reason, message) => out({ ok: false, reason, message });
const SECRET = 'input[type=password],input[autocomplete~="current-password"],input[autocomplete~="new-password"],input[autocomplete~="one-time-code"],input[autocomplete^="cc-"]';
const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
const docs = [document];
for (let i = 0; i < docs.length && i < 50; i++)
  for (const f of docs[i].querySelectorAll('iframe,frame')) { try { if (f.contentDocument) docs.push(f.contentDocument); } catch (_) {} }
if (docs.some((d) => [...d.querySelectorAll('input[type=password]')].some(shown)))
  return fail('secret', 'This tab shows a password field. Finish signing in yourself, then try again.');
const isSecret = (el) => !!(el && el.matches && el.matches(SECRET));
const deepActive = () => {
  let el = document.activeElement;
  for (let n = 0; el && n < 20; n++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') { let d; try { d = el.contentDocument; } catch (_) {} if (!d || !d.activeElement) break; el = d.activeElement; continue; }
    break;
  }
  return el;
};
const name = (el) => {
  if (!el) return 'nothing';
  const tag = el.tagName.toLowerCase();
  const role = el.getAttribute('role');
  const words = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || (el.innerText || '')).replace(/\\s+/g, ' ').trim().slice(0, 60);
  return (role ? role : tag) + (words ? ' "' + words + '"' : '');
};
// The window point to page coordinates: the toolbar sits above the page, and
// page zoom scales it.
const zoom = (outerWidth && innerWidth) ? outerWidth / innerWidth : 1;
const top = Math.max(0, outerHeight - innerHeight * zoom);
const hit = () => {
  let x = (P.x - (outerWidth - innerWidth * zoom) / 2) / zoom, y = (P.y - top) / zoom;
  if (!(x >= 0 && y >= 0 && x < innerWidth && y < innerHeight)) return { outside: true };
  const pageX = x, pageY = y;
  let d = document, el = d.elementFromPoint(x, y);
  for (let n = 0; el && n < 10; n++) {
    if (el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (inner && inner !== el) { el = inner; continue; } }
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      let inner; try { inner = el.contentDocument; } catch (_) {}
      if (!inner) return { frame: true };
      const r = el.getBoundingClientRect();
      x -= r.left + el.clientLeft; y -= r.top + el.clientTop; d = inner; el = d.elementFromPoint(x, y);
      continue;
    }
    break;
  }
  return { el, x, y, pageX, pageY, view: d.defaultView || window };
};
// HitchQuill's pointer: an arrow drawn on the page that glides from where it last
// acted to this spot and pulses a ring there, so the person can follow it. It
// stays while HitchQuill keeps working in the tab and fades a few seconds after.
// Built with DOM calls, since pages with Trusted Types refuse HTML strings.
const SVG = 'http://www.w3.org/2000/svg';
const keepPointer = () => {
  const c = window.__hitchquillPointer;
  if (!c || !c.isConnected) return;
  c.style.opacity = '1';
  clearTimeout(window.__hitchquillPointerHide);
  window.__hitchquillPointerHide = setTimeout(() => { c.style.opacity = '0'; }, 4000);
};
const mark = (x, y, kind) => {
  try {
    let c = window.__hitchquillPointer;
    const fresh = !c || !c.isConnected;
    if (fresh) {
      c = document.createElement('div');
      c.setAttribute('aria-hidden', 'true');
      c.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483647;transition:transform .35s cubic-bezier(.45,0,.25,1),opacity .3s;will-change:transform;';
      const ring = document.createElement('div');
      ring.style.cssText = 'position:absolute;left:-15px;top:-15px;width:30px;height:30px;border-radius:50%;border:2.5px solid #6b73ff;background:rgba(107,115,255,.18);box-sizing:border-box;opacity:0;';
      const svg = document.createElementNS(SVG, 'svg');
      svg.setAttribute('width', '22'); svg.setAttribute('height', '28'); svg.setAttribute('viewBox', '-1 -1 15 21');
      svg.style.cssText = 'position:absolute;left:-1px;top:-1px;overflow:visible;filter:drop-shadow(0 0 3px #6b73ff) drop-shadow(0 1px 1px rgba(0,0,0,.4));';
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', 'M0 0 L0 16 L4 12.2 L6.8 18.6 L9.4 17.5 L6.7 11.3 L12 11.3 Z');
      path.setAttribute('fill', '#fff'); path.setAttribute('stroke', '#111'); path.setAttribute('stroke-width', '1.2'); path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
      c.appendChild(ring); c.appendChild(svg);
      c.__ring = ring;
      // The first one comes in from a little up and to the left.
      c.style.transition = 'none';
      c.style.transform = 'translate(' + (x - 140) + 'px,' + (y - 90) + 'px)';
      document.documentElement.appendChild(c);
      void c.offsetWidth;
      c.style.transition = '';
      window.__hitchquillPointer = c;
    }
    c.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    keepPointer();
    const ring = c.__ring;
    if (ring && ring.animate) ring.animate(
      kind === 'scroll'
        ? [{ opacity: 0 }, { opacity: 0.5 }, { opacity: 0 }]
        : [{ opacity: 0, transform: 'scale(.6)' }, { opacity: 1, transform: 'scale(.7)' }, { opacity: 0, transform: 'scale(1.5)' }],
      { duration: 650, delay: 330, easing: 'ease-out' });
  } catch (_) {}
};
const insert = (el, text) => {
  const d = el.ownerDocument;
  if (d.execCommand && d.execCommand('insertText', false, text)) return true;
  const view = d.defaultView || window;
  if (el instanceof view.HTMLInputElement || el instanceof view.HTMLTextAreaElement) {
    const proto = el instanceof view.HTMLTextAreaElement ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
    const start = el.selectionStart ?? el.value.length, end = el.selectionEnd ?? start;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, el.value.slice(0, start) + text + el.value.slice(end));
    try { el.setSelectionRange(start + text.length, start + text.length); } catch (_) {}
    el.dispatchEvent(new view.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
    return true;
  }
  return false;
};
const scroller = (el, view) => {
  for (let e = el; e && e.nodeType === 1; e = e.parentElement || (e.getRootNode && e.getRootNode().host)) {
    const s = view.getComputedStyle(e);
    if (/(auto|scroll|overlay)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 1) return e;
  }
  return null;
};
try {
  if (P.action === 'navigate') {
    if (!/^https?:\\/\\//i.test(String(P.url || ''))) return fail('failed', 'Only http and https addresses can be opened.');
    const dest = String(P.url);
    // After the reply is sent, so the page does not unload mid-answer.
    setTimeout(() => { try { location.assign(dest); } catch (_) {} }, 0);
    return out({ ok: true, did: 'Opened ' + dest });
  }
  if (P.action === 'read') {
    const targets = [];
    const seen = new Set();
    const label = (el) => (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    for (const d of docs) {
      const view = d.defaultView || window;
      for (const el of d.querySelectorAll('a[href],button,[role=button],[role=link],input[type=submit],input[type=button]')) {
        if (targets.length >= 120) break;
        if (!shown(el) || isSecret(el) || el.matches('[disabled],[aria-hidden=true]')) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom < 0 || r.top > view.innerHeight * 3) continue;
        const text = label(el);
        let href;
        if (el.matches('a[href]')) {
          try {
            const u = new URL(el.href, d.baseURI);
            if (u.protocol === 'http:' || u.protocol === 'https:') href = u.origin + u.pathname;
          } catch (_) {}
        }
        if (!text && !href) continue;
        const key = (href || '') + '|' + text;
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push(href ? { kind: 'link', name: text, href } : { kind: 'button', name: text });
      }
    }
    const parts = [document.title ? '# ' + document.title : ''];
    for (const d of docs) if (d.body) parts.push(d.body.innerText);
    const focused = deepActive();
    if (focused && focused !== document.body) parts.push('[focused: ' + name(focused) + ']');
    return out({ ok: true, did: 'Read the page', text: parts.filter(Boolean).join('\\n').slice(0, 24000), targets });
  }
  if (P.action === 'click' || P.action === 'scroll') {
    const h = hit();
    if (h.outside) return fail('outside', 'That point is on the browser toolbar, not the page.');
    if (h.frame) return fail('frame', 'That point is inside a frame from another site.');
    if (!h.el) return fail('failed', 'Nothing is at that point.');
    const view = h.view;
    if (P.action === 'scroll') {
      const box = scroller(h.el, view);
      const dy = Math.max(-3000, Math.min(3000, Number(P.deltaY) || 0));
      h.el.dispatchEvent(new view.WheelEvent('wheel', { bubbles: true, cancelable: true, composed: true, clientX: h.x, clientY: h.y, deltaY: dy }));
      if (box) box.scrollBy({ top: dy }); else view.scrollBy({ top: dy });
      mark(h.pageX, h.pageY, 'scroll');
      return out({ ok: true, did: 'Scrolled ' + (box ? name(box) : 'the page') });
    }
    if (isSecret(h.el)) return fail('secret', 'That is a password or secret field; HitchQuill does not use those.');
    const o = { bubbles: true, cancelable: true, composed: true, clientX: h.x, clientY: h.y, view, button: 0, buttons: 1, detail: 1 };
    const po = Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, o);
    mark(h.pageX, h.pageY, 'click');
    h.el.dispatchEvent(new view.PointerEvent('pointerover', po));
    h.el.dispatchEvent(new view.MouseEvent('mouseover', o));
    h.el.dispatchEvent(new view.PointerEvent('pointerdown', po));
    const down = h.el.dispatchEvent(new view.MouseEvent('mousedown', o));
    const focusable = h.el.closest && h.el.closest('input,textarea,select,button,a[href],[tabindex],[contenteditable=""],[contenteditable=true]');
    if (down && focusable && focusable.focus) focusable.focus({ preventScroll: true });
    const up = Object.assign({}, o, { buttons: 0 });
    h.el.dispatchEvent(new view.PointerEvent('pointerup', Object.assign({}, po, { buttons: 0 })));
    h.el.dispatchEvent(new view.MouseEvent('mouseup', up));
    h.el.dispatchEvent(new view.MouseEvent('click', up));
    return out({ ok: true, did: 'Clicked ' + name(h.el) });
  }
  const el = deepActive();
  keepPointer();
  if (P.action === 'type') {
    if (!el || el === document.body || el === document.documentElement) return fail('unfocused', 'Nothing on the page is focused. Click the field first.');
    if (isSecret(el)) return fail('secret', 'A password or secret field is focused; HitchQuill does not type into those.');
    if (!insert(el, String(P.text || ''))) return fail('unfocused', 'The focused element (' + name(el) + ') does not take text. Click the field first.');
    return out({ ok: true, did: 'Typed ' + String(P.text || '').length + ' characters into ' + name(el) });
  }
  if (P.action === 'key') {
    if (!P.key) return fail('key', 'That key goes to the real keyboard.');
    const target = el || document.body;
    if (isSecret(target)) return fail('secret', 'A password or secret field is focused; HitchQuill does not type into those.');
    const view = target.ownerDocument.defaultView || window;
    const code = { Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete', ' ': 'Space' }[P.key] || P.key;
    const keyCode = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ' ': 32, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, PageUp: 33, PageDown: 34, Home: 36, End: 35 }[P.key] || 0;
    const k = { key: P.key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true, view };
    const go = target.dispatchEvent(new view.KeyboardEvent('keydown', k));
    if (go && (P.key === 'Enter' || P.key === ' ')) target.dispatchEvent(new view.KeyboardEvent('keypress', Object.assign({}, k, { charCode: keyCode })));
    let did = 'Pressed ' + (P.key === ' ' ? 'Space' : P.key) + ' in ' + name(target);
    if (go) {
      // What the browser would do itself, since a page-made key press does not
      // do it on its own.
      const editable = target.isContentEditable;
      const field = target instanceof view.HTMLInputElement || target instanceof view.HTMLTextAreaElement;
      const d = target.ownerDocument;
      if (P.key === 'Enter') {
        if (target instanceof view.HTMLInputElement && target.form) target.form.requestSubmit ? target.form.requestSubmit() : target.form.submit();
        else if (target instanceof view.HTMLTextAreaElement) insert(target, '\\n');
        else if (editable) d.execCommand('insertParagraph');
        else if (target.click && target.matches('a[href],button,[role=button],[role=link],[role=menuitem],[role=option],input[type=submit],input[type=button],summary')) target.click();
      } else if (P.key === ' ' && !field && !editable && target.click && target.matches('button,[role=button],[role=checkbox],[role=switch],input[type=checkbox],input[type=radio]')) target.click();
      else if (P.key === ' ' && (field || editable)) insert(target, ' ');
      else if (P.key === 'Backspace' && (field || editable)) d.execCommand('delete');
      else if (P.key === 'Delete' && (field || editable)) d.execCommand('forwardDelete');
      else if (P.key === 'Tab') {
        const all = [...d.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"]),[contenteditable=""],[contenteditable=true]')].filter(shown);
        const next = all[(all.indexOf(target) + 1) % Math.max(1, all.length)];
        if (next && next.focus) { next.focus(); did += '; focus moved to ' + name(next); }
      } else if (!field && !editable) {
        const page = { PageDown: innerHeight * 0.9, PageUp: -innerHeight * 0.9, ArrowDown: 40, ArrowUp: -40, Home: -1e9, End: 1e9 }[P.key];
        if (page) { const box = scroller(target, view); if (box) box.scrollBy({ top: page }); else view.scrollBy({ top: page }); }
      }
    }
    target.dispatchEvent(new view.KeyboardEvent('keyup', k));
    return out({ ok: true, did });
  }
  return fail('failed', 'Unknown action.');
} catch (e) {
  return fail('failed', 'The page action failed: ' + String(e && e.message || e).slice(0, 200));
}
})()`;
}
