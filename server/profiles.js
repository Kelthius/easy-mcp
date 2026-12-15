'use strict';

const fs = require('fs');
const path = require('path');

const PROFILES_SCHEMA_VERSION = 1;
const DEFAULT_PROFILE_ID = 'default';
const MAX_PROFILES = 50;
const MAX_PROFILE_NAME_LEN = 30;
const MAX_PROJECT_DEFAULTS = 200;
const MAX_CLI_TOOLS = 40;
const VALID_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const PROFILE_KINDS = ['standard', 'csharp', 'rust', 'node', 'python', 'cli_restricted', 'custom'];
const STRUCTURED_SHELL_OFF_KINDS = new Set(['csharp', 'rust', 'node', 'python', 'cli_restricted']);
const SHELL_POLICIES = ['inherit', 'disabled'];
const READ_ONLY_OVERRIDES = ['inherit', 'force_read_only'];
const TOOL_POLICY_MODES = ['all_except_disabled', 'allowlist'];
const DOTNET_CONFIGURATIONS = ['Debug', 'Release'];
const NODE_PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'];
const PYTHON_TYPECHECKERS = ['pyright', 'mypy'];
const CLI_MODES = ['oneshot', 'repl', 'auto'];
const VALID_CLI_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const UNSAFE_REGEX_RE = /\((?:[^()\\]|\\.)*[*+?]\s*\)[*+{]|\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)[*+{]/;
const SHELL_BINARY_BASENAMES = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'csh', 'tcsh',
  'wsl', 'wsl.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe',
  'rundll32.exe', 'regsvr32.exe', 'busybox', 'env', 'ssh', 'ssh.exe'
]);

const GENERAL_INTERPRETER_BASENAMES = new Set([
  'python', 'python3', 'python.exe', 'python3.exe', 'py', 'py.exe',
  'node', 'node.exe', 'perl', 'perl.exe', 'ruby', 'ruby.exe',
  'php', 'php.exe', 'awk', 'gawk', 'mawk'
]);

const INTERPRETER_EVAL_FLAGS = new Set([
  '-c', '-e', '--eval', '-p', '--print', '-r', '-m', '--interactive', '-i'
]);

function resolveCanonicalBaseName(execPath) {
  const raw = String(execPath || '').trim();
  if (!raw) return '';
  let resolved = raw;
  try {
    resolved = fs.realpathSync(raw);
  } catch {}
  return path.basename(resolved.replace(/\\/g, '/')).toLowerCase();
}

function isShellBinaryPath(execPath) {
  const raw = String(execPath || '').trim();
  if (!raw) return false;
  const directBase = path.basename(raw.replace(/\\/g, '/')).toLowerCase();
  if (SHELL_BINARY_BASENAMES.has(directBase)) return true;
  const realBase = resolveCanonicalBaseName(raw);
  return SHELL_BINARY_BASENAMES.has(realBase);
}

/**
 * Flags bare scripting interpreters (e.g. python/node/perl with no fixed script in defaultArgs,
 * or with inline eval flags like -c / -e) that would let an AI execute arbitrary OS commands
 * despite CLI Sandbox restrictions.
 */
function isBareInterpreterPath(execPath, defaultArgs = []) {
  const raw = String(execPath || '').trim();
  if (!raw) return false;
  const directBase = path.basename(raw.replace(/\\/g, '/')).toLowerCase();
  const realBase = resolveCanonicalBaseName(raw);
  if (!GENERAL_INTERPRETER_BASENAMES.has(directBase) && !GENERAL_INTERPRETER_BASENAMES.has(realBase)) {
    return false;
  }
  const argsList = Array.isArray(defaultArgs) ? defaultArgs.map(a => String(a || '').trim()).filter(Boolean) : [];
  if (!argsList.length) return true;
  // Reject a dangling eval flag (e.g. `['-e']` or `['-c']`) where caller args supply the code string.
  return INTERPRETER_EVAL_FLAGS.has(argsList[argsList.length - 1].toLowerCase());
}

function validatePromptPattern(pattern) {
  const raw = String(pattern ?? '').trim();
  if (!raw) return '';
  if (raw.length > 200) throw new Error('promptPattern too long (limit 200 chars)');
  if (/[\r\n\0]/.test(raw)) throw new Error('promptPattern must be a single line without NUL characters');
  if (UNSAFE_REGEX_RE.test(raw)) {
    throw new Error('Unsafe promptPattern regex rejected (nested quantifiers can cause catastrophic backtracking)');
  }
  try {
    new RegExp(raw);
  } catch (err) {
    throw new Error(`Invalid promptPattern regex: ${err.message}`);
  }
  return raw;
}

function normalizeCliInt(val, def, min, max, fieldName, strict) {
  if (val === undefined || val === null || val === '') return def;
  const n = Number(val);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    if (strict) throw new Error(`${fieldName} must be an integer between ${min} and ${max}`);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.round(n)));
  }
  return n;
}

function normalizeCliTool(raw, { strict = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('CLI tool entry must be an object');
  }
  const identifier = String(raw.identifier ?? '').trim();
  if (!VALID_CLI_IDENTIFIER_RE.test(identifier)) {
    throw new Error('CLI tool identifier must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/');
  }

  const executablePath = String(raw.executablePath ?? '').trim();
  if (!executablePath || /[\r\n\0]/.test(executablePath) || executablePath.length > 1024) {
    throw new Error(`CLI tool "${identifier}": executablePath must be a single-line non-empty absolute path`);
  }
  if (!path.isAbsolute(executablePath)) {
    throw new Error(`CLI tool "${identifier}": executablePath must be an absolute filesystem path`);
  }

  const rawMode = raw.mode !== undefined ? String(raw.mode).trim().toLowerCase() : 'oneshot';
  let mode = rawMode;
  if (!CLI_MODES.includes(mode)) {
    if (strict) throw new Error(`CLI tool "${identifier}": mode must be one of ${CLI_MODES.join(', ')}`);
    mode = 'oneshot';
  }

  const defaultArgs = [];
  if (raw.defaultArgs !== undefined) {
    if (!Array.isArray(raw.defaultArgs)) {
      if (strict) throw new Error(`CLI tool "${identifier}": defaultArgs must be an array of strings`);
    } else {
      if (strict && raw.defaultArgs.length > 32) {
        throw new Error(`CLI tool "${identifier}": defaultArgs may contain at most 32 items`);
      }
      for (const a of raw.defaultArgs.slice(0, 32)) {
        if (typeof a !== 'string') {
          if (strict) throw new Error(`CLI tool "${identifier}": every defaultArgs item must be a string`);
          continue;
        }
        if (/[\r\n\0]/.test(a) || a.length > 512) {
          if (strict) throw new Error(`CLI tool "${identifier}": defaultArgs items must be single-line strings <= 512 chars`);
          continue;
        }
        if (!a.length) {
          if (strict) throw new Error(`CLI tool "${identifier}": defaultArgs items cannot be empty strings`);
          continue;
        }
        defaultArgs.push(a);
      }
    }
  }

  let promptPattern = '';
  if (raw.promptPattern !== undefined && String(raw.promptPattern).trim()) {
    try {
      promptPattern = validatePromptPattern(raw.promptPattern);
    } catch (err) {
      if (strict) throw new Error(`CLI tool "${identifier}": ${err.message}`);
      promptPattern = '';
    }
  }

  const idleTimeoutMs = normalizeCliInt(raw.idleTimeoutMs, 500, 100, 10000, `CLI tool "${identifier}" idleTimeoutMs`, strict);
  const noOutputSettleMs = normalizeCliInt(raw.noOutputSettleMs, 1200, 300, 15000, `CLI tool "${identifier}" noOutputSettleMs`, strict);
  const probeMs = normalizeCliInt(raw.probeMs, 1500, 300, 10000, `CLI tool "${identifier}" probeMs`, strict);
  const timeoutMs = normalizeCliInt(raw.timeoutMs, 60000, 1000, 300000, `CLI tool "${identifier}" timeoutMs`, strict);
  const maxSessionIdleMs = normalizeCliInt(raw.maxSessionIdleMs, 600000, 30000, 3600000, `CLI tool "${identifier}" maxSessionIdleMs`, strict);

  const rawExit = raw.exitCommand !== undefined ? String(raw.exitCommand).trim() : 'exit';
  if (/[\r\n\0]/.test(rawExit) || rawExit.length > 64) {
    if (strict) throw new Error(`CLI tool "${identifier}": exitCommand must be a single-line string <= 64 chars`);
  }
  const exitCommand = (/[\r\n\0]/.test(rawExit) ? 'exit' : rawExit.slice(0, 64));

  const rawDesc = raw.description !== undefined ? String(raw.description).trim() : '';
  if (rawDesc.length > 200 || /\0/.test(rawDesc)) {
    if (strict) throw new Error(`CLI tool "${identifier}": description must be <= 200 characters`);
  }
  const description = rawDesc.replace(/\0/g, '').slice(0, 200);

  const enabled = raw.enabled === undefined ? true : !!raw.enabled;
  const allowShellBinary = !!raw.allowShellBinary;

  if (strict && !allowShellBinary && (isShellBinaryPath(executablePath) || isBareInterpreterPath(executablePath, defaultArgs))) {
    const base = path.basename(executablePath.replace(/\\/g, '/'));
    const kindLabel = isShellBinaryPath(executablePath) ? 'shell interpreter' : 'unrestricted scripting interpreter';
    throw new Error(
      `CLI tool "${identifier}" points to ${kindLabel} "${base}", which bypasses CLI Sandbox restrictions. Pin a specific script in defaultArgs or confirm allowShellBinary: true to explicitly allow it.`
    );
  }

  return {
    identifier,
    executablePath,
    mode,
    defaultArgs,
    promptPattern,
    idleTimeoutMs,
    noOutputSettleMs,
    probeMs,
    exitCommand,
    timeoutMs,
    maxSessionIdleMs,
    description,
    enabled,
    ...(allowShellBinary ? { allowShellBinary: true } : {})
  };
}

const BUILT_IN_PROFILES = Object.freeze({
  default: Object.freeze({
    id: 'default',
    name: 'Default',
    description: 'Standard Easy MCP workspace tools following your dashboard security toggles.',
    kind: 'standard',
    builtIn: true,
    shellPolicy: 'inherit',
    readOnlyOverride: 'inherit',
    toolPolicy: Object.freeze({ mode: 'all_except_disabled', tools: Object.freeze([]) })
  }),
  csharp: Object.freeze({
    id: 'csharp',
    name: 'C# / .NET',
    description: 'Structured dotnet build, test, format, and project tools alongside file & git tools with general shell forced OFF.',
    kind: 'csharp',
    builtIn: true,
    shellPolicy: 'disabled',
    readOnlyOverride: 'inherit',
    toolPolicy: Object.freeze({ mode: 'all_except_disabled', tools: Object.freeze([]) }),
    csharpConfig: Object.freeze({
      dotnetPath: 'dotnet',
      defaultConfiguration: 'Debug',
      defaultTarget: ''
    })
  }),
  rust: Object.freeze({
    id: 'rust',
    name: 'Rust / Cargo',
    description: 'Structured cargo check, build, test, clippy, and fmt tools alongside file & git tools with general shell forced OFF.',
    kind: 'rust',
    builtIn: true,
    shellPolicy: 'disabled',
    readOnlyOverride: 'inherit',
    toolPolicy: Object.freeze({ mode: 'all_except_disabled', tools: Object.freeze([]) }),
    rustConfig: Object.freeze({
      cargoPath: 'cargo',
      defaultRelease: false,
      defaultManifestPath: '',
      allTargets: false
    })
  }),
  node: Object.freeze({
    id: 'node',
    name: 'Node.js / TS',
    description: 'Structured package.json script runner, Node test runner, and TypeScript typecheck alongside file & git tools with general shell forced OFF.',
    kind: 'node',
    builtIn: true,
    shellPolicy: 'disabled',
    readOnlyOverride: 'inherit',
    toolPolicy: Object.freeze({ mode: 'all_except_disabled', tools: Object.freeze([]) }),
    nodeConfig: Object.freeze({
      packageManager: 'npm',
      pmPath: '',
      nodePath: 'node',
      defaultWorkspaceDir: ''
    })
  }),
  python: Object.freeze({
    id: 'python',
    name: 'Python',
    description: 'Structured pytest, ruff lint/format, and pyright/mypy typecheck tools alongside file & git tools with general shell forced OFF.',
    kind: 'python',
    builtIn: true,
    shellPolicy: 'disabled',
    readOnlyOverride: 'inherit',
    toolPolicy: Object.freeze({ mode: 'all_except_disabled', tools: Object.freeze([]) }),
    pythonConfig: Object.freeze({
      pythonPath: 'python',
      defaultTestPath: '',
      typechecker: 'pyright'
    })
  }),
  'cli-sandbox': Object.freeze({
    id: 'cli-sandbox',
    name: 'CLI Sandbox',
    description: 'Restricted to configured local CLI executables plus active workspace file & git tools, with general shell forced OFF.',
    kind: 'cli_restricted',
    builtIn: true,
    shellPolicy: 'disabled',
    readOnlyOverride: 'inherit',
    toolPolicy: Object.freeze({ mode: 'all_except_disabled', tools: Object.freeze([]) }),
    cliTools: Object.freeze([])
  })
});

function cloneBuiltIn(id) {
  const base = BUILT_IN_PROFILES[id];
  if (!base) return null;
  return JSON.parse(JSON.stringify(base));
}

function defaultCsharpConfig() {
  return {
    dotnetPath: 'dotnet',
    defaultConfiguration: 'Debug',
    defaultTarget: ''
  };
}

function normalizeCsharpConfig(raw, { strict = false } = {}) {
  const base = defaultCsharpConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base;
  }
  const dotnetPath = raw.dotnetPath !== undefined ? String(raw.dotnetPath).trim() : base.dotnetPath;
  if (!dotnetPath || /[\r\n\0]/.test(dotnetPath) || dotnetPath.length > 500) {
    if (strict) throw new Error('csharpConfig.dotnetPath must be a single-line non-empty path (<= 500 chars)');
  } else {
    base.dotnetPath = dotnetPath;
  }

  if (raw.defaultConfiguration !== undefined) {
    const cfg = String(raw.defaultConfiguration).trim();
    if (!DOTNET_CONFIGURATIONS.includes(cfg)) {
      if (strict) throw new Error(`csharpConfig.defaultConfiguration must be one of: ${DOTNET_CONFIGURATIONS.join(', ')}`);
    } else {
      base.defaultConfiguration = cfg;
    }
  }

  if (raw.defaultTarget !== undefined) {
    const target = String(raw.defaultTarget).trim();
    if (/[\r\n\0]/.test(target) || target.length > 300) {
      if (strict) throw new Error('csharpConfig.defaultTarget must be a single-line relative path (<= 300 chars)');
    } else {
      base.defaultTarget = target;
    }
  }

  return base;
}

function defaultRustConfig() {
  return {
    cargoPath: 'cargo',
    defaultRelease: false,
    defaultManifestPath: '',
    allTargets: false
  };
}

function normalizeRustConfig(raw, { strict = false } = {}) {
  const base = defaultRustConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base;
  }
  const cargoPath = raw.cargoPath !== undefined ? String(raw.cargoPath).trim() : base.cargoPath;
  if (!cargoPath || /[\r\n\0]/.test(cargoPath) || cargoPath.length > 500) {
    if (strict) throw new Error('rustConfig.cargoPath must be a single-line non-empty path (<= 500 chars)');
  } else {
    base.cargoPath = cargoPath;
  }
  base.defaultRelease = !!raw.defaultRelease;
  base.allTargets = !!raw.allTargets;
  if (raw.defaultManifestPath !== undefined) {
    const mp = String(raw.defaultManifestPath).trim();
    if (/[\r\n\0]/.test(mp) || mp.length > 300) {
      if (strict) throw new Error('rustConfig.defaultManifestPath must be a single-line relative path (<= 300 chars)');
    } else {
      base.defaultManifestPath = mp;
    }
  }
  return base;
}

function defaultNodeConfig() {
  return {
    packageManager: 'npm',
    pmPath: '',
    nodePath: 'node',
    defaultWorkspaceDir: ''
  };
}

function normalizeNodeConfig(raw, { strict = false } = {}) {
  const base = defaultNodeConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base;
  }
  if (raw.packageManager !== undefined) {
    const pm = String(raw.packageManager).trim().toLowerCase();
    if (!NODE_PACKAGE_MANAGERS.includes(pm)) {
      if (strict) throw new Error(`nodeConfig.packageManager must be one of: ${NODE_PACKAGE_MANAGERS.join(', ')}`);
    } else {
      base.packageManager = pm;
    }
  }
  if (raw.pmPath !== undefined) {
    const pmp = String(raw.pmPath).trim();
    if (/[\r\n\0]/.test(pmp) || pmp.length > 500) {
      if (strict) throw new Error('nodeConfig.pmPath must be a single-line path (<= 500 chars)');
    } else {
      base.pmPath = pmp;
    }
  }
  const nodePath = raw.nodePath !== undefined ? String(raw.nodePath).trim() : base.nodePath;
  if (!nodePath || /[\r\n\0]/.test(nodePath) || nodePath.length > 500) {
    if (strict) throw new Error('nodeConfig.nodePath must be a single-line non-empty path (<= 500 chars)');
  } else {
    base.nodePath = nodePath;
  }
  if (raw.defaultWorkspaceDir !== undefined) {
    const wd = String(raw.defaultWorkspaceDir).trim();
    if (/[\r\n\0]/.test(wd) || wd.length > 300) {
      if (strict) throw new Error('nodeConfig.defaultWorkspaceDir must be a single-line relative path (<= 300 chars)');
    } else {
      base.defaultWorkspaceDir = wd;
    }
  }
  return base;
}

function defaultPythonConfig() {
  return {
    pythonPath: 'python',
    defaultTestPath: '',
    typechecker: 'pyright'
  };
}

function normalizePythonConfig(raw, { strict = false } = {}) {
  const base = defaultPythonConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base;
  }
  const pyPath = raw.pythonPath !== undefined ? String(raw.pythonPath).trim() : base.pythonPath;
  if (!pyPath || /[\r\n\0]/.test(pyPath) || pyPath.length > 500) {
    if (strict) throw new Error('pythonConfig.pythonPath must be a single-line non-empty path (<= 500 chars)');
  } else {
    base.pythonPath = pyPath;
  }
  if (raw.defaultTestPath !== undefined) {
    const tp = String(raw.defaultTestPath).trim();
    if (/[\r\n\0]/.test(tp) || tp.length > 300) {
      if (strict) throw new Error('pythonConfig.defaultTestPath must be a single-line relative path (<= 300 chars)');
    } else {
      base.defaultTestPath = tp;
    }
  }
  if (raw.typechecker !== undefined) {
    const tc = String(raw.typechecker).trim().toLowerCase();
    if (!PYTHON_TYPECHECKERS.includes(tc)) {
      if (strict) throw new Error(`pythonConfig.typechecker must be one of: ${PYTHON_TYPECHECKERS.join(', ')}`);
    } else {
      base.typechecker = tc;
    }
  }
  return base;
}

function normalizeToolPolicy(raw, { strict = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { mode: 'all_except_disabled', tools: [] };
  }
  const mode = raw.mode !== undefined ? String(raw.mode).trim() : 'all_except_disabled';
  if (!TOOL_POLICY_MODES.includes(mode)) {
    if (strict) throw new Error(`toolPolicy.mode must be one of: ${TOOL_POLICY_MODES.join(', ')}`);
    return { mode: 'all_except_disabled', tools: [] };
  }
  const tools = [];
  const seen = new Set();
  if (Array.isArray(raw.tools)) {
    for (const item of raw.tools) {
      if (typeof item !== 'string') continue;
      const clean = item.trim();
      if (!clean || clean.length > 80 || /[\r\n\0]/.test(clean) || seen.has(clean)) continue;
      seen.add(clean);
      tools.push(clean);
      if (tools.length >= 100) break;
    }
  }
  return { mode, tools };
}

function normalizeProfile(raw, { strict = false, existingBuiltInId = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Profile must be an object');
  }
  const id = String(existingBuiltInId || raw.id || '').trim().toLowerCase();
  if (!VALID_PROFILE_ID_RE.test(id)) {
    throw new Error('Profile id must match /^[a-z0-9][a-z0-9_-]{0,47}$/');
  }

  const builtInTemplate = BUILT_IN_PROFILES[id] || null;
  const builtIn = !!builtInTemplate;

  const rawName = raw.name !== undefined ? String(raw.name).trim() : (builtInTemplate ? builtInTemplate.name : '');
  if (!rawName || rawName.length > MAX_PROFILE_NAME_LEN || /[\r\n\0]/.test(rawName)) {
    if (strict) throw new Error(`Profile name must be 1–${MAX_PROFILE_NAME_LEN} single-line characters`);
  }
  const name = (rawName && !/[\r\n\0]/.test(rawName) ? rawName.slice(0, MAX_PROFILE_NAME_LEN) : (builtInTemplate ? builtInTemplate.name : id));

  const rawDesc = raw.description !== undefined
    ? String(raw.description).trim()
    : (builtInTemplate ? builtInTemplate.description : '');
  if (rawDesc.length > 240 || /\0/.test(rawDesc)) {
    if (strict) throw new Error('Profile description must be <= 240 characters');
  }
  const description = rawDesc.replace(/\0/g, '').slice(0, 240);

  let kind = builtInTemplate ? builtInTemplate.kind : String(raw.kind || 'custom').trim();
  if (!PROFILE_KINDS.includes(kind)) {
    if (strict) throw new Error(`Invalid profile kind: expected one of ${PROFILE_KINDS.join(', ')}`);
    kind = 'custom';
  }

  const defaultShellPolicy = builtInTemplate
    ? builtInTemplate.shellPolicy
    : (STRUCTURED_SHELL_OFF_KINDS.has(kind) ? 'disabled' : 'inherit');
  let shellPolicy = raw.shellPolicy !== undefined ? String(raw.shellPolicy).trim() : defaultShellPolicy;
  if (!SHELL_POLICIES.includes(shellPolicy)) {
    if (strict) throw new Error(`Invalid shellPolicy: expected one of ${SHELL_POLICIES.join(', ')}`);
    shellPolicy = defaultShellPolicy;
  }

  let readOnlyOverride = raw.readOnlyOverride !== undefined ? String(raw.readOnlyOverride).trim() : 'inherit';
  if (!READ_ONLY_OVERRIDES.includes(readOnlyOverride)) {
    if (strict) throw new Error(`Invalid readOnlyOverride: expected one of ${READ_ONLY_OVERRIDES.join(', ')}`);
    readOnlyOverride = 'inherit';
  }

  const rawToolPolicy = (raw.toolPolicy === undefined && !builtInTemplate && kind === 'custom')
    ? { mode: 'allowlist', tools: [] }
    : raw.toolPolicy;
  const toolPolicy = normalizeToolPolicy(rawToolPolicy, { strict });

  const out = {
    id,
    name,
    description,
    kind,
    builtIn,
    shellPolicy,
    readOnlyOverride,
    toolPolicy
  };

  if (kind === 'csharp') {
    out.csharpConfig = normalizeCsharpConfig(raw.csharpConfig, { strict });
  }
  if (kind === 'rust') {
    out.rustConfig = normalizeRustConfig(raw.rustConfig, { strict });
  }
  if (kind === 'node') {
    out.nodeConfig = normalizeNodeConfig(raw.nodeConfig, { strict });
  }
  if (kind === 'python') {
    out.pythonConfig = normalizePythonConfig(raw.pythonConfig, { strict });
  }
  if (kind === 'cli_restricted') {
    const rawCli = Array.isArray(raw.cliTools) ? raw.cliTools : [];
    if (strict && rawCli.length > MAX_CLI_TOOLS) {
      throw new Error(`A profile may configure at most ${MAX_CLI_TOOLS} CLI tools`);
    }
    const normalizedCli = [];
    const seenIds = new Set();
    for (const entry of rawCli.slice(0, MAX_CLI_TOOLS)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        if (strict) throw new Error('Each cliTools entry must be an object');
        continue;
      }
      let normEntry;
      try {
        normEntry = normalizeCliTool(entry, { strict });
      } catch (err) {
        if (strict) throw err;
        continue;
      }
      const lowId = normEntry.identifier.toLowerCase();
      if (seenIds.has(lowId)) {
        if (strict) throw new Error(`Duplicate CLI tool identifier "${normEntry.identifier}" (identifiers must be unique case-insensitively)`);
        continue;
      }
      seenIds.add(lowId);
      normalizedCli.push(normEntry);
    }
    out.cliTools = normalizedCli;
  }

  return out;
}

function canonicalizeForDiff(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const tools = Array.isArray(profile.toolPolicy?.tools)
    ? [...new Set(profile.toolPolicy.tools)].sort()
    : [];
  const base = {
    id: profile.id,
    name: profile.name,
    description: profile.description || '',
    kind: profile.kind,
    shellPolicy: profile.shellPolicy,
    readOnlyOverride: profile.readOnlyOverride,
    toolPolicy: {
      mode: profile.toolPolicy?.mode || 'all_except_disabled',
      tools: (profile.toolPolicy?.mode === 'allowlist') ? tools : []
    }
  };
  if (profile.kind === 'csharp') base.csharpConfig = normalizeCsharpConfig(profile.csharpConfig);
  if (profile.kind === 'rust') base.rustConfig = normalizeRustConfig(profile.rustConfig);
  if (profile.kind === 'node') base.nodeConfig = normalizeNodeConfig(profile.nodeConfig);
  if (profile.kind === 'python') base.pythonConfig = normalizePythonConfig(profile.pythonConfig);
  if (profile.kind === 'cli_restricted') base.cliTools = Array.isArray(profile.cliTools) ? profile.cliTools : [];
  return base;
}

function isBuiltInModified(profile) {
  if (!profile || typeof profile !== 'object') return false;
  const id = String(profile.id || '').trim().toLowerCase();
  const template = BUILT_IN_PROFILES[id];
  if (!template) return false;
  return JSON.stringify(canonicalizeForDiff(profile)) !== JSON.stringify(canonicalizeForDiff(template));
}

function defaultProjectKeyOf(dir) {
  const abs = path.resolve(String(dir || '.'));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function createProfileManager({
  easyMcpHome,
  projectKeyOf = defaultProjectKeyOf,
  onLog = () => {}
} = {}) {
  const homeDir = easyMcpHome || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.easy-mcp');
  const profilesFile = path.join(homeDir, 'profiles.json');

  let state = {
    version: PROFILES_SCHEMA_VERSION,
    activeProfileId: DEFAULT_PROFILE_ID,
    autoSwitchByProject: false,
    projectDefaults: {},
    profiles: {}
  };

  function writeAtomic(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      fs.writeFileSync(tmp, content, { mode: 0o600 });
      fs.renameSync(tmp, filePath);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(filePath, 0o600); } catch {}
      }
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  function saveState() {
    const payload = {
      version: PROFILES_SCHEMA_VERSION,
      activeProfileId: state.activeProfileId,
      autoSwitchByProject: !!state.autoSwitchByProject,
      projectDefaults: state.projectDefaults,
      profiles: state.profiles
    };
    writeAtomic(profilesFile, JSON.stringify(payload, null, 2) + '\n');
  }

  function buildDefaultsState() {
    const profiles = {};
    for (const id of Object.keys(BUILT_IN_PROFILES)) {
      profiles[id] = cloneBuiltIn(id);
    }
    return {
      version: PROFILES_SCHEMA_VERSION,
      activeProfileId: DEFAULT_PROFILE_ID,
      autoSwitchByProject: false,
      projectDefaults: {},
      profiles
    };
  }

  function loadState() {
    let raw = null;
    if (fs.existsSync(profilesFile)) {
      try {
        raw = JSON.parse(fs.readFileSync(profilesFile, 'utf8'));
      } catch (err) {
        onLog('warn', `Corrupted profiles.json ignored (${err?.message || 'parse error'}); falling back to built-in defaults`);
        state = buildDefaultsState();
        return;
      }
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      state = buildDefaultsState();
      return;
    }

    const next = buildDefaultsState();
    const rawProfiles = (raw.profiles && typeof raw.profiles === 'object' && !Array.isArray(raw.profiles))
      ? raw.profiles
      : {};

    let customCount = 0;
    const builtInCount = Object.keys(BUILT_IN_PROFILES).length;
    for (const [key, val] of Object.entries(rawProfiles)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const candidateId = String(val.id || key || '').trim().toLowerCase();
      if (!VALID_PROFILE_ID_RE.test(candidateId)) continue;
      const isBuiltIn = Object.prototype.hasOwnProperty.call(BUILT_IN_PROFILES, candidateId);
      if (!isBuiltIn && builtInCount + customCount >= MAX_PROFILES) continue;
      try {
        const mergedInput = isBuiltIn ? { ...cloneBuiltIn(candidateId), ...val, id: candidateId } : { ...val, id: candidateId };
        const norm = normalizeProfile(mergedInput, { strict: false, existingBuiltInId: isBuiltIn ? candidateId : null });
        next.profiles[norm.id] = norm;
        if (!isBuiltIn) customCount++;
      } catch {}
    }

    const reqActive = typeof raw.activeProfileId === 'string' ? raw.activeProfileId.trim().toLowerCase() : '';
    next.activeProfileId = Object.prototype.hasOwnProperty.call(next.profiles, reqActive)
      ? reqActive
      : DEFAULT_PROFILE_ID;

    next.autoSwitchByProject = !!raw.autoSwitchByProject;

    if (raw.projectDefaults && typeof raw.projectDefaults === 'object' && !Array.isArray(raw.projectDefaults)) {
      let count = 0;
      for (const [projKey, profId] of Object.entries(raw.projectDefaults)) {
        if (count >= MAX_PROJECT_DEFAULTS) break;
        const cleanKey = String(projKey || '').trim();
        const cleanProf = String(profId || '').trim().toLowerCase();
        if (!cleanKey || !Object.prototype.hasOwnProperty.call(next.profiles, cleanProf)) continue;
        next.projectDefaults[cleanKey] = cleanProf;
        count++;
      }
    }

    state = next;
  }

  loadState();

  function getActiveProfile() {
    return state.profiles[state.activeProfileId] || state.profiles[DEFAULT_PROFILE_ID] || cloneBuiltIn(DEFAULT_PROFILE_ID);
  }

  function getProfile(id) {
    const key = String(id || '').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(state.profiles, key) ? serializeProfile(state.profiles[key]) : null;
  }

  function serializeProfile(p) {
    const copy = JSON.parse(JSON.stringify(p));
    copy.modified = isBuiltInModified(copy);
    return copy;
  }

  function sortedProfilesList() {
    const builtInOrder = ['default', 'csharp', 'rust', 'node', 'python', 'cli-sandbox'];
    return Object.values(state.profiles)
      .map(serializeProfile)
      .sort((a, b) => {
        const ai = builtInOrder.indexOf(a.id);
        const bi = builtInOrder.indexOf(b.id);
        if (ai >= 0 && bi >= 0) return ai - bi;
        if (ai >= 0) return -1;
        if (bi >= 0) return 1;
        return a.name.localeCompare(b.name);
      });
  }

  function getState() {
    const profiles = {};
    for (const [k, v] of Object.entries(state.profiles)) {
      profiles[k] = serializeProfile(v);
    }
    return {
      version: PROFILES_SCHEMA_VERSION,
      activeProfileId: state.activeProfileId,
      autoSwitchByProject: !!state.autoSwitchByProject,
      projectDefaults: { ...state.projectDefaults },
      profiles,
      profilesList: sortedProfilesList()
    };
  }

  function getPinnedProfileIdForProject(projectRoot) {
    if (!projectRoot) return null;
    const key = projectKeyOf(projectRoot);
    if (Object.prototype.hasOwnProperty.call(state.projectDefaults, key)) {
      const pid = state.projectDefaults[key];
      return Object.prototype.hasOwnProperty.call(state.profiles, pid) ? pid : null;
    }
    if (process.platform === 'win32') {
      const low = key.toLowerCase();
      for (const [k, v] of Object.entries(state.projectDefaults)) {
        if (k.toLowerCase() === low && Object.prototype.hasOwnProperty.call(state.profiles, v)) return v;
      }
    }
    return null;
  }

  function getSummary(projectRoot, { replRunningCount = 0 } = {}) {
    const active = getActiveProfile();
    return {
      activeProfileId: active.id,
      activeProfileName: active.name,
      activeProfileKind: active.kind,
      activeProfileBuiltIn: !!active.builtIn,
      activeProfileModified: isBuiltInModified(active),
      activeProfileShellDisabled: active.shellPolicy === 'disabled',
      activeProfileReadOnly: active.readOnlyOverride === 'force_read_only',
      profilesCount: Object.keys(state.profiles).length,
      autoSwitchByProject: !!state.autoSwitchByProject,
      currentProjectPinnedProfileId: getPinnedProfileIdForProject(projectRoot),
      replRunningCount: Number(replRunningCount) || 0
    };
  }

  function setProjectPinInternal(projectRoot, profileId) {
    const key = projectKeyOf(projectRoot);
    if (process.platform === 'win32') {
      const low = key.toLowerCase();
      for (const k of Object.keys(state.projectDefaults)) {
        if (k.toLowerCase() === low && k !== key) delete state.projectDefaults[k];
      }
    }
    if (!profileId) {
      delete state.projectDefaults[key];
      return;
    }
    state.projectDefaults[key] = profileId;
    const keys = Object.keys(state.projectDefaults);
    if (keys.length > MAX_PROJECT_DEFAULTS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_PROJECT_DEFAULTS)) {
        delete state.projectDefaults[oldKey];
      }
    }
  }

  function activateProfile(id, { pinToProject = false, projectRoot = '' } = {}) {
    const targetId = String(id || '').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(state.profiles, targetId)) {
      throw new Error(`Unknown profile: ${id || '(empty)'}`);
    }
    const previousId = state.activeProfileId;
    const changed = previousId !== targetId;
    state.activeProfileId = targetId;
    if (pinToProject && projectRoot) {
      setProjectPinInternal(projectRoot, targetId);
    }
    saveState();
    return {
      changed,
      previousId,
      profile: serializeProfile(state.profiles[targetId])
    };
  }

  function saveProfile(rawProfile) {
    if (!rawProfile || typeof rawProfile !== 'object' || Array.isArray(rawProfile)) {
      throw new Error('profile object is required');
    }
    const candidateId = String(rawProfile.id || '').trim().toLowerCase();
    const isBuiltIn = Object.prototype.hasOwnProperty.call(BUILT_IN_PROFILES, candidateId);
    const exists = Object.prototype.hasOwnProperty.call(state.profiles, candidateId);
    if (!exists && Object.keys(state.profiles).length >= MAX_PROFILES) {
      throw new Error(`Maximum of ${MAX_PROFILES} profiles reached`);
    }
    const norm = normalizeProfile(rawProfile, { strict: true, existingBuiltInId: isBuiltIn ? candidateId : null });
    state.profiles[norm.id] = norm;
    saveState();
    return {
      profile: serializeProfile(norm),
      isActive: state.activeProfileId === norm.id,
      created: !exists
    };
  }

  function deleteProfile(id) {
    const targetId = String(id || '').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(state.profiles, targetId)) {
      throw new Error(`Unknown profile: ${id || '(empty)'}`);
    }
    if (Object.prototype.hasOwnProperty.call(BUILT_IN_PROFILES, targetId) || state.profiles[targetId].builtIn) {
      throw new Error(`Built-in profile "${targetId}" cannot be deleted (use Reset instead)`);
    }
    delete state.profiles[targetId];
    for (const [projKey, profId] of Object.entries(state.projectDefaults)) {
      if (profId === targetId) delete state.projectDefaults[projKey];
    }
    let fellBackToDefault = false;
    if (state.activeProfileId === targetId) {
      state.activeProfileId = DEFAULT_PROFILE_ID;
      fellBackToDefault = true;
    }
    saveState();
    return {
      deletedId: targetId,
      fellBackToDefault,
      activeProfileId: state.activeProfileId
    };
  }

  function resetBuiltInProfile(id) {
    const targetId = String(id || '').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(BUILT_IN_PROFILES, targetId)) {
      throw new Error(`Profile "${id || '(empty)'}" is not a built-in profile`);
    }
    const fresh = cloneBuiltIn(targetId);
    state.profiles[targetId] = fresh;
    saveState();
    return {
      profile: serializeProfile(fresh),
      isActive: state.activeProfileId === targetId
    };
  }

  function setProjectBinding({ autoSwitchByProject, pinCurrentProject, unpinCurrentProject, projectRoot, profileId } = {}) {
    if (typeof autoSwitchByProject === 'boolean') {
      state.autoSwitchByProject = autoSwitchByProject;
    }
    if (unpinCurrentProject && projectRoot) {
      setProjectPinInternal(projectRoot, null);
    } else if (pinCurrentProject && projectRoot) {
      const targetId = profileId ? String(profileId).trim().toLowerCase() : state.activeProfileId;
      if (!Object.prototype.hasOwnProperty.call(state.profiles, targetId)) {
        throw new Error(`Unknown profile: ${targetId}`);
      }
      setProjectPinInternal(projectRoot, targetId);
    }
    saveState();
    return {
      autoSwitchByProject: !!state.autoSwitchByProject,
      projectDefaults: { ...state.projectDefaults },
      currentProjectPinnedProfileId: getPinnedProfileIdForProject(projectRoot)
    };
  }

  function handleProjectChanged(projectRoot) {
    if (!state.autoSwitchByProject || !projectRoot) {
      return { switched: false, previousId: state.activeProfileId, profile: getActiveProfile() };
    }
    const pinned = getPinnedProfileIdForProject(projectRoot);
    if (!pinned || pinned === state.activeProfileId) {
      return { switched: false, previousId: state.activeProfileId, profile: getActiveProfile() };
    }
    const previousId = state.activeProfileId;
    state.activeProfileId = pinned;
    saveState();
    return {
      switched: true,
      previousId,
      profile: serializeProfile(state.profiles[pinned])
    };
  }

  return {
    profilesFile,
    getState,
    getActiveProfile,
    getProfile,
    getSummary,
    getPinnedProfileIdForProject,
    activateProfile,
    saveProfile,
    deleteProfile,
    resetBuiltInProfile,
    setProjectBinding,
    handleProjectChanged,
    reload: loadState
  };
}

module.exports = {
  PROFILES_SCHEMA_VERSION,
  DEFAULT_PROFILE_ID,
  MAX_PROFILES,
  MAX_PROFILE_NAME_LEN,
  MAX_PROJECT_DEFAULTS,
  MAX_CLI_TOOLS,
  VALID_PROFILE_ID_RE,
  PROFILE_KINDS,
  SHELL_POLICIES,
  READ_ONLY_OVERRIDES,
  TOOL_POLICY_MODES,
  DOTNET_CONFIGURATIONS,
  NODE_PACKAGE_MANAGERS,
  PYTHON_TYPECHECKERS,
  CLI_MODES,
  VALID_CLI_IDENTIFIER_RE,
  SHELL_BINARY_BASENAMES,
  BUILT_IN_PROFILES,
  isShellBinaryPath,
  isBuiltInModified,
  validatePromptPattern,
  normalizeCliTool,
  normalizeProfile,
  createProfileManager
};
