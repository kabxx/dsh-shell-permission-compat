import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const installDir = process.env.DSH_INSTALL_DIR;
const workspace = fileURLToPath(new URL('..', import.meta.url));
const base = ['@deepseek-ai/dsh-web-app'];
const presets = ['preset-standard', 'preset-ptc', 'preset-cordis', 'preset-minimal'];
const modes = ['read-only', 'workspace-write', 'danger-full-access'];
const shells = [
  { toolName: 'bash', command: "printf 'ok\\n'" },
  { toolName: 'pwsh', command: "Write-Output 'ok'" },
];

const withoutProvenance = (entries) => JSON.parse(JSON.stringify(entries, (key, value) =>
  key === 'baseUrl' ? undefined : value));

function createMockAgentsRegistry() {
  const map = new Map();
  return {
    add(agent) { map.set(agent.id, agent); },
    remove(agent) { map.delete(agent.id); },
    get(id) { return map.get(id); },
    list() { return [...map.values()]; },
  };
}

test('DSH loads the Host Shell compatibility plugin without overriding presets', {
  skip: !installDir && 'Set DSH_INSTALL_DIR to run against an installed DSH.',
  timeout: 15_000,
}, async (t) => {
  const { name } = JSON.parse(await readFile(join(workspace, 'package.json'), 'utf8'));
  const anchor = join(installDir, 'package.json');
  const require = createRequire(anchor);
  const fromDsh = (specifier) => import(pathToFileURL(require.resolve(specifier)).href);
  const [{ Context }, { ToolsService }, scopeMod, boot, nativeExecutor, ptcExecutor] = await Promise.all([
    fromDsh('@deepseek-ai/cordis'),
    fromDsh('@deepseek-ai/dsh-tools'),
    fromDsh('@deepseek-ai/dsh-scope'),
    fromDsh('@deepseek-ai/dsh-app-boot'),
    fromDsh('@deepseek-ai/dsh-tool-executor-native'),
    fromDsh('@deepseek-ai/dsh-tool-executor-ptc'),
  ]);
  const { createScope, bindScopeParent } = scopeMod;
  const tempRoot = await realpath(tmpdir());
  const tempPrefix = join(tempRoot, 'dsh-shell-permission-test-');
  const testDir = await mkdtemp(tempPrefix);
  const profileDir = join(testDir, 'profiles', 'test');
  const manifest = join(profileDir, 'package.json');
  const ctx = new Context();

  try {
    const linkedPackage = join(profileDir, 'node_modules', name);
    await mkdir(dirname(linkedPackage), { recursive: true });
    await symlink(workspace, linkedPackage, 'junction');

    // Synthetic peer bundle that overrides preset-standard wholesale (like compaction bundles).
    const peerBundleName = '@test/preset-override-bundle';
    const peerBundleDir = join(profileDir, 'node_modules', peerBundleName);
    await mkdir(peerBundleDir, { recursive: true });
    await writeFile(join(peerBundleDir, 'package.json'), JSON.stringify({
      name: peerBundleName,
      version: '0.1.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }));
    await writeFile(join(peerBundleDir, 'cordis.patch.yml'), [
      '- id: preset-standard',
      '  config:',
      '    id: standard',
      '    plugins:',
      '      - id: custom-compaction',
      '        name: custom-compaction',
      '',
    ].join('\n'));

    const loadProfile = async (bundles) => {
      await writeFile(manifest, JSON.stringify({ name: 'test-profile', dsh: { profile: { bundles } } }));
      const profile = boot.loadProfileDirectory('compat-test', profileDir, anchor);
      assert.deepEqual(profile.skippedBundles, []);
      return profile;
    };
    const compose = (layer) => boot.composeEntries(layer.layers.map(({ patches }) => patches));

    const before = await loadProfile(base);
    const profile = await loadProfile([...base, name]);
    const beforeEntries = compose(before);
    const entries = compose(profile);

    await t.test('inserts one Host row and leaves all built-in presets intact', () => {
      const inserted = entries.filter((entry) => entry.id === 'shell-permission-compat');
      assert.deepEqual(withoutProvenance(inserted), [{
        id: 'shell-permission-compat',
        name,
        config: {},
      }]);
      const withoutInserted = entries.filter((entry) => entry.id !== 'shell-permission-compat');
      assert.deepEqual(withoutProvenance(withoutInserted), withoutProvenance(beforeEntries));
      for (const id of presets) {
        assert.deepEqual(
          withoutProvenance(entries.find((entry) => entry.id === id)),
          withoutProvenance(beforeEntries.find((entry) => entry.id === id)),
        );
      }
    });

    await t.test('coexists with preset-overriding bundles in either load order', async () => {
      for (const order of [[...base, name, peerBundleName], [...base, peerBundleName, name]]) {
        const composed = compose(await loadProfile(order));
        const hostRow = composed.find((entry) => entry.id === 'shell-permission-compat');
        assert.equal(hostRow?.name, name);
        const standard = composed.find((entry) => entry.id === 'preset-standard');
        assert.deepEqual(standard?.config?.plugins, [{ id: 'custom-compaction', name: 'custom-compaction' }]);
      }
    });

    // Reload clean profile for runtime resolution and plugin import checks.
    const cleanProfile = await loadProfile([...base, name]);
    const resolution = await boot.createRuntimeResolution({ installAnchor: anchor, profile: cleanProfile, home: testDir });
    await ctx.plugin(boot.PluginPackages, { resolution }).await();

    const manifestUrl = pathToFileURL(manifest).href;
    assert.equal(ctx.pluginPackages.packageOf(name, manifestUrl)?.name, name);
    const bundleMeta = boot.readPluginMeta(name, manifestUrl);
    assert.equal(bundleMeta.error, undefined);
    assert.equal(bundleMeta.title.zh, 'dsh-shell-permission-compat');
    assert.equal(bundleMeta.title.en, 'dsh-shell-permission-compat');
    assert.ok(bundleMeta.description.zh.length > 0);
    assert.ok(bundleMeta.description.en.length > 0);
    assert.match(bundleMeta.icon, /^data:image\/svg\+xml;base64,/);

    const fixtureEntry = join(profileDir, 'compat-entry.mjs');
    await writeFile(fixtureEntry, `export * from ${JSON.stringify(name)};`);
    const plugin = await import(pathToFileURL(fixtureEntry));
    assert.deepEqual(plugin.inject, ['agents', 'tools', 'sandboxPolicy']);

    await ctx.plugin(ToolsService).await();
    await ctx.plugin(nativeExecutor).await();

    for (const shell of shells) {
      await t.test(`shadows native ${shell.toolName} in agent.ctx across full lifecycle`, async (t) => {
        const native = await fromDsh(`@deepseek-ai/dsh-tool-${shell.toolName}`);
        await verifyShellPipeline(t, { ctx, plugin, native, shell, cwd: profileDir, createScope, bindScopeParent });
      });
    }

    await t.test('handles ResolvedToolSet stability, subagent restrictions, preset switching, global tools, and PTC', async (t) => {
      const [nativeBash, nativePwsh] = await Promise.all([
        fromDsh('@deepseek-ai/dsh-tool-bash'),
        fromDsh('@deepseek-ai/dsh-tool-pwsh'),
      ]);
      await verifyShadowingEdgeCases(t, {
        ctx, plugin, nativeBash, nativePwsh, ptcExecutor, cwd: profileDir, createScope, bindScopeParent,
      });
    });
  } finally {
    await ctx.fiber.dispose();
    const resolved = await realpath(testDir);
    assert.equal(dirname(resolved), tempRoot);
    assert.ok(resolved.startsWith(tempPrefix));
    await rm(resolved, { recursive: true, force: true });
  }
});

async function verifyShellPipeline(t, { ctx, plugin, native, shell, cwd, createScope, bindScopeParent }) {
  const { toolName } = shell;
  const launches = [];
  const approvals = [];
  const promptSections = [];
  const agents = createMockAgentsRegistry();
  const session = { mode: 'danger-full-access' };
  const signal = new AbortController().signal;
  const command = { command: shell.command, description: 'Print a short test message' };
  let outcome = 'rejected';
  let nextId = 0;

  const stream = { readFrom: (offset) => ({ text: '', nextOffset: offset, lossy: false }) };
  const deps = ctx.plugin((services) => {
    services.provide('agents', agents);
    services.provide('systemPrompt', {
      tools() {},
      section(section) { promptSections.push(section); },
      getSectionOrder() { return 0; },
    });
    services.provide('sandboxPolicy', { resolve: ({ session: s }) => ({ mode: s?.mode ?? 'read-only' }) });
    services.provide('approval', { request: async (request) => { approvals.push(request); return outcome; } });
    services.provide('workingDirectory', { ensure: async () => cwd });
    services.provide('shellEnv', { collect: () => ({}) });
    services.provide('shell', {
      sandboxMode: 'read-only',
      resolve: (request) => ({ timeoutMs: 1_000, onExpiry: 'kill', stdoutMaxBytes: 4_096, ...request }),
      execute: async (spec) => {
        assert.equal(spec.command, command.command);
        launches.push(spec);
        return {
          result: async () => ({
            stdout: { text: 'ok\n', truncated: false },
            stderr: { text: '', truncated: false },
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: spec.timeoutMs,
            sandbox: { mode: spec.sandboxPolicy.mode, denied: false },
          }),
          done: Promise.resolve(),
          status: 'completed',
          exitCode: 0,
          observed: { stdout: stream, stderr: stream },
        };
      },
    });
  });
  await deps.await();

  // Mount native tool inside a preset scope, just like Web presets do.
  const presetKey = { preset: 'standard' };
  const presetScope = createScope(ctx, presetKey);
  const stock = presetScope.ctx.plugin(native, {});
  await stock.await();

  const agent = { id: `agent-${toolName}`, session };
  const agentScope = createScope(ctx, agent);
  agent.ctx = agentScope.ctx;
  bindScopeParent(agent, presetKey);
  agents.add(agent);

  const invoke = async (args) => {
    const id = `test-${toolName}-${++nextId}`;
    const { results } = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(args) }],
      agent,
      signal,
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].callId, id);
    return results[0].result;
  };
  const assertForeground = (result, mode, expectedCwd = cwd) => {
    assert.equal(result.isError, false, JSON.stringify(result.error));
    assert.equal(result.value.kind, 'foreground');
    assert.deepEqual(result.value.stdout, { text: 'ok\n', truncated: false });
    assert.equal(result.value.exitCode, 0);
    assert.equal(result.value.cwd, expectedCwd);
    assert.deepEqual(result.value.sandbox, { mode, denied: false });
    assert.deepEqual(result.content, [{ type: 'text', text: 'ok\n' }]);
    assert.deepEqual(result.meta, { cwd: expectedCwd });
  };

  let compat;
  try {
    const stockSchema = ctx.tools.schemas(agent)[0];
    const stockPromptCount = promptSections.length;
    assert.ok(promptSections.some(({ name }) => name === `tool:${toolName}`));

    // Baseline: native tool rejects workspace-write under danger-full-access.
    assertForeground(await invoke(command), 'danger-full-access');
    const stockDenial = await invoke({ ...command, sandbox_permissions: 'workspace-write', justification: 'Reason.' });
    assert.equal(stockDenial.isError, true);
    assert.equal(stockDenial.error.info.code, 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
    assert.match(
      stockDenial.error.message,
      /sandbox escalation to "workspace-write" is not strictly wider than this call's current "danger-full-access" mode/,
    );
    assert.equal(launches.length, 1);
    assert.deepEqual(approvals, []);

    // Enable Host plugin while the agent is ALREADY live.
    compat = ctx.plugin(plugin, {});
    await compat.await();

    assert.deepEqual(ctx.tools.definitions(agent).map((d) => d.name), [toolName]);
    assert.equal(promptSections.length, stockPromptCount);
    const stockPermissions = stockSchema.parameters.properties.sandbox_permissions;
    assert.deepEqual(ctx.tools.schemas(agent)[0], {
      ...stockSchema,
      parameters: {
        ...stockSchema.parameters,
        properties: {
          ...stockSchema.parameters.properties,
          sandbox_permissions: { ...stockPermissions, enum: [...stockPermissions.enum, 'read-only'] },
        },
      },
    });

    await t.test('foreground call returns output, exit status, working directory, and native presentation', async () => {
      const args = { ...command, sandbox_permissions: 'read-only', workdir: 'example' };
      const result = await invoke(args);
      assertForeground(result, 'danger-full-access', join(cwd, 'example'));
      const tool = ctx.tools.get(toolName, agent);
      assert.deepEqual(tool.presentCall(args), {
        card: 'terminal', title: command.command, description: command.description, cwd: 'example',
      });
      assert.deepEqual(tool.presentResult(args, result), { card: 'terminal', output: 'ok\n', exitCode: 0 });
    });

    const reasons = [{}, { justification: '' }, { justification: 'Reason.' }];
    const assertSatisfied = async (current, requested) => {
      session.mode = current;
      for (const reason of reasons) {
        const before = launches.length;
        assertForeground(await invoke({ ...command, sandbox_permissions: requested, ...reason }), current);
        assert.equal(launches.length, before + 1);
        assert.equal(launches.at(-1).sandboxPolicy.mode, current);
      }
      assert.deepEqual(approvals, []);
    };

    await t.test('same-level requests use standing permissions without approval', async () => {
      for (const mode of modes) await assertSatisfied(mode, mode);
    });

    await t.test('lower requests use standing permissions without approval', async () => {
      for (const [i, current] of modes.entries()) {
        for (const requested of modes.slice(0, i)) await assertSatisfied(current, requested);
      }
    });

    await t.test('higher requests use native approval and apply only once', async () => {
      for (const [i, current] of modes.entries()) {
        for (const requested of modes.slice(i + 1)) {
          session.mode = current;
          let priorApprovals = approvals.length;
          const priorLaunches = launches.length;

          const missingReason = await invoke({ ...command, sandbox_permissions: requested });
          assert.equal(missingReason.isError, true);
          assert.match(missingReason.error.message, /justification/);
          assert.equal(approvals.length, priorApprovals);

          const widening = { ...command, sandbox_permissions: requested, justification: 'Reason.' };
          outcome = 'rejected';
          const denial = await invoke(widening);
          assert.equal(denial.isError, true);
          assert.equal(denial.error.info.code, 'SANDBOX_ESCALATION_REJECTED');
          assert.equal(launches.length, priorLaunches);
          assert.equal(approvals.length, ++priorApprovals);
          assert.equal(approvals.at(-1).reason, `escalate sandbox to ${requested}: Reason.`);

          outcome = 'allowed-once';
          assertForeground(await invoke(widening), requested);
          assert.equal(launches.length, priorLaunches + 1);
          assert.equal(approvals.length, ++priorApprovals);

          assertForeground(await invoke(command), current);
          assert.equal(launches.length, priorLaunches + 2);
          assert.equal(approvals.length, priorApprovals);
        }
      }
    });

    await t.test('background calls follow dynamic jobs mount and unmount', async () => {
      let activeJob;
      const jobs = ctx.plugin((services) => {
        services.provide('jobs', {
          start(spec) {
            assert.equal(spec.kind, toolName);
            activeJob = spec.run();
            return 'test-job';
          },
        });
      });
      try {
        await jobs.await();
        await new Promise(setImmediate);
        const bgTool = ctx.tools.get(toolName, agent);
        assert.ok(bgTool.parameters.properties.run_in_background);
        assert.ok(bgTool.parameters.properties.sandbox_permissions.enum.includes('read-only'));
        session.mode = 'read-only';
        const result = await invoke({ ...command, sandbox_permissions: 'read-only', run_in_background: true });
        assert.equal(result.isError, false, JSON.stringify(result.error));
        assert.deepEqual(result.value, { kind: 'background', jobId: 'test-job', cwd });
        assert.deepEqual(result.content, [{ type: 'text', text: 'started background job test-job' }]);
        assert.deepEqual(await activeJob.done, { status: 'completed', detail: 'exit code: 0' });
        assert.equal(launches.at(-1).sandboxPolicy.mode, 'read-only');
      } finally {
        await jobs.dispose();
      }
      const fgTool = ctx.tools.get(toolName, agent);
      assert.equal(fgTool.parameters.properties.run_in_background, undefined);
      assert.ok(fgTool.parameters.properties.sandbox_permissions.enum.includes('read-only'));
    });

    await t.test('disposing the Host plugin restores native behavior in live agents', async () => {
      await compat.dispose();
      compat = undefined;
      session.mode = 'danger-full-access';
      assert.deepEqual(ctx.tools.schemas(agent)[0], stockSchema);
      const afterUnload = await invoke({ ...command, sandbox_permissions: 'workspace-write', justification: 'Reason.' });
      assert.equal(afterUnload.isError, true);
      assert.equal(afterUnload.error.info.code, 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
    });
  } finally {
    await compat?.dispose();
    await agentScope.dispose();
    agents.remove(agent);
    ctx.emit('agent/disposed', { agent });
    await stock.dispose();
    await presetScope.dispose();
    await deps.dispose();
  }
}

async function verifyShadowingEdgeCases(t, {
  ctx, plugin, nativeBash, nativePwsh, ptcExecutor, cwd, createScope, bindScopeParent,
}) {
  const launches = [];
  const agents = createMockAgentsRegistry();
  const signal = new AbortController().signal;
  const stream = { readFrom: (offset) => ({ text: '', nextOffset: offset, lossy: false }) };

  const deps = ctx.plugin((services) => {
    services.provide('agents', agents);
    services.provide('systemPrompt', {
      tools() {},
      section() {},
      getSectionOrder() { return 0; },
    });
    services.provide('sandboxPolicy', { resolve: ({ session }) => ({ mode: session?.mode ?? 'danger-full-access' }) });
    services.provide('approval', { request: async () => 'rejected' });
    services.provide('workingDirectory', { ensure: async () => cwd });
    services.provide('shellEnv', { collect: () => ({}) });
    services.provide('shell', {
      sandboxMode: 'read-only',
      resolve: (request) => ({ timeoutMs: 1_000, onExpiry: 'kill', stdoutMaxBytes: 4_096, ...request }),
      execute: async (spec) => {
        launches.push(spec);
        return {
          result: async () => ({
            stdout: { text: 'ok\n', truncated: false },
            stderr: { text: '', truncated: false },
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: spec.timeoutMs,
            sandbox: { mode: spec.sandboxPolicy.mode, denied: false },
          }),
          done: Promise.resolve(),
          status: 'completed',
          exitCode: 0,
          observed: { stdout: stream, stderr: stream },
        };
      },
    });
  });
  await deps.await();

  const compat = ctx.plugin(plugin, {});
  await compat.await();

  const presetBashKey = { preset: 'bash-preset' };
  const presetPwshKey = { preset: 'pwsh-preset' };
  const presetMinimalKey = { preset: 'minimal-preset' };
  const presetPtcKey = { preset: 'ptc-preset' };

  const presetBashScope = createScope(ctx, presetBashKey);
  const presetPwshScope = createScope(ctx, presetPwshKey);
  const presetMinimalScope = createScope(ctx, presetMinimalKey);
  const presetPtcScope = createScope(ctx, presetPtcKey);

  const bashFiber = presetBashScope.ctx.plugin(nativeBash, {});
  const pwshFiber = presetPwshScope.ctx.plugin(nativePwsh, {});
  await Promise.all([bashFiber.await(), pwshFiber.await()]);

  // Minimal preset has an unsandboxed bash tool without sandbox_permissions.
  presetMinimalScope.ctx.get('tools').register({
    name: 'bash',
    description: 'Persistent unsandboxed bash',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, render: () => 'ok' },
    execute: async () => ({ value: { ok: true } }),
  });

  const internalErrors = [];
  const stopErrors = ctx.logger.exporter({
    export(message) {
      if (message.type === 'error') internalErrors.push(message);
    },
  });

  try {
    await t.test('keeps ResolvedToolSet identity intact across unrelated tools/change events', async () => {
      const agent = { id: 'stable-agent', session: { mode: 'danger-full-access' } };
      const scope = createScope(ctx, agent);
      agent.ctx = scope.ctx;
      bindScopeParent(agent, presetBashKey);
      agents.add(agent);
      await ctx.serial('agent/created', { agent, source: 'startup' });

      const toolSet = await ctx.tools.resolve({ agent, signal });
      const beforeDef = ctx.tools.executable('bash', agent, toolSet);
      assert.ok(beforeDef?.parameters.properties.sandbox_permissions.enum.includes('read-only'));

      const disposeUnrelated = ctx.tools.register({
        name: 'unrelated_tool',
        description: 'Unrelated tool',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object', properties: {} }, render: () => '' },
        execute: async () => ({ value: {} }),
      });
      try {
        assert.equal(ctx.tools.executable('bash', agent, toolSet), beforeDef);
      } finally {
        disposeUnrelated();
      }
      assert.equal(ctx.tools.executable('bash', agent, toolSet), beforeDef);

      await scope.dispose();
      agents.remove(agent);
      ctx.emit('agent/disposed', { agent });
    });

    await t.test('survives real agent-loop disposal order, async disposal window, and INACTIVE_EFFECT fallback', async () => {
      const dyingAgent = { id: 'dying-agent', session: { mode: 'danger-full-access' } };
      const dyingScope = createScope(ctx, dyingAgent);
      dyingAgent.ctx = dyingScope.ctx;
      bindScopeParent(dyingAgent, presetBashKey);
      agents.add(dyingAgent);
      await ctx.serial('agent/created', { agent: dyingAgent, source: 'startup' });
      assert.ok(ctx.tools.get('bash', dyingAgent).parameters.properties.sandbox_permissions.enum.includes('read-only'));

      // Real dsh-agent-loop disposes scope BEFORE removing the agent from ctx.agents or emitting agent/disposed.
      await dyingScope.dispose();
      assert.deepEqual(internalErrors, []);

      // Unrelated tools/change during the async window between scope.dispose() and detachAgent().
      const disposeDummy = ctx.tools.register({
        name: 'window_dummy_tool',
        description: 'Dummy tool during disposal window',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object', properties: {} }, render: () => '' },
        execute: async () => ({ value: {} }),
      });
      disposeDummy();

      // Concurrent new agent created during the same disposal window must initialize cleanly.
      const concurrentAgent = { id: 'concurrent-agent', session: { mode: 'danger-full-access' } };
      const concurrentScope = createScope(ctx, concurrentAgent);
      concurrentAgent.ctx = concurrentScope.ctx;
      bindScopeParent(concurrentAgent, presetBashKey);
      agents.add(concurrentAgent);
      await ctx.serial('agent/created', { agent: concurrentAgent, source: 'startup' });

      assert.ok(ctx.tools.get('bash', concurrentAgent).parameters.properties.sandbox_permissions.enum.includes('read-only'));
      const { results } = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: 'concurrent-1',
          name: 'bash',
          arguments: JSON.stringify({ command: "printf 'ok\\n'", description: 'Concurrent test', sandbox_permissions: 'workspace-write' }),
        }],
        agent: concurrentAgent,
        signal,
      });
      assert.equal(results[0].result.isError, false, JSON.stringify(results[0].result.error));
      assert.equal(results[0].result.value.stdout.text, 'ok\n');

      // Finish dyingAgent removal after the async window.
      agents.remove(dyingAgent);
      ctx.emit('agent/disposed', { agent: dyingAgent });

      // Per-agent INACTIVE_EFFECT catch: a racy agent must not abort syncing sibling agents.
      let racyRegisterAttempts = 0;
      const racyAgent = { id: 'racy-agent', session: { mode: 'danger-full-access' } };
      const racyScope = createScope(ctx, racyAgent);
      const racyBaseCtx = racyScope.ctx;
      racyAgent.ctx = new Proxy(racyBaseCtx, {
        get(target, prop) {
          if (prop === 'get') {
            return (key) => (key === 'tools'
              ? {
                register() {
                  racyRegisterAttempts += 1;
                  throw Object.assign(new Error('cannot create effect on inactive context'), { code: 'INACTIVE_EFFECT' });
                },
              }
              : target.get(key));
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      bindScopeParent(racyAgent, presetBashKey);

      const siblingAgent = { id: 'sibling-agent', session: { mode: 'danger-full-access' } };
      const siblingScope = createScope(ctx, siblingAgent);
      siblingAgent.ctx = siblingScope.ctx;
      bindScopeParent(siblingAgent, presetBashKey);

      agents.add(racyAgent);
      agents.add(siblingAgent);
      const triggerSync = ctx.tools.register({
        name: 'trigger_sync_tool',
        description: 'Triggers syncAll across racy and healthy agents',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object', properties: {} }, render: () => '' },
        execute: async () => ({ value: {} }),
      });
      triggerSync();

      assert.ok(racyRegisterAttempts > 0);
      assert.ok(ctx.tools.get('bash', siblingAgent).parameters.properties.sandbox_permissions.enum.includes('read-only'));

      await racyScope.dispose();
      agents.remove(racyAgent);
      ctx.emit('agent/disposed', { agent: racyAgent });

      await siblingScope.dispose();
      agents.remove(siblingAgent);
      ctx.emit('agent/disposed', { agent: siblingAgent });

      await concurrentScope.dispose();
      agents.remove(concurrentAgent);
      ctx.emit('agent/disposed', { agent: concurrentAgent });
    });

    await t.test('does not expose bash to a subagent whose toolFilter denies it', async () => {
      const child = { id: 'restricted-child', session: { mode: 'danger-full-access' } };
      const scope = createScope(ctx, child);
      child.ctx = scope.ctx;
      bindScopeParent(child, presetBashKey);
      child.ctx.get('tools').restrict({ deny: ['bash'] });
      agents.add(child);
      await ctx.serial('agent/created', { agent: child, source: 'startup' });

      assert.equal(ctx.tools.get('bash', child), undefined);
      assert.deepEqual(ctx.tools.definitions(child).map((d) => d.name), []);

      await scope.dispose();
      agents.remove(child);
      ctx.emit('agent/disposed', { agent: child });
    });

    await t.test('tracks blank-session preset switching across bash, pwsh, minimal, and back', async () => {
      const agent = { id: 'switch-agent', session: { mode: 'danger-full-access' } };
      const scope = createScope(ctx, agent);
      agent.ctx = scope.ctx;
      const binding = bindScopeParent(agent, presetBashKey);
      agents.add(agent);
      await ctx.serial('agent/created', { agent, source: 'startup' });

      assert.ok(ctx.tools.get('bash', agent).parameters.properties.sandbox_permissions.enum.includes('read-only'));
      assert.equal(ctx.tools.get('pwsh', agent), undefined);

      binding.rebind(presetPwshKey);
      ctx.emit('tools/change');
      ctx.emit('agent-preset/selected', agent.id, 'pwsh-preset');
      assert.equal(ctx.tools.get('bash', agent), undefined);
      assert.ok(ctx.tools.get('pwsh', agent).parameters.properties.sandbox_permissions.enum.includes('read-only'));

      binding.rebind(presetMinimalKey);
      ctx.emit('tools/change');
      ctx.emit('agent-preset/selected', agent.id, 'minimal-preset');
      assert.equal(ctx.tools.get('pwsh', agent), undefined);
      const minimalBash = ctx.tools.get('bash', agent);
      assert.equal(minimalBash.description, 'Persistent unsandboxed bash');
      assert.equal(minimalBash.parameters.properties.sandbox_permissions, undefined);

      binding.rebind(presetBashKey);
      ctx.emit('tools/change');
      ctx.emit('agent-preset/selected', agent.id, 'bash-preset');
      assert.ok(ctx.tools.get('bash', agent).parameters.properties.sandbox_permissions.enum.includes('read-only'));

      await scope.dispose();
      agents.remove(agent);
      ctx.emit('agent/disposed', { agent });
    });

    await t.test('skips agent-local custom bash registrations without throwing', async () => {
      const agent = { id: 'custom-bash-agent', session: { mode: 'danger-full-access' } };
      const scope = createScope(ctx, agent);
      agent.ctx = scope.ctx;
      bindScopeParent(agent, presetBashKey);
      const customBash = {
        name: 'bash',
        description: 'Custom per-agent bash',
        parameters: {
          type: 'object',
          properties: { sandbox_permissions: { enum: ['workspace-write'] } },
        },
        output: { schema: { type: 'object', properties: {} }, render: () => '' },
        execute: async () => ({ value: {} }),
      };
      agent.ctx.get('tools').register(customBash);
      agents.add(agent);
      await ctx.serial('agent/created', { agent, source: 'startup' });

      assert.equal(ctx.tools.get('bash', agent), customBash);

      await scope.dispose();
      agents.remove(agent);
      ctx.emit('agent/disposed', { agent });
    });

    await t.test('works in preset-free global tool deployments', async () => {
      const globalBash = ctx.plugin(nativeBash, {});
      await globalBash.await();
      const agent = { id: 'global-agent', session: { mode: 'danger-full-access' } };
      const scope = createScope(ctx, agent);
      agent.ctx = scope.ctx;
      agents.add(agent);
      await ctx.serial('agent/created', { agent, source: 'startup' });

      try {
        assert.ok(ctx.tools.get('bash', agent).parameters.properties.sandbox_permissions.enum.includes('read-only'));
        const { results } = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: 'global-1',
            name: 'bash',
            arguments: JSON.stringify({ command: "printf 'ok\\n'", description: 'Global test', sandbox_permissions: 'workspace-write' }),
          }],
          agent,
          signal,
        });
        assert.equal(results[0].result.isError, false, JSON.stringify(results[0].result.error));
        assert.equal(results[0].result.value.stdout.text, 'ok\n');
      } finally {
        await scope.dispose();
        agents.remove(agent);
        ctx.emit('agent/disposed', { agent });
        await globalBash.dispose();
      }
    });

    await t.test('integrates with PTC preset SDK and nested tools.bash calls', async () => {
      const ptcBash = presetPtcScope.ctx.plugin(nativeBash, {});
      const ptcRuntimeDep = presetPtcScope.ctx.plugin((services) => {
        services.provide('ptcRuntime', {
          language: 'typescript',
          retainsState: false,
          release() {},
          resolve: (request) => ({ timeoutMs: 60_000, ...request }),
          async run(spec) {
            const bashBinding = spec.bindings[0].functions.bash;
            const out = await bashBinding({
              command: "printf 'ok\\n'",
              description: 'PTC nested call',
              sandbox_permissions: 'workspace-write',
            });
            return { logs: [out.stdout.text], value: out };
          },
        });
      });
      const ptcExecFiber = presetPtcScope.ctx.plugin(ptcExecutor, {});
      await Promise.all([ptcBash.await(), ptcRuntimeDep.await(), ptcExecFiber.await()]);

      const agent = { id: 'ptc-agent', session: { mode: 'danger-full-access', append() {} } };
      const scope = createScope(ctx, agent);
      agent.ctx = scope.ctx;
      bindScopeParent(agent, presetPtcKey);
      agents.add(agent);
      await ctx.serial('agent/created', { agent, source: 'startup' });

      try {
        const ptcBashSchema = ctx.tools.schemas(agent).find((s) => s.name === 'bash');
        assert.ok(ptcBashSchema.parameters.properties.sandbox_permissions.enum.includes('read-only'));
        const { results } = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: 'ptc-1',
            name: 'run_code',
            arguments: JSON.stringify({ description: 'Run nested bash in PTC', code: 'await tools.bash(...)' }),
          }],
          agent,
          signal,
        });
        assert.equal(results[0].result.isError, false, JSON.stringify(results[0].result.error));
        assert.deepEqual(results[0].result.value.logs, ['ok\n']);
        assert.equal(results[0].result.value.result.stdout.text, 'ok\n');
      } finally {
        await scope.dispose();
        agents.remove(agent);
        ctx.emit('agent/disposed', { agent });
        await ptcExecFiber.dispose();
        await ptcRuntimeDep.dispose();
        await ptcBash.dispose();
      }
    });

    assert.deepEqual(internalErrors, []);
  } finally {
    stopErrors();
    await compat.dispose();
    await bashFiber.dispose();
    await pwshFiber.dispose();
    await presetBashScope.dispose();
    await presetPwshScope.dispose();
    await presetMinimalScope.dispose();
    await presetPtcScope.dispose();
    await deps.dispose();
  }
}
