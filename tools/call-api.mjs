
const VERSION = 1;

export const CALL_API_SETUP = `(async () => {
  if (window.__callCli && window.__callCli.version === ${VERSION}) return window.__callCli.summary();

                    const handles = window.__callHandles = window.__callHandles || new Map();
  const reqs = window.__callReqs = window.__callReqs || {};
  {
    var _names = ['rspackChunk_figma_web_bundler', 'webpackChunk_figma_web_bundler'];
    for (var _ai = 0; _ai < _names.length; _ai++) {
      var _arr = window[_names[_ai]];
      if (!Array.isArray(_arr)) continue;
      _arr.push([['__call_' + Date.now() + '_' + _ai], {}, (function (gname) {
        return function (r2) {
          if (!r2 || !r2.m) return;
          reqs[gname] = r2;
          handles.set('req:' + gname, r2);
          var cur = window.__webpackRequire__;
          if (!cur || typeof cur.d !== 'function') window.__webpackRequire__ = r2;
        };
      })(_names[_ai])]);
    }
  }
  const r = window.__webpackRequire__;
  if (!r || !r.m) throw new Error('no __webpackRequire__.m');
  handles.set('require', r);
  if (window.__figmaPluginApi) handles.set('figma', window.__figmaPluginApi);
        for (const g of ['store', 'App', 'DebuggingHelpers', 'LIVEGRAPH', 'realtimeClient', 'mpGlobal']) {
    if (window[g] && !handles.has(g)) handles.set(g, window[g]);
  }
  let nextH = window.__callHandleNext = window.__callHandleNext || 1;

  const source = (id) => { try { return r.m[id].toString(); } catch { return ''; } };
  const kindOf = (v) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
  const sketch = (v) => {
    const k = kindOf(v);
    if (k === 'function') return (v.name || 'anon') + '/' + v.length;
    if (k === 'object') {
      const cn = v.constructor && v.constructor.name && v.constructor.name !== 'Object' ? v.constructor.name : null;
      let keys = [];
      try { keys = Object.keys(v).slice(0, 20); } catch { }
      return (cn ? cn + ' ' : '') + '{' + keys.join(',') + (keys.length === 20 ? ',…' : '') + '}';
    }
    return String(v).slice(0, 80);
  };
  const marshal = (v) => {
    const k = kindOf(v);
    if (v === undefined || v === null || k === 'boolean' || k === 'number' || k === 'string' || k === 'bigint' || k === 'symbol' || k === 'undefined') {
      return { value: v === undefined || k === 'symbol' || k === 'undefined' ? null : k === 'bigint' ? v.toString() : v };
    }
                        const moduleNS = k === 'object' && v && v[Symbol.toStringTag] === 'Module';
    const plain = !moduleNS && (k === 'array' || (v && v.constructor === Object));
    if (plain) {
      try {
        const s = JSON.stringify(v);
        if (s !== undefined && s.length <= 100000) return { value: JSON.parse(s) };
      } catch { }
    }
    const name = 'h' + nextH++;
    handles.set(name, v);
    return { handle: name, kind: k, sketch: sketch(v) };
  };

              const chunkIdsFor = (id) => {
    const hits = [];
    for (const g of Object.keys(reqs)) {
      const arr = window[g];
      if (!Array.isArray(arr)) continue;
      for (const e of arr) {
        if (Array.isArray(e) && e[1] && typeof e[1] === 'object' && Object.prototype.hasOwnProperty.call(e[1], id)) {
          const cids = Array.isArray(e[0]) ? e[0] : [e[0]];
          for (const c of cids) if (!hits.includes(c)) hits.push(c);
        }
      }
    }
    return hits;
  };

            const depIds = (id) => {
    const s = source(id);
    const out = [];
    const re = /\\bn\\((\\d{4,})\\)/g;
    let m;
    while ((m = re.exec(s)) !== null) out.push(m[1]);
    return out;
  };

  const materialize = async (id, _visited) => {
    if (typeof r.e !== 'function') return { loaded: [] };
    const visited = _visited || new Set();
    if (visited.has(id)) return { loaded: [] };
    visited.add(id);
    const loaded = [];
    for (const c of chunkIdsFor(id)) {
      try { await r.e(c); loaded.push(c); } catch (e) { return { loaded, threw: String(e && e.message || e) }; }
    }
    for (const dep of depIds(id)) {
      const sub = await materialize(dep, visited);
      for (const c of sub.loaded) if (!loaded.includes(c)) loaded.push(c);
      if (sub.threw) return { loaded, threw: sub.threw };
      if (visited.size > 400) break;
    }
    return { loaded };
  };

  const find = (matcher) => {
    const needle = String(matcher.source || '');
    const out = [];
    for (const id of Object.keys(r.m)) {
      if (needle && !source(id).includes(needle)) continue;
      const rec = { id, chunks: chunkIdsFor(id) };
      try {
        const mod = r(id);
        rec.exports = Object.keys(mod).slice(0, 40).map((k) => {
          const v = mod[k];
          return k + (typeof v === 'function' ? '/' + v.length : ':' + kindOf(v));
        });
        rec.truncated = Object.keys(mod).length > rec.exports.length;
      } catch (e) { rec.threw = String(e && e.message || e); }
      out.push(rec);
      if (out.length >= 50) { out.push({ id: '…', stopped: true }); break; }
    }
    return out;
  };

                  const requireSafe = async (id, wants, rec) => {
    if (wants.load !== false) {
      const mat = await materialize(id);
      if (mat.loaded.length) rec.loaded = mat.loaded;
      if (mat.threw) rec.loadThrew = mat.threw;
    }
    if (wants.fresh) {
      const fm = { id, loaded: false, exports: {} };
      r.m[id].call(fm.exports, fm, fm.exports, r);
      rec.freshExec = true;
      return fm.exports;
    }
    const mod = r(id);
                    const exportCount = mod && typeof mod === 'object' ? Object.keys(mod).length : null;
    if (exportCount === 0) {
      rec.exportsCount = 0;
      rec.factoryDefinesExports = /\\bn\\.d\\(/.test(source(id)) || /\\bt\\.[A-Za-z_$][\\w$]*\\s*=/.test(source(id));
      const fm = { id, loaded: false, exports: {} };
      try {
        r.m[id].call(fm.exports, fm, fm.exports, r);
        if (Object.keys(fm.exports).length) { rec.freshExec = true; return fm.exports; }
      } catch (e) { rec.freshThrew = String(e && e.message || e); }
    }
    return mod;
  };

  const resolveModule = async (m) => {
    const rec = {};
    if (typeof m === 'string') {
      rec.module = m;
      return { id: m, obj: await requireSafe(m, {}, rec), rec };
    }
    const cands = Object.keys(r.m).filter((id) => source(id).includes(String(m.source || '')));
    if (!cands.length) throw new Error('no module source contains ' + JSON.stringify(m.source));
    if (cands.length > 1 && m.pick === undefined) {
      const e = new Error('ambiguous module: ' + cands.length + ' candidates');
      e.candidates = cands;
      throw e;
    }
    const id = m.pick !== undefined ? cands[m.pick] : cands[0];
    if (id === undefined) throw new Error('pick ' + m.pick + ' out of ' + cands.length + ' candidates');
    rec.module = id;
    rec.candidates = cands.length;
    return { id, obj: await requireSafe(id, m, rec), rec };
  };

      const selfHeal = () => {
    if (window.__figmaPluginApi && !handles.has('figma')) handles.set('figma', window.__figmaPluginApi);
  };

  const unmarshal = (v) => {
    selfHeal();
    return (v && typeof v === 'object' && typeof v.$h === 'string')
      ? (handles.has(v.$h) ? handles.get(v.$h) : (() => { throw new Error('no handle ' + v.$h); })())
      : v;
  };

              const preload = async (want) => {
    const out = {};
    for (const w of want || []) {
      const ids = [];
      if (typeof w === 'string') ids.push(w);
      else if (w && typeof w === 'object' && typeof w.source === 'string') {
        for (const id of Object.keys(r.m)) if (source(id).includes(w.source)) ids.push(id);
      }
      for (const id of ids) {
        const m = await materialize(id);
        if (m.loaded.length || m.threw) out[id] = m.threw ? 'threw: ' + m.threw : m.loaded;
      }
    }
    return out;
  };

  const call = async (spec) => {
    if (spec.m === undefined && spec.module === undefined && !(spec.this && spec.this.$h)) {
      throw new Error('spec needs m (module id or {source}) or this ($h handle)');
    }
    const target = spec.this && spec.this.$h
      ? { obj: unmarshal(spec.this), id: '(handle ' + spec.this.$h + ')', rec: {} }
      : await resolveModule(spec.m !== undefined ? spec.m : spec.module);
    const path = String(spec.e || spec.export || '').split('.').filter(Boolean);
    let obj = target.obj, parent = target.obj;
    for (const seg of path) {
      parent = obj;
      obj = obj == null ? undefined : obj[seg];
    }
    const evidence = { module: target.id, ...(target.rec || {}) };
    if (typeof obj !== 'function') {
      if (!path.length) return { ...evidence, value: marshal(obj) };
      return { ...evidence, path: path.join('.'), value: marshal(obj), notFunction: true };
    }
    const thisArg = spec.this !== undefined && !spec.this.$h ? unmarshal(spec.this) : parent;
    const args = (spec.args || []).map(unmarshal);
    const ret = obj.apply(thisArg === undefined ? null : thisArg, args);
    const value = ret && typeof ret.then === 'function' ? await ret : ret;
    return { ...evidence, path: path.join('.'), ...marshal(value) };
  };

  window.__callCli = {
    version: ${VERSION},
    find,
    call,
    preload,
    handles: () => (selfHeal(), [...handles.keys()]),
    drop: (h) => handles.delete(h),
    summary: () => ({
      version: ${VERSION},
      modules: Object.keys(r.m).length,
      handles: [...handles.keys()],
                        requires: Object.fromEntries(Object.entries(reqs).map(([g, rx]) => [g, { d: typeof rx.d, o: typeof rx.o, n: typeof rx.n, m: rx.m ? Object.keys(rx.m).length : 0, sameM: rx.m === r.m }])),
      requireKind: { d: typeof r.d, c: typeof r.c, o: typeof r.o, n: typeof r.n, full: typeof r.d === 'function' },
    }),
  };
  return window.__callCli.summary();
})()`;

export const CALL_API_READY = `!!(window.__callCli && window.__callCli.version === ${VERSION})`;

function jsLiteral(value) {
  return JSON.stringify(value === undefined ? null : value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function findExpression(source) {
  return `(() => {
    const c = window.__callCli;
    if (!c) throw new Error('call API not set up');
    return c.find({ source: ${jsLiteral(source)} });
  })()`;
}

export function callExpression(spec) {
  return `(async () => {
    const c = window.__callCli;
    if (!c) throw new Error('call API not set up');
    return await c.call(${jsLiteral(spec)});
  })()`;
}

export function preloadExpression(want) {
  return `(async () => {
    const c = window.__callCli;
    if (!c) throw new Error('call API not set up');
    return await c.preload(${jsLiteral(want)});
  })()`;
}

export function callsExpression(specs) {
  return `(async () => {
    const c = window.__callCli;
    if (!c) throw new Error('call API not set up');
    const out = [];
    for (const s of ${jsLiteral(specs)}) {
      try { out.push(await c.call(s)); } catch (e) { out.push({ threw: String(e && e.message || e) }); }
    }
    return out;
  })()`;
}

export function handlesExpression() {
  return `(() => {
    const c = window.__callCli;
    if (!c) throw new Error('call API not set up');
    return c.handles();
  })()`;
}
