
const VERSION = 1;

export const ACTION_API_SETUP = `(async () => {
  if (window.__actCli && window.__actCli.version === ${VERSION}) return window.__actCli.summary();

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const figma = window.__figmaPluginApi;
  if (!figma) throw new Error('window.__figmaPluginApi missing — bootstrap the plugin API first');

      for (let i = 0; ; i++) { try { figma.root.children; break; } catch (e) { if (i > 60) throw e; await sleep(500); } }
  await figma.loadAllPagesAsync();

  const r = window.__webpackRequire__;
  if (!r || !r.m) throw new Error('no __webpackRequire__.m — bootstrap the plugin API first');
  const ids = Object.keys(r.m);
  const source = (id) => { try { return r.m[id].toString(); } catch { return ''; } };

      const registry = (() => {
    const cands = ids.filter((id) => {
      const s = source(id);
      return s.includes('createRegisteredActionDefinition') && s.includes('reportUnregisteredTrigger');
    });
    for (const id of cands) {
      let mod;
      try { mod = r(id); } catch { continue; }
      for (const k of Object.keys(mod)) {
        if (typeof mod[k] !== 'function' || mod[k].length !== 0) continue;
        let v;
        try { v = mod[k](); } catch { continue; }
        if (v && typeof v.get === 'function' && typeof v.getAll === 'function' && typeof v.isEnabled === 'function') {
          return { reg: v, moduleId: id, exportName: k, candidates: cands.length };
        }
      }
    }
    throw new Error('action registry not found in ' + cands.length + ' candidate modules');
  })();

      const dispatch = (() => {
    const cands = ids.filter((id) => source(id).includes('reportUnregisteredTrigger'));
    for (const id of cands) {
      let mod;
      try { mod = r(id); } catch { continue; }
      for (const k of Object.keys(mod)) {
        const f = mod[k];
        if (typeof f !== 'function' || f.length !== 2) continue;
        if (!String(f).includes('reportUnregisteredTrigger')) continue;
        return { trigger: f, moduleId: id, exportName: k, candidates: cands.length };
      }
    }
    throw new Error('action dispatcher not found in ' + cands.length + ' candidate modules');
  })();

  const describe = (n) => {
    const out = { id: n.id, type: n.type, name: n.name };
    for (const k of ['x', 'y', 'width', 'height']) {
      try { out[k] = typeof n[k] === 'number' ? n[k] : null; } catch (e) { out[k] = null; }
    }
    try { out.visible = n.visible; } catch (e) { out.visible = null; }
    return out;
  };

        let lastPage = null;
  const currentPage = () => {
    try {
      const p = figma.currentPage;
      if (p && p.children) { lastPage = { id: p.id, name: p.name }; return p; }
    } catch (e) {  }
    if (!lastPage) return null;
    try {
      const kids = figma.root.children;
      return kids.find((x) => x.id === lastPage.id) || kids.find((x) => x.name === lastPage.name) || null;
    } catch (e) { return null; }
  };

  const doc = () => {
    const page = currentPage();
    const pages = [];
    for (const p of figma.root.children) {
      let kids = null;
      try { kids = p.children.length; } catch (e) { kids = null; }
      pages.push({ id: p.id, name: p.name, children: kids });
    }
    let selection = [];
    if (page) { try { selection = page.selection.map((n) => n.id); } catch (e) { selection = []; } }
    return { page: page ? { id: page.id, name: page.name } : null, pages, selection };
  };

  const targets = () => {
    const page = currentPage();
    try { return page ? page.selection.map(describe) : []; } catch (e) { return []; }
  };

        const fire = async (name, payload = null, settleMs = 700) => {
    if (!registry.reg.get(name)) return { ret: null, unregistered: true };
    let ret;
    let threw = null;
    try { ret = dispatch.trigger(name, payload); } catch (e) { threw = String(e && e.message || e); }
    await sleep(settleMs);
    let serializable = true;
    let value = ret === undefined ? null : ret;
    try { value = JSON.parse(JSON.stringify(value === undefined ? null : value)); } catch (e) { serializable = false; value = null; }
    return { ret: value, retSerializable: serializable, retWasUndefined: ret === undefined, threw };
  };

  window.__actCli = {
    version: ${VERSION},
    fire,
    doc,
    targets,
    summary: () => ({
      version: ${VERSION},
      registryModule: registry.moduleId,
      registryExport: registry.exportName,
      registryCandidates: registry.candidates,
      dispatchModule: dispatch.moduleId,
      dispatchExport: dispatch.exportName,
      dispatchCandidates: dispatch.candidates,
      actions: registry.reg.getAll().size,
    }),
  };
  return window.__actCli.summary();
})()`;

export const ACTION_API_READY = `!!(window.__actCli && window.__actCli.version === ${VERSION})`;

function jsLiteral(value) {
  return JSON.stringify(value === undefined ? null : value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function docExpression() {
  return `(() => {
    const a = window.__actCli;
    if (!a) throw new Error('action API not set up');
    return { doc: a.doc(), targets: a.targets() };
  })()`;
}

export function selectPageExpression(name) {
  return `(async () => {
    const a = window.__actCli;
    if (!a) throw new Error('action API not set up');
    const figma = window.__figmaPluginApi;
    const page = figma.root.children.find((p) => p.name === ${jsLiteral(name)});
    if (!page) throw new Error('no page named ' + ${jsLiteral(name)});
    await figma.setCurrentPageAsync(page);
    return a.doc();
  })()`;
}

export function fireActionExpression({ action, args = null, settleMs = 700 }) {
  return `(async () => {
    const a = window.__actCli;
    if (!a) throw new Error('action API not set up');
    const fired = await a.fire(${jsLiteral(action)}, ${jsLiteral(args)}, ${Number(settleMs)});
    return {
      action: ${jsLiteral(action)},
      args: ${jsLiteral(args)},
      ret: fired.ret,
      retSerializable: fired.retSerializable,
      retWasUndefined: fired.retWasUndefined,
      threw: fired.threw,
      unregistered: fired.unregistered,
      doc: a.doc(),
      targets: a.targets(),
    };
  })()`;
}
