import z from '@deepseek-ai/schemastery';
import { bindScopeParent, scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope';
import { hasSandboxPermissionsEnum, withPermissionCompatibility } from './permission.js';
import { installPtcCompatibility } from './ptc.js';

export const SHELL_TOOL_NAMES = ['bash', 'pwsh'];
export const FILE_TOOL_NAMES = ['write', 'edit', 'apply_patch'];
const TOOL_NAMES = [...SHELL_TOOL_NAMES, ...FILE_TOOL_NAMES];
export const inject = ['agents', 'tools', 'sandboxPolicy'];
export const Config = z.object({});

const MAX_SYNC_PASSES = 8;
// Cordis FiberState is a TypeScript const enum not exported at runtime (DISPOSED = 4, UNLOADING = 5).
const FIBER_STATE_DISPOSED = 4;
const FIBER_STATE_UNLOADING = 5;

function isAgentCtxActive(agentCtx) {
  const fiber = agentCtx?.fiber;
  if (!fiber) return true;
  return fiber.uid !== null && fiber.state !== FIBER_STATE_UNLOADING && fiber.state !== FIBER_STATE_DISPOSED;
}

export async function apply(ctx) {
  const tracked = new Map();
  let syncing = false;
  let dirty = false;
  let disposed = false;

  function releaseAgent(agent) {
    const entry = tracked.get(agent);
    if (!entry) return;
    tracked.delete(agent);
    for (const shadow of entry.shadows.values()) shadow.dispose();
    entry.shadows.clear();
    entry.untrack();
  }

  function ensureAgent(agent, agentCtx) {
    let entry = tracked.get(agent);
    if (entry) return entry;
    entry = { shadows: new Map(), untrack: () => {} };
    tracked.set(agent, entry);
    entry.untrack = agentCtx.effect(() => () => {
      if (tracked.get(agent) === entry) {
        tracked.delete(agent);
        entry.shadows.clear();
      }
    }, 'shell-permission-compat.agent');
    return entry;
  }

  function syncAgent(agent) {
    if (disposed) return;
    const agentCtx = agent?.ctx;
    const agentScope = agentCtx ? scopeOf(agentCtx) : undefined;
    const agentTools = agentCtx?.get?.('tools') ?? agentCtx?.tools;
    if (!agentScope || !agentTools || !isAgentCtxActive(agentCtx)) {
      releaseAgent(agent);
      return;
    }

    const parentScope = scopeParentOf(agentScope);
    let entry = tracked.get(agent);

    try {
      // A temporary descendant view asks whether restrictions on the Agent scope admit the inherited
      // registration. Agent-local copies are exempt from their own scope's restrictions, so checking only
      // agentScope would miss a restriction added after this wrapper was registered.
      const restrictionProbe = {};
      bindScopeParent(restrictionProbe, agentScope);

      for (const toolName of TOOL_NAMES) {
        const existing = entry?.shadows.get(toolName);
        const parentDef = ctx.tools.get(toolName, parentScope);
        // `when` lives in registration options, not on ToolDefinition. `executable()` without a step's
        // ResolvedToolSet returns undefined for conditional registrations; leave those definitions native.
        const parentExecutable = parentDef === undefined
          ? undefined
          : ctx.tools.executable(toolName, parentScope);
        const permittedByAgentRestrictions = ctx.tools.get(toolName, restrictionProbe) !== undefined;
        const eligible = parentDef !== undefined
          && parentExecutable === parentDef
          && permittedByAgentRestrictions;

        // Keep the same ToolRegistration while the inherited definition and scope policy are unchanged
        // so active steps' ResolvedToolSet identity checks remain valid. A later restriction removes the
        // local shadow synchronously on `tools/change`; removing that restriction reinstalls it.
        if (existing && (existing.source !== parentDef || !eligible)) {
          entry.shadows.delete(toolName);
          existing.dispose();
        } else if (existing) {
          continue;
        }

        if (!eligible || !hasSandboxPermissionsEnum(parentDef)) continue;
        // Only shadow when the agent actually inherits parentDef (skip restricted tools
        // and tools already registered directly on agent.ctx by another plugin).
        if (ctx.tools.get(toolName, agentScope) !== parentDef) continue;

        const wrapped = withPermissionCompatibility(parentDef, ctx.sandboxPolicy);
        if (wrapped === parentDef) continue;

        entry = ensureAgent(agent, agentCtx);
        const dispose = agentTools.register(wrapped);
        entry.shadows.set(toolName, { source: parentDef, dispose });
      }
    } catch (error) {
      if (error?.code === 'INACTIVE_EFFECT') {
        releaseAgent(agent);
        return;
      }
      throw error;
    }

    if (entry && entry.shadows.size === 0) {
      releaseAgent(agent);
    }
  }

  function syncAll() {
    const candidates = new Set([...ctx.agents.list(), ...tracked.keys()]);
    for (const agent of candidates) syncAgent(agent);
  }

  function runSync(fn) {
    if (disposed) return;
    if (syncing) {
      dirty = true;
      return;
    }
    syncing = true;
    try {
      fn();
      for (let pass = 0; dirty && !disposed && pass < MAX_SYNC_PASSES; pass += 1) {
        dirty = false;
        syncAll();
      }
    } finally {
      dirty = false;
      syncing = false;
    }
  }

  ctx.effect(() => () => {
    disposed = true;
    for (const agent of [...tracked.keys()]) releaseAgent(agent);
  }, 'shell-permission-compat');

  ctx.on('agent/created', ({ agent }) => {
    runSync(() => syncAgent(agent));
  });

  ctx.on('agent/disposed', ({ agent }) => {
    runSync(() => releaseAgent(agent));
  });

  ctx.on('agent-preset/selected', (sessionId) => {
    const agent = ctx.agents.get(sessionId);
    if (agent) runSync(() => syncAgent(agent));
  });

  ctx.on('tools/change', () => {
    runSync(syncAll);
  });

  runSync(syncAll);
  await installPtcCompatibility(ctx);
}
