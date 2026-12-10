import { useActivation, assertActivation, evalFacts } from "./activation.mjs";
import { PROBE_FAST_MS } from "./timing.mjs";

export const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

const NAMED_VK = {
  Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, Insert: 45,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Home: 36, End: 35, PageUp: 33, PageDown: 34, " ": 32,
  F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117,
  F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
};

const BUTTONS = new Set(["left", "right", "middle", "back", "forward"]);

function finite(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number, got ${value}`);
  return value;
}

function deriveKey(spec) {
  const key = spec.key;
  if (typeof key !== "string" || !key) throw new TypeError("key spec requires a non-empty string key");
  let code = spec.code ?? null;
  let keyCode = spec.keyCode ?? null;
  const known = /^[a-zA-Z0-9]$/.test(key) || key in NAMED_VK;
  if (keyCode == null) {
    if (!known) {
      throw new TypeError(`unknown key ${JSON.stringify(key)} — not in the key table (a-z, 0-9, ${Object.keys(NAMED_VK).join("|")}) and no explicit keyCode given; dispatch refused before effect`);
    }
    if (/^[a-zA-Z]$/.test(key)) keyCode = key.toUpperCase().charCodeAt(0);
    else if (/^[0-9]$/.test(key)) keyCode = key.charCodeAt(0);
    else keyCode = NAMED_VK[key];
  }
  finite(keyCode, "keyCode");
  if (code == null) {
    if (/^[a-zA-Z]$/.test(key)) code = "Key" + key.toUpperCase();
    else if (/^[0-9]$/.test(key)) code = "Digit" + key;
    else if (key === " ") code = "Space";
    else code = key;
  }
  let modifiers = spec.modifiers ?? 0;
  if (!spec.modifiers) {
    if (spec.alt) modifiers |= MOD.alt;
    if (spec.ctrl) modifiers |= MOD.ctrl;
    if (spec.meta) modifiers |= MOD.meta;
    if (spec.shift) modifiers |= MOD.shift;
  }
  if (!Number.isInteger(modifiers) || modifiers < 0) throw new TypeError(`modifiers must be a non-negative integer, got ${modifiers}`);
  return { key, code, keyCode, modifiers };
}

async function sendInput(use, method, params, dispatched) {
  let result;
  try {
    result = await use.pipe.cdp(method, params, PROBE_FAST_MS);
  } catch (e) {
    return { error: { kind: "transport", evidence: { method, params, message: String((e && e.message) || e), dispatched } } };
  }
  dispatched.push({ params, result: result ?? null });
  if (!result || result.ok !== true) {
    return { error: { kind: "transport", evidence: { method, params, fact: result ?? null, dispatched } } };
  }
  return null;
}

async function dispatch(token, method, paramsList) {
  const use = await useActivation(token);
  if (use.error) return { error: { kind: "activation", evidence: use.error } };
  const dispatched = [];
  for (const params of paramsList) {
    const failure = await sendInput(use, method, params, dispatched);
    if (failure) return failure;
  }
  return { dispatched };
}

export async function key(token, spec) {
  const derived = deriveKey(typeof spec === "string" ? { key: spec } : spec);
  const { key: k, code, keyCode, modifiers } = derived;
  return dispatch(token, "Input.dispatchKeyEvent", ["keyDown", "keyUp"].map((type) => ({
    type, key: k, code,
    windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
    modifiers,
  })));
}

export async function type(token, text) {
  if (typeof text !== "string") throw new TypeError("type: text must be a string");
  return dispatch(token, "Input.insertText", [{ text }]);
}

export async function hover(token, x, y, opts = {}) {
  finite(x, "hover x"); finite(y, "hover y");
  return dispatch(token, "Input.dispatchMouseEvent", [{
    type: "mouseMoved", x, y,
    modifiers: opts.modifiers ?? 0,
  }]);
}

export async function click(token, x, y, opts = {}) {
  finite(x, "click x"); finite(y, "click y");
  const button = opts.button ?? "left";
  if (!BUTTONS.has(button)) throw new TypeError(`click button must be one of ${[...BUTTONS].join("|")}, got ${JSON.stringify(button)}`);
  const clickCount = opts.clickCount ?? 1;
  if (!Number.isInteger(clickCount) || clickCount < 1) throw new TypeError(`clickCount must be a positive integer, got ${clickCount}`);
  const modifiers = opts.modifiers ?? 0;
  if (!Number.isInteger(modifiers) || modifiers < 0) throw new TypeError(`modifiers must be a non-negative integer, got ${modifiers}`);
  if (opts.holdMs != null) finite(opts.holdMs, "click holdMs");
  const events = [
    { type: "mousePressed", x, y, button, clickCount, modifiers, buttons: 1 },
  ];
  const use = await useActivation(token);
  if (use.error) return { error: { kind: "activation", evidence: use.error } };
  const dispatched = [];
  let failure = await sendInput(use, "Input.dispatchMouseEvent", events[0], dispatched);
  if (failure) return failure;
  if (opts.holdMs) await new Promise((r) => setTimeout(r, opts.holdMs));
  const release = { type: "mouseReleased", x, y, button, clickCount, modifiers, buttons: 0 };
  failure = await sendInput(use, "Input.dispatchMouseEvent", release, dispatched);
  if (failure) return failure;
  return { dispatched };
}

export async function drag(token, x1, y1, x2, y2, opts = {}) {
  finite(x1, "drag x1"); finite(y1, "drag y1"); finite(x2, "drag x2"); finite(y2, "drag y2");
  const steps = opts.steps ?? 8;
  if (!Number.isInteger(steps) || steps < 1) throw new TypeError(`drag steps must be a positive integer, got ${steps}`);
  const modifiers = opts.modifiers ?? 0;
  const button = opts.button ?? "left";
  if (!BUTTONS.has(button)) throw new TypeError(`drag button must be one of ${[...BUTTONS].join("|")}, got ${JSON.stringify(button)}`);
  if (opts.stepMs != null) finite(opts.stepMs, "drag stepMs");
  const use = await useActivation(token);
  if (use.error) return { error: { kind: "activation", evidence: use.error } };
  const dispatched = [];
  const sendMove = (params) => sendInput(use, "Input.dispatchMouseEvent", params, dispatched);
  let failure = await sendMove({ type: "mousePressed", x: x1, y: y1, button, clickCount: 1, modifiers, buttons: 1 });
  if (failure) return failure;
  for (let i = 1; i <= steps; i++) {
    const x = x1 + ((x2 - x1) * i) / steps;
    const y = y1 + ((y2 - y1) * i) / steps;
    failure = await sendMove({ type: "mouseMoved", x, y, button, modifiers, buttons: 1 });
    if (failure) return failure;
    if (opts.stepMs) await new Promise((r) => setTimeout(r, opts.stepMs));
  }
  failure = await sendMove({ type: "mouseReleased", x: x2, y: y2, button, clickCount: 1, modifiers, buttons: 0 });
  if (failure) return failure;
  return { dispatched };
}

export async function findText(pipe, text, { prefix = true, timeoutMs = 8000 } = {}) {
  finite(timeoutMs, "findText timeoutMs");
  return evalFacts(pipe, `(() => {
    const want = ${JSON.stringify(String(text))};
    const els = [...document.querySelectorAll('[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],li,div,span,button')];
    for (const e of els) {
      const t = (e.innerText || '').trim().split(/\\s+/).join(' ');
      const r = e.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (t === want || (${prefix ? "true" : "false"} && t.startsWith(want + ' '))) {
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, txt: t.slice(0, 60) };
      }
    }
    return null;
  })()`, timeoutMs);
}

export async function clickText(token, text, opts = {}) {
  assertActivation(token);
  const hit = await findText(token.pipe, text, opts);
  if (hit.error) return { error: hit.error };
  if (!hit.result.value) return { hit: null, hitFacts: hit, results: null };
  const results = await click(token, hit.result.value.x, hit.result.value.y, opts);
  return { hit: hit.result.value, hitFacts: hit, results };
}
