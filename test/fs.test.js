import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const installDir = process.env.DSH_INSTALL_DIR;
const workspace = fileURLToPath(new URL('..', import.meta.url));
const modes = ['read-only', 'workspace-write', 'danger-full-access'];
const mutationTools = ['write', 'edit', 'apply_patch'];

function createAgentsRegistry() {
  const agents = new Map();
  return {
    add(agent) { agents.set(agent.id, agent); },
    remove(agent) { agents.delete(agent.id); },
    get(id) { return agents.get(id); },
    list() { return [...agents.values()]; },
  };
}

function resultErrorCode(result) {
  return result?.error?.info?.code ?? result?.error?.code;
}

function resultErrorMessage(result) {
  return result?.error?.message ?? result?.error?.info?.message ?? String(result?.error);
}

function mutationArgs(toolName, requested, justification) {
  const controls = { sandbox_permissions: requested };
  if (justification !== undefined) controls.justification = justification;
  if (toolName === 'write') return { file_path: 'subject.txt', content: 'new', ...controls };
  if (toolName === 'edit') {
    return { file_path: 'subject.txt', old_string: 'old', new_string: 'new', ...controls };
  }
  return {
    input: [
      '*** Begin Patch',
      '*** Update File: subject.txt',
      '@@',
      '-old',
      '+new',
      '*** End Patch',
      '',
    ].join('\n'),
    ...controls,
  };
}

async function resetSubject(subject) {
  await writeFile(subject, 'old', 'utf8');
}

async function invoke(ctx, agent, toolName, args, signal) {
  const id = `fs-${toolName}-${Math.random().toString(36).slice(2)}`;
  const { results } = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(args) }],
    agent,
    signal,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].callId, id);
  return results[0].result;
}

function assertSuccessfulMutation(result) {
  assert.equal(result.isError, false, JSON.stringify(result.error));
  assert.equal(typeof result.value, 'object');
}

function assertDeniedMutation(result) {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(resultErrorCode(result), 'FS_SANDBOX_DENIED');
}

function expectedContent(toolName) {
  return toolName === 'apply_patch' ? 'new\n' : 'new';
}

function assertCompatibleSchema(nativeDefinition, wrappedDefinition) {
  assert.equal(wrappedDefinition.name, nativeDefinition.name);
  assert.equal(wrappedDefinition.description, nativeDefinition.description);
  assert.equal(wrappedDefinition.output, nativeDefinition.output);
  assert.deepEqual(Object.keys(wrappedDefinition).sort(), Object.keys(nativeDefinition).sort());
  const nativePermissions = nativeDefinition.parameters.properties.sandbox_permissions;
  assert.deepEqual(wrappedDefinition.parameters, {
    ...nativeDefinition.parameters,
    properties: {
      ...nativeDefinition.parameters.properties,
      sandbox_permissions: {
        ...nativePermissions,
        enum: [...nativePermissions.enum, 'read-only'],
      },
    },
  });
}

test('unifies permission compatibility for native write, edit, and apply_patch tools', {
  skip: !installDir && 'Set DSH_INSTALL_DIR to run against an installed DSH.',
  timeout: 45_000,
}, async () => {
  const packageManifest = JSON.parse(await readFile(join(workspace, 'package.json'), 'utf8'));
  const packageName = packageManifest.name;
  const anchor = join(installDir, 'package.json');
  const require = createRequire(anchor);
  const fromDsh = (specifier) => import(pathToFileURL(require.resolve(specifier)).href);
  const [cordis, toolsModule, scopeModule, boot, nativeExecutor, fsTools, fsSandbox] = await Promise.all([
    fromDsh('@deepseek-ai/cordis'),
    fromDsh('@deepseek-ai/dsh-tools'),
    fromDsh('@deepseek-ai/dsh-scope'),
    fromDsh('@deepseek-ai/dsh-app-boot'),
    fromDsh('@deepseek-ai/dsh-tool-executor-native'),
    fromDsh('@deepseek-ai/dsh-tool-fs'),
    fromDsh('@deepseek-ai/dsh-fs-sandbox'),
  ]);
  const { Context } = cordis;
  const { ToolsService } = toolsModule;
  const { createScope } = scopeModule;
  const tempRoot = await realpath(tmpdir());
  const tempPrefix = join(tempRoot, 'dsh-fs-permission-test-');
  const testDir = await mkdtemp(tempPrefix);
  const profileDir = join(testDir, 'profiles', 'test');
  const manifest = join(profileDir, 'package.json');
  const subject = join(testDir, 'subject.txt');
  const ctx = new Context();
  const agents = createAgentsRegistry();
  const approvals = [];
  let approvalOutcome = 'rejected';
  const signal = new AbortController().signal;
  let compat;
  let agent;
  let agentScope;
  let fsFiber;
  let toolsFiber;
  let toolsServiceFiber;
  let nativeFiber;
  let servicesFiber;
  let loggerStop;
  const loggerErrors = [];
  const nativeDefinitions = new Map();

  try {
    await mkdir(dirname(manifest), { recursive: true });
    const linkedPackage = join(profileDir, 'node_modules', packageName);
    await mkdir(dirname(linkedPackage), { recursive: true });
    await symlink(workspace, linkedPackage, 'junction');
    await writeFile(manifest, JSON.stringify({
      name: 'fs-compat-test-profile',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-web-app', packageName] } },
    }));
    const profile = boot.loadProfileDirectory('fs-compat-test', profileDir, anchor);
    assert.deepEqual(profile.skippedBundles, []);
    const resolution = await boot.createRuntimeResolution({ installAnchor: anchor, profile, home: testDir });
    await ctx.plugin(boot.PluginPackages, { resolution }).await();
    const fixtureEntry = join(profileDir, 'compat-entry.mjs');
    await writeFile(fixtureEntry, `export * from ${JSON.stringify(packageName)};`);
    const plugin = await import(pathToFileURL(fixtureEntry));

    servicesFiber = ctx.plugin((services) => {
      services.provide('agents', agents);
      services.provide('systemPrompt', {
        tools() {},
        section() {},
        getSectionOrder() { return 0; },
      });
      services.provide('sandboxPolicy', {
        defaultMode: 'danger-full-access',
        resolve({ session } = {}) {
          return {
            mode: session?.mode ?? 'danger-full-access',
            workspaceRoot: testDir,
          };
        },
      });
      services.provide('workingDirectory', { ensure: async () => testDir });
      services.provide('approval', {
        async request(request) {
          approvals.push(request);
          return approvalOutcome;
        },
      });
    });
    await servicesFiber.await();
    loggerStop = ctx.logger.exporter({
      export(message) {
        if (message.type === 'error') loggerErrors.push(message);
      },
    });
    toolsServiceFiber = ctx.plugin(ToolsService);
    await toolsServiceFiber.await();
    nativeFiber = ctx.plugin(nativeExecutor, {});
    await nativeFiber.await();
    fsFiber = ctx.plugin(fsSandbox.default, { cwd: testDir });
    await fsFiber.await();
    toolsFiber = ctx.plugin(fsTools, { read: false, readImage: false, write: true, edit: true, applyPatch: false });
    await toolsFiber.await();

    agent = { id: 'fs-agent', session: { id: 'fs-session', mode: 'danger-full-access' } };
    agentScope = createScope(ctx, agent);
    agent.ctx = agentScope.ctx;
    agents.add(agent);
    await ctx.serial('agent/created', { agent, source: 'test' });

    assert.equal(ctx.tools.get('apply_patch', agent), undefined);
    for (const toolName of ['write', 'edit']) {
      const nativeDefinition = ctx.tools.get(toolName, agent);
      assert.ok(nativeDefinition, `${toolName} must be present before compatibility is enabled`);
      nativeDefinitions.set(toolName, nativeDefinition);
      assert.deepEqual(nativeDefinition.parameters.properties.sandbox_permissions.enum, ['workspace-write', 'danger-full-access']);
      await resetSubject(subject);
      const baseline = await invoke(ctx, agent, toolName, mutationArgs(toolName, 'workspace-write', 'Need this write.'), signal);
      assert.equal(baseline.isError, true, `${toolName} baseline should reject narrower request`);
      assert.equal(resultErrorCode(baseline), 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
      assert.match(resultErrorMessage(baseline), /sandbox escalation to "workspace-write" is not strictly wider than this call's current "danger-full-access" mode/);
      assert.deepEqual(await readFile(subject, 'utf8'), 'old');
    }

    compat = ctx.plugin(plugin, {});
    await compat.await();
    for (const toolName of ['write', 'edit']) {
      const definition = ctx.tools.get(toolName, agent);
      assert.ok(definition, `${toolName} must remain visible after compatibility is enabled`);
      assertCompatibleSchema(nativeDefinitions.get(toolName), definition);
      assert.deepEqual(definition.parameters.properties.sandbox_permissions.enum, ['workspace-write', 'danger-full-access', 'read-only']);
    }
    assert.equal(ctx.tools.get('apply_patch', agent), undefined);

    await compat.dispose();
    compat = undefined;
    await toolsFiber.dispose();
    toolsFiber = ctx.plugin(fsTools, { read: false, readImage: false, write: true, edit: true, applyPatch: true });
    await toolsFiber.await();

    for (const toolName of mutationTools) {
      const nativeDefinition = ctx.tools.get(toolName, agent);
      assert.ok(nativeDefinition, `${toolName} must be present after apply_patch is enabled`);
      nativeDefinitions.set(toolName, nativeDefinition);
      assert.deepEqual(nativeDefinition.parameters.properties.sandbox_permissions.enum, ['workspace-write', 'danger-full-access']);
      await resetSubject(subject);
      const baseline = await invoke(ctx, agent, toolName, mutationArgs(toolName, 'workspace-write', 'Need this write.'), signal);
      assert.equal(baseline.isError, true, `${toolName} baseline should reject narrower request`);
      assert.equal(resultErrorCode(baseline), 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
      assert.match(resultErrorMessage(baseline), /sandbox escalation to "workspace-write" is not strictly wider than this call's current "danger-full-access" mode/);
      assert.deepEqual(await readFile(subject, 'utf8'), 'old');
    }

    compat = ctx.plugin(plugin, {});
    await compat.await();
    for (const toolName of mutationTools) {
      const definition = ctx.tools.get(toolName, agent);
      assert.ok(definition, `${toolName} must remain visible after compatibility is enabled`);
      assertCompatibleSchema(nativeDefinitions.get(toolName), definition);
      assert.deepEqual(definition.parameters.properties.sandbox_permissions.enum, ['workspace-write', 'danger-full-access', 'read-only']);
    }

    for (const [currentIndex, current] of modes.entries()) {
      agent.session.mode = current;
      for (const toolName of mutationTools) {
        for (const [requestedIndex, requested] of modes.entries()) {
          if (requestedIndex > currentIndex) continue;
          for (const justification of [undefined, '', 'Need this exact operation.']) {
            await resetSubject(subject);
            const result = await invoke(ctx, agent, toolName, mutationArgs(toolName, requested, justification), signal);
            if (current === 'read-only') {
              assertDeniedMutation(result);
              assert.deepEqual(await readFile(subject, 'utf8'), 'old');
            } else {
              assertSuccessfulMutation(result);
              assert.deepEqual(await readFile(subject, 'utf8'), expectedContent(toolName));
            }
          }
        }
      }
    }
    assert.deepEqual(approvals, []);

    for (const [currentIndex, current] of modes.entries()) {
      agent.session.mode = current;
      for (const [requestedIndex, requested] of modes.entries()) {
        if (requestedIndex <= currentIndex) continue;
        for (const toolName of mutationTools) {
          await resetSubject(subject);
          const beforeApprovals = approvals.length;
          const missingReason = await invoke(ctx, agent, toolName, mutationArgs(toolName, requested), signal);
          assert.equal(missingReason.isError, true);
          assert.match(resultErrorMessage(missingReason), /justification/);
          assert.equal(approvals.length, beforeApprovals);
          assert.deepEqual(await readFile(subject, 'utf8'), 'old');

          const widening = mutationArgs(toolName, requested, 'Need wider access for this operation.');
          approvalOutcome = 'rejected';
          const rejected = await invoke(ctx, agent, toolName, widening, signal);
          assert.equal(rejected.isError, true);
          assert.equal(resultErrorCode(rejected), 'SANDBOX_ESCALATION_REJECTED');
          assert.equal(approvals.length, beforeApprovals + 1);
          assert.deepEqual(await readFile(subject, 'utf8'), 'old');

          await resetSubject(subject);
          approvalOutcome = 'allowed-once';
          const allowed = await invoke(ctx, agent, toolName, widening, signal);
          assertSuccessfulMutation(allowed);
          assert.deepEqual(await readFile(subject, 'utf8'), expectedContent(toolName));
          assert.equal(approvals.length, beforeApprovals + 2);
          assert.equal(approvals.at(-1).reason, `escalate sandbox to ${requested}: Need wider access for this operation.`);

          await resetSubject(subject);
          const afterGrant = await invoke(ctx, agent, toolName, mutationArgs(toolName, undefined), signal);
          if (current === 'read-only') {
            assertDeniedMutation(afterGrant);
            assert.deepEqual(await readFile(subject, 'utf8'), 'old');
          } else {
            assertSuccessfulMutation(afterGrant);
            assert.deepEqual(await readFile(subject, 'utf8'), expectedContent(toolName));
          }
          assert.equal(approvals.length, beforeApprovals + 2);

          await resetSubject(subject);
          approvalOutcome = 'rejected';
          const repeated = await invoke(ctx, agent, toolName, widening, signal);
          assert.equal(repeated.isError, true);
          assert.equal(resultErrorCode(repeated), 'SANDBOX_ESCALATION_REJECTED');
          assert.equal(approvals.length, beforeApprovals + 3);
          assert.deepEqual(await readFile(subject, 'utf8'), 'old');
        }
      }
    }

    for (const toolName of mutationTools) {
      await resetSubject(subject);
      const invalid = await invoke(ctx, agent, toolName, mutationArgs(toolName, 'unknown', 'Invalid mode.'), signal);
      assert.equal(invalid.isError, true);
      assert.deepEqual(await readFile(subject, 'utf8'), 'old');
      const malformed = await invoke(ctx, agent, toolName, {
        ...mutationArgs(toolName, 'workspace-write', 'Invalid mode.'), justification: false,
      }, signal);
      assert.equal(malformed.isError, true);
      assert.deepEqual(await readFile(subject, 'utf8'), 'old');
    }

    const deniedChild = { id: 'fs-restricted-child', session: { id: 'child-session', mode: 'danger-full-access' } };
    const deniedScope = createScope(ctx, deniedChild);
    deniedChild.ctx = deniedScope.ctx;
    deniedChild.ctx.get('tools').restrict({ deny: mutationTools });
    agents.add(deniedChild);
    await ctx.serial('agent/created', { agent: deniedChild, source: 'test' });
    for (const toolName of mutationTools) assert.equal(ctx.tools.get(toolName, deniedChild), undefined);
    await deniedScope.dispose();
    agents.remove(deniedChild);
    await ctx.emit('agent/disposed', { agent: deniedChild });

    await compat.dispose();
    compat = undefined;
    agent.session.mode = 'danger-full-access';
    for (const toolName of mutationTools) {
      await resetSubject(subject);
      const afterUnload = await invoke(ctx, agent, toolName, mutationArgs(toolName, 'workspace-write', 'Native validation.'), signal);
      assert.equal(afterUnload.isError, true);
      assert.equal(resultErrorCode(afterUnload), 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
      assert.deepEqual(await readFile(subject, 'utf8'), 'old');
    }
    assert.deepEqual(loggerErrors, []);
  } finally {
    loggerStop?.();
    await compat?.dispose();
    if (agentScope) {
      await agentScope.dispose();
      if (agent) {
        agents.remove(agent);
        await ctx.emit('agent/disposed', { agent });
      }
    }
    await toolsFiber?.dispose();
    await fsFiber?.dispose();
    await nativeFiber?.dispose();
    await servicesFiber?.dispose();
    await ctx.fiber.dispose();
    const resolved = await realpath(testDir);
    assert.equal(dirname(resolved), tempRoot);
    assert.ok(resolved.startsWith(tempPrefix));
    await rm(resolved, { recursive: true, force: true });
  }
});
