import { parseRequestObject } from '../core/protocol.mjs';


function parseIntFlag(raw, flag) {
  if (raw === undefined || !/^-?\d+$/.test(raw)) {
    return { ok: false, error: `Flag ${flag} requires an integer value` };
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    return { ok: false, error: `Flag ${flag} out of safe integer range` };
  }
  return { ok: true, value: n };
}


function parseIntList(raw, label) {
  if (raw === undefined || raw.length === 0) {
    return { ok: false, error: `${label} requires one or more comma-separated non-negative integers` };
  }
  const parts = raw.split(',');
  const out = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) {
      return { ok: false, error: `Invalid non-negative integer in ${label}: ${p}` };
    }
    const n = Number(p);
    if (!Number.isSafeInteger(n)) {
      return { ok: false, error: `Integer out of range in ${label}: ${p}` };
    }
    out.push(n);
  }
  return { ok: true, values: out };
}


export function parseCliArgs(argv) {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    return { ok: true, command: Object.freeze({ kind: 'help' }) };
  }

  const head = argv[0];

  if (head === 'schema') {
    if (argv.length > 1) {
      return {
        ok: false,
        kind: 'parse_error',
        error: { code: 'UNEXPECTED_ARG', message: `Unexpected argument for schema: ${argv[1]}` },
      };
    }
    return { ok: true, command: Object.freeze({ kind: 'schema' }) };
  }

  if (head === 'pipe') {
    let executable;
    let userDataDir;
    let profileSource;
    let cookiesPath;
    
    const extraArgs = [];

    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i];
      if (tok === '--executable') {
        const val = argv[++i];
        if (!val) {
          return { ok: false, kind: 'parse_error', error: { code: 'MISSING_VALUE', message: 'Flag --executable requires a path' } };
        }
        executable = val;
      } else if (tok === '--user-data-dir') {
        const val = argv[++i];
        if (!val) {
          return { ok: false, kind: 'parse_error', error: { code: 'MISSING_VALUE', message: 'Flag --user-data-dir requires a path' } };
        }
        userDataDir = val;
      } else if (tok === '--profile-source') {
        const val = argv[++i];
        if (!val) {
          return { ok: false, kind: 'parse_error', error: { code: 'MISSING_VALUE', message: 'Flag --profile-source requires a path' } };
        }
        profileSource = val;
      } else if (tok === '--cookies') {
        const val = argv[++i];
        if (!val) {
          return { ok: false, kind: 'parse_error', error: { code: 'MISSING_VALUE', message: 'Flag --cookies requires a JSON file path' } };
        }
        cookiesPath = val;
      } else if (tok === '--arg') {
        const val = argv[++i];
        if (val === undefined) {
          return { ok: false, kind: 'parse_error', error: { code: 'MISSING_VALUE', message: 'Flag --arg requires a value' } };
        }
        extraArgs.push(val);
      } else {
        return {
          ok: false,
          kind: 'parse_error',
          error: { code: 'UNEXPECTED_ARG', message: `Unknown pipe argument: ${tok}` },
        };
      }
    }

    if (cookiesPath !== undefined && executable === undefined) {
      return {
        ok: false,
        kind: 'parse_error',
        error: { code: 'MISSING_EXECUTABLE', message: 'Flag --cookies requires explicit --executable <path>' },
      };
    }

    const cmd = { kind: 'pipe', args: Object.freeze(extraArgs) };
    if (executable !== undefined) cmd.executable = executable;
    if (userDataDir !== undefined) cmd.userDataDir = userDataDir;
    if (profileSource !== undefined) cmd.profileSource = profileSource;
    if (cookiesPath !== undefined) cmd.cookiesPath = cookiesPath;
    return { ok: true, command: Object.freeze(cmd) };
  }

  
  let op;
  let rest;
  if (head === 'wasm' || head === 'asar' || head === 'js' || head === 'fig' || head === 'kiwi' || head === 'png') {
    const sub = argv[1];
    if (!sub) {
      return {
        ok: false,
        kind: 'parse_error',
        error: { code: 'MISSING_SUBCOMMAND', message: `Subcommand required after "${head}"` },
      };
    }
    op = `${head}.${sub}`;
    rest = argv.slice(2);
  } else {
    op = head;
    rest = argv.slice(1);
  }

  const raw = buildRawRequestFromSubcommand(op, rest);
  if (!raw.ok) return raw;

  const parsed = parseRequestObject(raw.raw);
  if (!parsed.ok) return parsed;
  return { ok: true, command: Object.freeze({ kind: 'single', request: parsed.value }) };
}


function buildRawRequestFromSubcommand(op, rest) {
  
  const pos = [];
  
  const req = { op };

  switch (op) {
    case 'wasm.parse': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--details' || tok === '--include-details') {
          req.includeDetails = true;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for wasm.parse: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 1) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli wasm parse <path> [--details]' } };
      }
      req.path = pos[0];
      return { ok: true, raw: req };
    }

    case 'wasm.symbols': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--contains') {
          req.contains = rest[++i];
        } else if (tok === '--offset') {
          const n = parseIntFlag(rest[++i], '--offset');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.offset = n.value;
        } else if (tok === '--limit') {
          const n = parseIntFlag(rest[++i], '--limit');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.limit = n.value;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for wasm.symbols: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 1) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli wasm symbols <path> [--contains <str>] [--offset <n>] [--limit <n>]' } };
      }
      req.path = pos[0];
      return { ok: true, raw: req };
    }

    case 'wasm.carve': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--out-dir') {
          req.outDir = rest[++i];
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for wasm.carve: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 1) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli wasm carve <path> [--out-dir <dir>]' } };
      }
      req.path = pos[0];
      return { ok: true, raw: req };
    }

    case 'wasm.strings': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--min-length') {
          const n = parseIntFlag(rest[++i], '--min-length');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.minLength = n.value;
        } else if (tok === '--contains') {
          req.contains = rest[++i];
        } else if (tok === '--prefix') {
          req.prefix = rest[++i];
        } else if (tok === '--offset') {
          const n = parseIntFlag(rest[++i], '--offset');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.offset = n.value;
        } else if (tok === '--limit') {
          const n = parseIntFlag(rest[++i], '--limit');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.limit = n.value;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for wasm.strings: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 1) {
        return {
          ok: false,
          kind: 'parse_error',
          error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli wasm strings <path> [--min-length <n>] [--contains <str>] [--prefix <str>] [--offset <n>] [--limit <n>]' },
        };
      }
      req.path = pos[0];
      return { ok: true, raw: req };
    }

    case 'wasm.calls': {
      
      const funcIndices = [];
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--func' || tok === '--funcs') {
          const list = parseIntList(rest[++i], tok);
          if (!list.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: list.error } };
          funcIndices.push(...list.values);
        } else if (tok === '--no-names') {
          req.includeNames = false;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for wasm.calls: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length < 1) {
        return {
          ok: false,
          kind: 'parse_error',
          error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli wasm calls <path> <idx[,idx...]> | --func <idx> [--no-names]' },
        };
      }
      req.path = pos[0];
      for (let p = 1; p < pos.length; p += 1) {
        const list = parseIntList(pos[p], 'funcIndices');
        if (!list.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: list.error } };
        funcIndices.push(...list.values);
      }
      if (funcIndices.length === 0) {
        return {
          ok: false,
          kind: 'parse_error',
          error: { code: 'MISSING_FIELD', message: 'wasm calls requires at least one function index (positional or --func)' },
        };
      }
      req.funcIndices = funcIndices;
      return { ok: true, raw: req };
    }

    case 'wasm.diff': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--limit') {
          const n = parseIntFlag(rest[++i], '--limit');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.limit = n.value;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for wasm.diff: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 2) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli wasm diff <pathA> <pathB> [--limit <n>]' } };
      }
      req.pathA = pos[0];
      req.pathB = pos[1];
      return { ok: true, raw: req };
    }

    case 'wasm.disasm': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--func') {
          const n = parseIntFlag(rest[++i], '--func');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.funcIndex = n.value;
        } else if (tok === '--no-names') {
          req.includeNames = false;
        } else if (tok === '--max-instructions') {
          const n = parseIntFlag(rest[++i], '--max-instructions');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.maxInstructions = n.value;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for wasm.disasm: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (req.funcIndex !== undefined) {
        if (pos.length !== 1) {
          return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli wasm disasm <path> <funcIndex> [--no-names] [--max-instructions <n>]' } };
        }
        req.path = pos[0];
        return { ok: true, raw: req };
      }
      if (pos.length !== 2) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli wasm disasm <path> <funcIndex> [--no-names] [--max-instructions <n>]' } };
      }
      const n = parseIntFlag(pos[1], 'funcIndex');
      if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: n.error } };
      req.path = pos[0];
      req.funcIndex = n.value;
      return { ok: true, raw: req };
    }

    case 'asar.tree': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--hash') {
          req.hash = true;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for asar.tree: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 1) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli asar tree <path> [--hash]' } };
      }
      req.path = pos[0];
      return { ok: true, raw: req };
    }

    case 'asar.read': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--encoding') {
          req.encoding = rest[++i];
        } else if (tok === '--offset') {
          const n = parseIntFlag(rest[++i], '--offset');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.offset = n.value;
        } else if (tok === '--length') {
          const n = parseIntFlag(rest[++i], '--length');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.length = n.value;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for asar.read: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 2) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli asar read <path> <entry> [--encoding utf8|base64|hex] [--offset <n>] [--length <n>]' } };
      }
      req.path = pos[0];
      req.entry = pos[1];
      return { ok: true, raw: req };
    }

    case 'asar.diff': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for asar.diff: ${tok}` } };
        }
        pos.push(tok);
      }
      if (pos.length !== 2) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli asar diff <pathA> <pathB>' } };
      }
      req.pathA = pos[0];
      req.pathB = pos[1];
      return { ok: true, raw: req };
    }

    case 'js.chunks': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for js.chunks: ${tok}` } };
        }
        pos.push(tok);
      }
      if (pos.length !== 1) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli js chunks <path>' } };
      }
      req.path = pos[0];
      return { ok: true, raw: req };
    }

    case 'js.module': {
      let hasSpan = false;
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--start') {
          const n = parseIntFlag(rest[++i], '--start');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.start = n.value;
          hasSpan = true;
        } else if (tok === '--end') {
          const n = parseIntFlag(rest[++i], '--end');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.end = n.value;
          hasSpan = true;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for js.module: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (hasSpan) {
        if (pos.length !== 1) {
          return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli js module <path> --start <n> --end <n>' } };
        }
        req.path = pos[0];
        return { ok: true, raw: req };
      }
      if (pos.length !== 2) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli js module <path> <moduleId>' } };
      }
      req.path = pos[0];
      req.moduleId = pos[1];
      return { ok: true, raw: req };
    }

    case 'js.calls': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--offset') {
          const n = parseIntFlag(rest[++i], '--offset');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.offset = n.value;
        } else if (tok === '--limit') {
          const n = parseIntFlag(rest[++i], '--limit');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.limit = n.value;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for js.calls: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 2) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli js calls <path> <callee> [--offset <n>] [--limit <n>]' } };
      }
      req.path = pos[0];
      req.callee = pos[1];
      return { ok: true, raw: req };
    }

    case 'kiwi.schema': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for kiwi.schema: ${tok}` } };
        }
        pos.push(tok);
      }
      if (pos.length !== 1) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli kiwi schema <path>' } };
      }
      req.path = pos[0];
      return { ok: true, raw: req };
    }

    case 'kiwi.decode': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--root-type') {
          req.rootType = rest[++i];
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for kiwi.decode: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 2) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli kiwi decode <schemaPath> <dataPath> [--root-type <name>]' } };
      }
      req.schemaPath = pos[0];
      req.dataPath = pos[1];
      return { ok: true, raw: req };
    }

    case 'fig.parse': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for fig.parse: ${tok}` } };
        }
        pos.push(tok);
      }
      if (pos.length !== 1) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli fig parse <path>' } };
      }
      req.path = pos[0];
      return { ok: true, raw: req };
    }

    case 'fig.decode': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--root-type') {
          req.rootType = rest[++i];
        } else if (tok === '--no-data') {
          req.includeData = false;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for fig.decode: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 1) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli fig decode <path> [--root-type <name>] [--no-data]' } };
      }
      req.path = pos[0];
      return { ok: true, raw: req };
    }

    case 'png.diff': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--max-channel-delta') {
          const n = parseIntFlag(rest[++i], '--max-channel-delta');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.maxChannelDelta = n.value;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for png.diff: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 2) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli png diff <pathA> <pathB> [--max-channel-delta <n>]' } };
      }
      req.pathA = pos[0];
      req.pathB = pos[1];
      return { ok: true, raw: req };
    }

    case 'hash': {
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--canonical-json') {
          req.canonicalJson = true;
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for hash: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 1) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli hash <path> [--canonical-json]' } };
      }
      req.path = pos[0];
      return { ok: true, raw: req };
    }

    case 'diff': {
      
      const opaquePaths = [];
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (tok === '--max-paths') {
          const n = parseIntFlag(rest[++i], '--max-paths');
          if (!n.ok) return { ok: false, kind: 'parse_error', error: { code: 'INVALID_FLAG', message: n.error } };
          req.maxPaths = n.value;
        } else if (tok === '--opaque-path') {
          const ptr = rest[++i];
          if (ptr === undefined) {
            return { ok: false, kind: 'parse_error', error: { code: 'MISSING_VALUE', message: 'Flag --opaque-path requires a JSON Pointer' } };
          }
          opaquePaths.push(ptr);
        } else if (tok.startsWith('--')) {
          return { ok: false, kind: 'parse_error', error: { code: 'UNKNOWN_FLAG', message: `Unknown flag for diff: ${tok}` } };
        } else {
          pos.push(tok);
        }
      }
      if (pos.length !== 2) {
        return { ok: false, kind: 'parse_error', error: { code: 'INVALID_ARGS', message: 'Usage: figma-cli diff <pathA> <pathB> [--max-paths <n>] [--opaque-path <ptr>]' } };
      }
      req.pathA = pos[0];
      req.pathB = pos[1];
      if (opaquePaths.length > 0) req.opaquePaths = opaquePaths;
      return { ok: true, raw: req };
    }

    default:
      return {
        ok: false,
        kind: 'parse_error',
        error: { code: 'UNKNOWN_COMMAND', message: `Unknown subcommand: ${op}` },
      };
  }
}

export const CLI_USAGE = [
  'figma-cli — non-interpretive deterministic CLI for figma-headless',
  '',
  'Subcommands:',
  '  figma-cli wasm parse <path> [--details]',
  '  figma-cli wasm symbols <path> [--contains <str>] [--offset <n>] [--limit <n>]',
  '  figma-cli wasm carve <path> [--out-dir <dir>]',
  '  figma-cli wasm strings <path> [--min-length <n>] [--contains <str>] [--prefix <str>] [--offset <n>] [--limit <n>]',
  '  figma-cli wasm calls <path> <idx[,idx...]> | --func <idx> [--no-names]',
  '  figma-cli wasm diff <pathA> <pathB> [--limit <n>]',
  '  figma-cli wasm disasm <path> <funcIndex> [--no-names] [--max-instructions <n>]',
  '  figma-cli asar tree <path> [--hash]',
  '  figma-cli asar read <path> <entry> [--encoding utf8|base64|hex] [--offset <n>] [--length <n>]',
  '  figma-cli asar diff <pathA> <pathB>',
  '  figma-cli js chunks <path>',
  '  figma-cli js module <path> <moduleId>',
  '  figma-cli js module <path> --start <n> --end <n>',
  '  figma-cli js calls <path> <callee> [--offset <n>] [--limit <n>]',
  '  figma-cli kiwi schema <path>',
  '  figma-cli kiwi decode <schemaPath> <dataPath> [--root-type <name>]',
  '  figma-cli fig parse <path>',
  '  figma-cli fig decode <path> [--root-type <name>] [--no-data]',
  '  figma-cli png diff <pathA> <pathB> [--max-channel-delta <n>]',
  '  figma-cli hash <path> [--canonical-json]',
  '  figma-cli diff <pathA> <pathB> [--max-paths <n>] [--opaque-path <ptr>]...',
  '  figma-cli pipe [--executable <path>] [--user-data-dir <dir>] [--profile-source <dir>] [--cookies <json-path>] [--arg <arg>]...',
  '  figma-cli schema',
  '  figma-cli help',
].join('\n');
