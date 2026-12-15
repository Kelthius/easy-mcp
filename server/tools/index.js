'use strict';

const { ScopeError } = require('../security');
const { scopeAllowsShell } = require('../oauth');
const { createCliRunner } = require('../cli-runner');

const { stripAnsi, sliceCommandOutput, redactProjectRoot } = require('./shared/output');
const { validateSchemaValue } = require('./shared/validation');
const { countLineDiff, findClosestRegion } = require('./shared/edit-engine');
const { createFsHelpers } = require('./shared/fs-helpers');
const {
  MIN_DETACH_AFTER_MS,
  MAX_DETACH_AFTER_MS,
  DEFAULT_DETACH_AFTER_MS,
  clampDetachAfterMs,
  createProcessRunner
} = require('./shared/runner');
const { deriveToolMetadata } = require('./shared/metadata');
const { createPromptsAndResources } = require('./prompts-resources');

// Core tool modules
const fileReadMod = require('./core/file-read');
const fileWriteMod = require('./core/file-write');
const fileEditMod = require('./core/file-edit');
const searchMod = require('./core/search');
const shellMod = require('./core/shell');
const gitMod = require('./core/git');
const webMod = require('./core/web');
const cliMod = require('./core/cli');
const batchMod = require('./core/batch');

// Language profile tool modules
const dotnetMod = require('./profiles/dotnet');
const cargoMod = require('./profiles/cargo');
const nodeMod = require('./profiles/node');
const pythonMod = require('./profiles/python');

// Preserve exact deterministic tool order
const byName = new Map();
for (const mod of [
  fileReadMod, fileWriteMod, fileEditMod, searchMod, shellMod,
  gitMod, webMod, cliMod, batchMod,
  dotnetMod, cargoMod, nodeMod, pythonMod
]) {
  for (const spec of mod.tools) {
    byName.set(spec.name, spec);
  }
}

const ORDERED_TOOL_NAMES = [
  'read_file', 'read_files', 'file_outline',
  'write_file', 'write_files', 'edit_file', 'edit_files',
  'list_directory', 'search_files', 'get_file_info',
  'delete_file', 'move_file', 'create_directory', 'find_files',
  'execute_command', 'background_job', 'git', 'project_summary',
  'fetch_url', 'run_preset', 'set_project',
  'dotnet_build', 'dotnet_test', 'dotnet_format', 'dotnet_project',
  'cargo_check', 'cargo_build', 'cargo_test', 'cargo_lint',
  'node_script', 'node_test', 'node_typecheck',
  'python_test', 'python_lint', 'python_typecheck',
  'batch', 'read_batch', 'available_paths', 'execute'
];

const ALL_TOOL_SPECS = ORDERED_TOOL_NAMES.map(name => {
  const spec = byName.get(name);
  if (!spec) throw new Error(`Missing tool spec: ${name}`);
  return spec;
});

const {
  TOOL_CATEGORIES,
  SHELL_EXEC_TOOLS,
  PROFILE_EXEC_TOOLS,
  SHELL_READ_TOOLS,
  READ_ONLY_TOOLS,
  DESTRUCTIVE_TOOLS,
  IDEMPOTENT_TOOLS,
  FRIENDLY_TOOL_NAMES,
  TOOL_SUMMARIES,
  isToolAllowedByScope,
  requiredScopeForTool,
  formatCallSummary
} = deriveToolMetadata(ALL_TOOL_SPECS);

function createToolRegistry({
  pathGuard,
  snapshots,
  getProjectRoot,
  setProjectAsync,
  isReadOnly,
  isDisableShell,
  isSkipJail,
  isProtectSecrets,
  getDisabledTools,
  getActiveProfile = () => null,
  loadPresets,
  redactSecrets = (s) => String(s ?? ''),
  onLog = () => {},
  onCallStarted,
  onBatchProgress: onBatchProgressHook = null,
  onCallCompleted,
  onJobsChanged,
  onJobActivity = null,
  onReplStateChanged = () => {},
  cliRunner: externalCliRunner = null,
  nextCallId
}) {
  const DEFAULT_FALLBACK_PROFILE = {
    id: 'default',
    name: 'Default',
    kind: 'standard',
    builtIn: true,
    shellPolicy: 'inherit',
    readOnlyOverride: 'inherit',
    toolPolicy: { mode: 'all_except_disabled', tools: [] }
  };

  function resolveActiveProfile() {
    try {
      const p = typeof getActiveProfile === 'function' ? getActiveProfile() : null;
      if (p && typeof p === 'object') return p;
    } catch {}
    return DEFAULT_FALLBACK_PROFILE;
  }

  function getEffectivePolicy(profile = resolveActiveProfile()) {
    const effReadOnly = isReadOnly() || profile.readOnlyOverride === 'force_read_only';
    const effDisableShell = isDisableShell() || profile.shellPolicy === 'disabled';
    return { profile, effReadOnly, effDisableShell };
  }

  function isToolBlockedByProfile(tool, profile = resolveActiveProfile()) {
    if (Array.isArray(tool.profileKinds) && !tool.profileKinds.includes(profile.kind)) {
      return 'kind_mismatch';
    }
    if (profile.toolPolicy && profile.toolPolicy.mode === 'allowlist') {
      const allowed = Array.isArray(profile.toolPolicy.tools) ? profile.toolPolicy.tools : [];
      if (!allowed.includes(tool.name)) return 'not_in_allowlist';
    }
    return null;
  }

  const fsHelpers = createFsHelpers({
    pathGuard,
    getProjectRoot,
    isProtectSecrets,
    snapshots
  });

  let cliRunner = null;

  const runner = createProcessRunner({
    pathGuard,
    getProjectRoot,
    isSkipJail,
    loadPresets,
    redactSecrets,
    onLog,
    onJobsChanged,
    onJobActivity,
    resolveActiveProfile,
    getCliRunner: () => cliRunner
  });

  cliRunner = externalCliRunner || createCliRunner({
    getProjectRoot,
    resolveWin32PresetSpawn: runner.resolveWin32PresetSpawn,
    promoteChildToJob: runner.promoteChildToJob,
    killJob: runner.killJob,
    pruneFinishedJobs: runner.pruneFinishedJobs,
    redactSecrets,
    stripAnsi,
    sliceCommandOutput,
    onLog,
    onReplStateChanged
  });

  let TOOLS = [];

  function permittedProfileExecTools(profile = resolveActiveProfile()) {
    const disabledTools = getDisabledTools();
    return TOOLS
      .filter(t => t.profileExec && !isToolBlockedByProfile(t, profile) && !disabledTools.has(t.name))
      .map(t => t.name);
  }

  function validateToolInvocation(name, toolArgs, authCtx = null, opts = {}) {
    const argFieldPrefix = opts.argFieldPrefix || 'arguments';
    if (opts.disallowBatch && (name === 'batch' || name === 'read_batch')) {
      throw new Error('Nested batch calls are not allowed');
    }
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    if (authCtx && authCtx.scopes && !isToolAllowedByScope(tool, authCtx.scopes)) {
      const reqScope = requiredScopeForTool(tool);
      throw new ScopeError(
        reqScope,
        `Insufficient OAuth scope for tool "${name}" (requires "${reqScope}", token has "${authCtx.scope || 'none'}")`
      );
    }
    const { profile, effReadOnly, effDisableShell } = getEffectivePolicy();
    const profileBlockReason = isToolBlockedByProfile(tool, profile);
    if (profileBlockReason) {
      const execAlt = name === 'execute_command' ? permittedProfileExecTools(profile) : [];
      const hint = execAlt.length ? ` Use ${execAlt.join(', ')} instead.` : '';
      throw new Error(`Tool "${name}" is not enabled in the active profile "${profile.name}".${hint}`);
    }
    if (getDisabledTools().has(name)) throw new Error(`Tool "${name}" is currently disabled in the Easy MCP dashboard`);
    if (name === 'set_project' && !isSkipJail()) throw new Error('set_project is disabled while the folder jail is on; switch projects in the Easy MCP dashboard');
    if (effReadOnly && (tool.write || tool.shell || tool.preset || tool.profileExec)) {
      if (profile.readOnlyOverride === 'force_read_only' && !isReadOnly()) {
        throw new Error(`Active profile "${profile.name}" enforces Read-Only mode (file writes and command execution are blocked)`);
      }
      throw new Error('Server is read-only (file writes and command execution are blocked)');
    }
    if (effDisableShell && tool.shell) {
      if (profile.shellPolicy === 'disabled') {
        const execAlt = permittedProfileExecTools(profile);
        const hint = execAlt.length ? ` Use ${execAlt.join(', ')} instead.` : '';
        throw new Error(`Tool "${name}" is disabled by the active profile "${profile.name}".${hint}`);
      }
      throw new Error('Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Easy MCP dashboard.');
    }
    const normalizedArgs = toolArgs === undefined ? {} : toolArgs;
    validateSchemaValue(normalizedArgs, tool.inputSchema, argFieldPrefix);
    if (name === 'background_job') {
      const act = normalizedArgs.action;
      if ((act === 'start' || act === 'stop') && authCtx && authCtx.scopes && !scopeAllowsShell(authCtx.scopes)) {
        throw new ScopeError(
          'mcp:shell',
          `Insufficient OAuth scope for tool "background_job" action "${act}" (requires "mcp:shell", token has "${authCtx.scope || 'none'}")`
        );
      }
      if ((act === 'start' || act === 'stop') && effReadOnly) {
        if (profile.readOnlyOverride === 'force_read_only' && !isReadOnly()) {
          throw new Error(`Active profile "${profile.name}" enforces Read-Only mode (file writes and command execution are blocked)`);
        }
        throw new Error('Server is read-only (file writes and command execution are blocked)');
      }
      if (act === 'start' && effDisableShell) {
        if (profile.shellPolicy === 'disabled') {
          const execAlt = permittedProfileExecTools(profile);
          const hint = execAlt.length ? ` Use ${execAlt.join(', ')} instead.` : '';
          throw new Error(`Tool "background_job" action "start" is disabled by the active profile "${profile.name}".${hint}`);
        }
        throw new Error('Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Easy MCP dashboard.');
      }
    }
    return { tool, normalizedArgs };
  }

  async function runSingleToolCore(tool, normalizedArgs, subCtx, projectRoot, canonicalRoot) {
    const raw = await tool.run(normalizedArgs, subCtx);
    if (tool.write || tool.name === 'set_project') {
      runner.clearCommandDedupCache();
    }
    const isRich = raw && typeof raw === 'object' && typeof raw.text === 'string';
    const text = isRich ? raw.text : String(raw);
    const meta = isRich ? (raw.meta || null) : null;
    const isError = !!(isRich && raw.isError);
    const error = isError ? redactProjectRoot(raw.error || text, projectRoot, canonicalRoot) : '';
    return { text, meta, isError, error };
  }

  const deps = {
    pathGuard,
    snapshots,
    getProjectRoot,
    setProjectAsync,
    isReadOnly,
    isDisableShell,
    isSkipJail,
    isProtectSecrets,
    getDisabledTools,
    loadPresets,
    redactSecrets,
    onLog,
    onBatchProgressHook,
    onReplStateChanged,
    resolveActiveProfile,
    getEffectivePolicy,
    isToolBlockedByProfile,
    permittedProfileExecTools,
    fs: fsHelpers,
    runner,
    cliRunner,
    READ_ONLY_TOOLS,
    isToolAllowedByScope,
    requiredScopeForTool,
    formatCallSummary,
    getTools: () => TOOLS,
    validateToolInvocation,
    runSingleToolCore
  };

  TOOLS = ALL_TOOL_SPECS.map(spec => ({
    ...spec,
    run: (args, ctx) => spec.run(args, ctx, deps)
  }));

  function toolSummaryOf(t) {
    if (TOOL_SUMMARIES[t.name]) return TOOL_SUMMARIES[t.name];
    const first = String(t.description || '').split(/(?<=\.)\s+/)[0] || '';
    return first.length > 110 ? first.slice(0, 107) + '…' : first;
  }

  function toolParamsOf(t) {
    const props = t.inputSchema && t.inputSchema.properties;
    if (!props || typeof props !== 'object') return [];
    const reqSet = new Set(Array.isArray(t.inputSchema.required) ? t.inputSchema.required : []);
    return Object.entries(props).map(([name, spec]) => ({
      name,
      type: (spec && spec.type) ? String(spec.type) : 'any',
      required: reqSet.has(name),
      description: (spec && spec.description) ? String(spec.description) : ''
    }));
  }

  function hasDetachableToolsActive(profile, presetNames, disabledTools) {
    if (presetNames.length > 0) {
      const presetTool = TOOLS.find(x => x.name === 'run_preset');
      if (presetTool && !isToolBlockedByProfile(presetTool, profile) && !disabledTools.has('run_preset')) {
        return true;
      }
    }
    return TOOLS.some(x => x.profileExec && !isToolBlockedByProfile(x, profile) && !disabledTools.has(x.name));
  }

  function isToolVisibleInProfile(t, { profile, effReadOnly, effDisableShell, disabledTools, skipJail, presetNames, scopes }) {
    if (isToolBlockedByProfile(t, profile)) return false;
    if (!skipJail && t.name === 'set_project') return false;
    if (effReadOnly && (t.write || t.shell || t.preset || t.profileExec)) return false;
    if (effDisableShell && t.shell) return false;
    const hasDetachable = hasDetachableToolsActive(profile, presetNames, disabledTools);
    if (t.name === 'background_job' && (effReadOnly ? runner.jobs.size === 0 : (effDisableShell && runner.jobs.size === 0 && !hasDetachable))) return false;
    if (t.name === 'run_preset' && presetNames.length === 0) return false;
    if (disabledTools.has(t.name)) return false;
    if (scopes && !isToolAllowedByScope(t, scopes)) return false;
    return true;
  }

  function getToolVisibility(t) {
    const { profile, effReadOnly, effDisableShell } = getEffectivePolicy();
    const profileReason = isToolBlockedByProfile(t, profile);
    const profileShellBlocked = !profileReason && profile.shellPolicy === 'disabled' && !!t.shell;
    const profileReadOnlyBlocked = !profileReason && profile.readOnlyOverride === 'force_read_only' && !!(t.write || t.shell || t.preset || t.profileExec);
    const profileBlocked = !!(profileReason || profileShellBlocked || profileReadOnlyBlocked);
    const skipJail = isSkipJail();
    const presetNames = Object.keys(loadPresets());
    const disabledTools = getDisabledTools();
    const hasDetachable = hasDetachableToolsActive(profile, presetNames, disabledTools);
    const policyHidden = !profileBlocked && (
      (!skipJail && t.name === 'set_project') ||
      (effReadOnly && !!(t.write || t.shell || t.preset || t.profileExec)) ||
      (effDisableShell && !!t.shell) ||
      (t.name === 'background_job' && (effReadOnly ? runner.jobs.size === 0 : (effDisableShell && runner.jobs.size === 0 && !hasDetachable))) ||
      (t.name === 'run_preset' && presetNames.length === 0)
    );
    return {
      profileBlocked,
      profileBlockReason: profileReason || (profileShellBlocked ? 'profile_shell_disabled' : (profileReadOnlyBlocked ? 'profile_read_only' : null)),
      policyHidden,
      effReadOnly,
      effDisableShell
    };
  }

  function toolList(authCtx = null) {
    const presetNames = Object.keys(loadPresets());
    const disabledTools = getDisabledTools();
    const skipJail = isSkipJail();
    const { profile, effReadOnly, effDisableShell } = getEffectivePolicy();
    const scopes = authCtx && authCtx.scopes ? authCtx.scopes : null;
    return TOOLS.filter(t => isToolVisibleInProfile(t, {
      profile,
      effReadOnly,
      effDisableShell,
      disabledTools,
      skipJail,
      presetNames,
      scopes
    })).map(t => ({
      name: t.name,
      title: FRIENDLY_TOOL_NAMES[t.name] || t.name,
      description: t.name === 'run_preset'
        ? `${t.description} Available presets: ${presetNames.join(', ')}.`
        : t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations ? { ...t.annotations } : (
        READ_ONLY_TOOLS.has(t.name)
          ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: t.name === 'fetch_url' }
          : {
              readOnlyHint: false,
              destructiveHint: DESTRUCTIVE_TOOLS.has(t.name),
              idempotentHint: IDEMPOTENT_TOOLS.has(t.name),
              openWorldHint: false
            }
      )
    }));
  }

  async function callToolDetailed(name, toolArgs, sessionId, source, userAgent, authCtx = null, opts = {}) {
    const t0 = Date.now();
    const id = nextCallId();
    const ts = new Date().toISOString();
    let argsFull = '';
    try { argsFull = JSON.stringify(toolArgs ?? {}).slice(0, 20000); } catch { argsFull = String(toolArgs).slice(0, 20000); }
    const argsPreview = argsFull.slice(0, 400);
    const liveEntry = {
      id,
      ts,
      startedAt: t0,
      tool: String(name || '(unknown)'),
      summary: formatCallSummary(name, toolArgs, null),
      args: argsPreview,
      argsFull,
      liveLog: '',
      detachedJobId: null,
      totalSteps: null,
      liveSteps: null,
      sessionId: sessionId ? String(sessionId).slice(0, 8) : '',
      source: source || 'MCP',
      ua: String(userAgent || '').slice(0, 200)
    };
    onCallStarted(liveEntry);
    const projectRoot = getProjectRoot();
    const canonicalRoot = pathGuard.realpathOrAncestor(projectRoot);
    try {
      const { tool, normalizedArgs } = validateToolInvocation(name, toolArgs, authCtx, { argFieldPrefix: 'arguments' });
      const allowShellScope = !authCtx || !authCtx.scopes || scopeAllowsShell(authCtx.scopes);
      const MAX_LIVE_LOG_CHARS = 100000;
      const appendLiveOutput = (chunk) => {
        if (!chunk) return;
        const s = String(chunk);
        if (!s) return;
        liveEntry.liveLog += s;
        if (liveEntry.liveLog.length > MAX_LIVE_LOG_CHARS) {
          liveEntry.liveLog = liveEntry.liveLog.slice(-MAX_LIVE_LOG_CHARS);
        }
      };
      const onDetachedJob = (jobId) => {
        if (jobId) liveEntry.detachedJobId = jobId;
      };
      const onBatchProgress = (info) => {
        if (!info || typeof info !== 'object') return;
        if (info.totalSteps != null) liveEntry.totalSteps = info.totalSteps;
        if (Array.isArray(info.liveSteps)) liveEntry.liveSteps = info.liveSteps;
        if (typeof onBatchProgressHook === 'function') {
          try { onBatchProgressHook(liveEntry); } catch {}
        }
      };
      const ctx = {
        callId: id,
        sessionId: sessionId || '',
        authCtx,
        signal: opts?.signal || null,
        allowShellScope,
        appendLiveOutput,
        onDetachedJob,
        onBatchProgress,
        recordSnapshot: (entries, unavailableReason) => snapshots.recordCallSnapshot(id, name, entries, unavailableReason)
      };
      const { text, meta, isError, error } = await runSingleToolCore(tool, normalizedArgs, ctx, projectRoot, canonicalRoot);
      onCallCompleted(name, !isError, Date.now() - t0, { id, ts, args: normalizedArgs, meta, result: text, error, sessionId, source, userAgent, authKind: authCtx?.kind || '', scope: authCtx?.scope || '', clientId: authCtx?.clientId || '' });
      return { text, meta, isError, error };
    } catch (err) {
      const safeMsg = redactProjectRoot(err && err.message ? err.message : String(err), projectRoot, canonicalRoot);
      onCallCompleted(name, false, Date.now() - t0, { id, ts, args: toolArgs, error: safeMsg, sessionId, source, userAgent, authKind: authCtx?.kind || '', scope: authCtx?.scope || '', clientId: authCtx?.clientId || '' });
      if (err instanceof ScopeError) throw err;
      throw new Error(safeMsg);
    }
  }

  async function callTool(name, toolArgs, sessionId, source, userAgent, authCtx = null) {
    const res = await callToolDetailed(name, toolArgs, sessionId, source, userAgent, authCtx);
    return res.text;
  }

  const promptsResources = createPromptsAndResources({
    getProjectRoot,
    pathGuard,
    isProtectSecrets,
    isReadOnly,
    isDisableShell,
    getDisabledTools,
    loadPresets,
    resolveActiveProfile,
    getEffectivePolicy,
    permittedProfileExecTools,
    fsHelpers,
    runner,
    redactSecrets,
    getTools: () => TOOLS
  });

  return {
    TOOLS,
    jobs: runner.jobs,
    cliRunner,
    getJobLog: runner.getJobLog,
    pruneFinishedJobs: runner.pruneFinishedJobs,
    killJob: runner.killJob,
    stopAllJobs: runner.stopAllJobs,
    resetJobs: runner.resetJobs,
    clearCommandDedupCache: runner.clearCommandDedupCache,
    runPresetDirect: runner.runPresetArgv,
    buildDotnetArgv: dotnetMod.buildDotnetArgv,
    resolveDotnetTarget: (rawTarget, profile, opts) => dotnetMod.resolveDotnetTarget(pathGuard, rawTarget, profile, opts),
    buildCargoArgv: cargoMod.buildCargoArgv,
    buildNodeArgv: nodeMod.buildNodeArgv,
    buildPythonArgv: pythonMod.buildPythonArgv,
    getToolVisibility,
    getEffectivePolicy,
    toolSummaryOf,
    toolParamsOf,
    toolList,
    listPrompts: promptsResources.listPrompts,
    getPrompt: promptsResources.getPrompt,
    listResources: promptsResources.listResources,
    listResourceTemplates: promptsResources.listResourceTemplates,
    readResource: promptsResources.readResource,
    callTool,
    callToolDetailed
  };
}

module.exports = {
  MIN_DETACH_AFTER_MS,
  MAX_DETACH_AFTER_MS,
  DEFAULT_DETACH_AFTER_MS,
  clampDetachAfterMs,
  SHELL_EXEC_TOOLS,
  PROFILE_EXEC_TOOLS,
  SHELL_READ_TOOLS,
  READ_ONLY_TOOLS,
  TOOL_CATEGORIES,
  FRIENDLY_TOOL_NAMES,
  TOOL_SUMMARIES,
  countLineDiff,
  stripAnsi,
  sliceCommandOutput,
  findClosestRegion,
  validateSchemaValue,
  isToolAllowedByScope,
  requiredScopeForTool,
  findSensitiveGitPaths: gitMod.findSensitiveGitPaths,
  redactSensitiveDiffOutput: gitMod.redactSensitiveDiffOutput,
  formatCallSummary,
  createToolRegistry
};
