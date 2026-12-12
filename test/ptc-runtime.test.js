import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const installDir = process.env.DSH_INSTALL_DIR;
const packageDir = fileURLToPath(new URL('..', import.meta.url));
const modes = ['read-only', 'workspace-write', 'danger-full-access'];

function createSession(id, cwd) {
  return {
    id,
    header: { cwd },
    events: [],
    append(type, data) { this.events.push({ type, data }); },
  };
}

function approvalEvents(session) {
  return session.events.filter((event) => event.type === 'approval/asked' || event.type === 'approval/decided');
}

function errorCode(result) {
  return result.error?.info?.code;
}

function assertSuccess(result) {
  assert.equal(result.isError, false, JSON.stringify(result.error));
  return result.value;
}

test('native run_code preserves Node execution, confinement, and native approval', {
  skip: !installDir && 'Set DSH_INSTALL_DIR to run against an installed DSH.',
  timeout: 60_000,
}, async (t) => {
  const anchor = join(installDir, 'package.json');
  const require = createRequire(anchor);
  const fromDsh = (name) => import(pathToFileURL(require.resolve(name)).href);
  const [cordis, boot, scopes, prompt, tools, subprocess, sandbox, policy, files, approval, runtime, ptc, fsTools] = await Promise.all([
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-app-boot',
    '@deepseek-ai/dsh-scope',
    '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-subprocess-local',
    '@deepseek-ai/dsh-sandbox-local',
    '@deepseek-ai/dsh-sandbox-policy',
    '@deepseek-ai/dsh-fs-sandbox',
    '@deepseek-ai/dsh-user-approval',
    '@deepseek-ai/dsh-ptc-runtime-node',
    '@deepseek-ai/dsh-tool-executor-ptc',
    '@deepseek-ai/dsh-tool-fs',
  ].map(fromDsh));
  const { name } = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
  const tempRoot = await realpath(tmpdir());
  const prefix = join(tempRoot, 'dsh-real-ptc-permission-');
  const temporary = await mkdtemp(prefix);
  const profileDir = join(temporary, 'profiles', 'test');
  const cwd = join(temporary, 'workspace');
  const ctx = new cordis.Context();
  const agents = new Map();
  const ownedAgents = [];
  const errors = [];
  const notices = [];
  const stopLogs = ctx.logger.exporter({
    export(message) { if (message.type === 'error') errors.push(message); },
  });
  let compat;
  let runtimeFiber;
  let executor;
  let nextId = 0;
  const nativeMethod = ptc.PtcExecutor.prototype.requirePtcTransport;

  try {
    await mkdir(cwd, { recursive: true });
    const link = join(profileDir, 'node_modules', name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(packageDir, link, 'junction');
    const manifest = join(profileDir, 'package.json');
    await writeFile(manifest, JSON.stringify({
      name: 'real-ptc-permission-profile',
      dsh: { profile: { bundles: [name] } },
    }));
    const profile = boot.loadProfileDirectory('real-ptc-permission', profileDir, anchor);
    assert.deepEqual(profile.skippedBundles, []);
    const resolution = await boot.createRuntimeResolution({ installAnchor: anchor, profile, home: temporary });
    await ctx.plugin(boot.PluginPackages, { resolution }).await();
    const entry = join(profileDir, 'entry.mjs');
    await writeFile(entry, `export * from ${JSON.stringify(name)};`);
    const plugin = await import(pathToFileURL(entry).href);

    await ctx.plugin((services) => {
      services.provide('agents', {
        list: () => [...agents.values()],
        get: (id) => agents.get(id),
      });
      services.provide('sessionProjections', {
        async register(definition) {
          return {
            stateOf(session) {
              let state = definition.init();
              for (const event of session.events) state = definition.apply(state, event);
              return state;
            },
            dispose() {},
          };
        },
      });
      services.provide('workingDirectory', { ensure: async () => cwd });
    }).await();
    await ctx.plugin(prompt.default).await();
    await ctx.plugin(tools.ToolsService).await();
    await ctx.plugin(subprocess.default).await();
    await ctx.plugin(sandbox.default).await();
    await ctx.plugin(policy.default, { mode: 'danger-full-access', workspaceRoot: cwd }).await();
    // Real Cordis services return fresh proxies. Owners must match the provider identity.
    assert.notEqual(ctx.get('sandboxPolicy'), ctx.get('sandboxPolicy'));
    await ctx.plugin(files.default, { cwd }).await();
    await ctx.plugin(approval.default, { policy: 'never' }).await();
    runtimeFiber = ctx.plugin(runtime.default, { timeoutMs: 10_000, maxTimeoutMs: 20_000 });
    await runtimeFiber.await();
    await ctx.plugin(fsTools, { readImage: false, applyPatch: true }).await();
    await ctx.plugin({
      inject: ['tools', 'systemPrompt', 'ptcRuntime'],
      apply(services) {
        executor = new ptc.PtcExecutor(services, { maxParallelSubCalls: 2 });
        services.tools.setExecutor(executor);
      },
    }).await();

    const createAgent = async (id) => {
      const session = createSession(id, cwd);
      session.append('turn/start', {});
      session.append('sandbox/mode', { mode: 'danger-full-access' });
      const agent = { id, session, inject(message) { notices.push({ agent, message }); } };
      const scope = scopes.createScope(ctx, agent);
      agent.ctx = scope.ctx;
      ownedAgents.push({ agent, scope });
      agents.set(id, agent);
      await ctx.serial('agent/created', { agent, source: 'test' });
      return agent;
    };
    const agent = await createAgent('real-ptc-permission-session');
    const session = agent.session;
    const signal = new AbortController().signal;
    const call = async (args, { owner = agent, callSignal = signal } = {}) => {
      const id = `real-ptc-${++nextId}`;
      const { results } = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id, name: 'run_code', arguments: JSON.stringify(args) }],
        agent: owner,
        signal: callSignal,
      });
      assert.equal(results.length, 1);
      assert.equal(results[0].callId, id);
      return results[0].result;
    };
    const command = {
      description: 'Print message and resolve working directory',
      code: "console.log('ok'); return { cwd: process.cwd() };",
    };
    const redundant = { sandbox_permissions: 'workspace-write', justification: 'Check native validation.' };
    const nativeTransport = executor.requirePtcTransport();
    const nativeParametersDescriptor = Object.getOwnPropertyDescriptor(nativeTransport, 'parameters');
    assert.equal(typeof nativeParametersDescriptor?.get, 'function');
    let schemaReads = 0;
    let schemaAvailable = true;
    Object.defineProperty(nativeTransport, 'parameters', {
      ...nativeParametersDescriptor,
      get() {
        schemaReads++;
        if (!schemaAvailable) throw new Error('PTC runtime schema temporarily unavailable.');
        return nativeParametersDescriptor.get.call(nativeTransport);
      },
    });

    await t.test('reproduces the native rejection before enabling the plugin', async () => {
      const before = schemaReads;
      const baseline = await call({ ...command, ...redundant });
      assert.equal(baseline.isError, true);
      assert.equal(errorCode(baseline), 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
      assert.match(baseline.error.message, /not strictly wider/);
      assert.equal(schemaReads, before);
    });

    compat = ctx.plugin(plugin, {});
    await compat.await();
    assert.equal(ptc.PtcExecutor.prototype.requirePtcTransport, nativeMethod);
    const readsBeforeDescription = schemaReads;
    const nativeSchema = executor.describe([]).schemas[0];
    assert.equal(schemaReads, readsBeforeDescription + 1);

    await t.test('leaves the native schema getter out of tool lookup and execution', async () => {
      const before = schemaReads;
      schemaAvailable = false;
      try {
        const value = assertSuccess(await call({ description: 'Run without projecting the schema', code: 'return 42;' }));
        assert.equal(value.result, 42);
      } finally {
        schemaAvailable = true;
      }
      assert.equal(schemaReads, before);
      const readsBeforeDescribe = schemaReads;
      assert.deepEqual(executor.describe([]).schemas[0], nativeSchema);
      assert.equal(schemaReads, readsBeforeDescribe + 1);
      assert.equal(ptc.PtcExecutor.prototype.requirePtcTransport, nativeMethod);
    });

    await t.test('keeps native target-schema and same-or-lower permission behavior', async () => {
      for (const current of modes) {
        session.append('sandbox/mode', { mode: current });
        if (current === 'read-only') {
          const before = approvalEvents(session).length;
          const unsupported = await call({ ...command, sandbox_permissions: 'read-only', justification: 'Test native target schema.' });
          assert.equal(unsupported.isError, true);
          assert.equal(errorCode(unsupported), 'INVALID_ARGS');
          assert.equal(approvalEvents(session).length, before);
          continue;
        }

        const beforeEqual = approvalEvents(session).length;
        const equal = assertSuccess(await call({ ...command, sandbox_permissions: current, justification: 'Test equal native mode.' }));
        assert.equal(equal.sandbox.mode, current);
        assert.equal(approvalEvents(session).length, beforeEqual);

        if (current === 'danger-full-access') {
          const beforeLower = approvalEvents(session).length;
          const lower = await call({ ...command, sandbox_permissions: 'workspace-write', justification: 'Test narrower native mode.' });
          assert.equal(lower.isError, true);
          assert.equal(errorCode(lower), 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
          assert.match(lower.error.message, /not strictly wider/);
          assert.equal(approvalEvents(session).length, beforeLower);
        }
      }
    });

    await t.test('keeps true widening subject to native rejection and one-call approval', async () => {
      for (const [index, current] of modes.entries()) {
        session.append('sandbox/mode', { mode: current });
        for (const requested of modes.slice(index + 1)) {
          const marker = join(cwd, `approval-${current}-${requested}`);
          const args = {
            description: 'Write a marker after approval',
            code: `await (await import('node:fs/promises')).writeFile(${JSON.stringify(marker)}, 'ran'); return 'approved';`,
            sandbox_permissions: requested,
            justification: 'Test native single-call approval.',
          };
          const before = approvalEvents(session).length;
          const rejected = await call(args);
          assert.equal(rejected.isError, true);
          assert.equal(errorCode(rejected), 'SANDBOX_ESCALATION_REJECTED');
          await assert.rejects(stat(marker), { code: 'ENOENT' });
          assert.deepEqual(approvalEvents(session).slice(before).map(({ type }) => type), ['approval/asked', 'approval/decided']);

          session.append('approval/policy', { policy: 'ask' });
          const stopApproval = ctx.on('approval/request', () => Promise.resolve('allowed-once'));
          try {
            const value = assertSuccess(await call(args));
            assert.equal(value.result, 'approved');
            assert.equal(value.sandbox.mode, requested);
            assert.equal(await readFile(marker, 'utf8'), 'ran');
          } finally {
            stopApproval();
            session.append('approval/policy', { policy: 'never' });
          }
          const value = assertSuccess(await call(command));
          assert.equal(value.sandbox.mode, current);
          const audits = approvalEvents(session);
          assert.equal(audits.at(-1).data.outcome, 'allowed-once');
        }
      }
    });

    await t.test('keeps invalid arguments and missing widening reasons on the native path', async () => {
      session.append('sandbox/mode', { mode: 'read-only' });
      const before = approvalEvents(session).length;
      for (const fields of [
        { sandbox_permissions: 'unknown', justification: 'Invalid mode.' },
        { sandbox_permissions: 'read-only', justification: null },
        { sandbox_permissions: 'read-only', justification: false },
        { sandbox_permissions: 'workspace-write' },
        { sandbox_permissions: 'workspace-write', justification: '' },
      ]) {
        const result = await call({ ...command, ...fields });
        assert.equal(result.isError, true, JSON.stringify(fields));
      }
      assert.equal(approvalEvents(session).length, before);
    });

    await t.test('still denies direct filesystem writes under read-only', async () => {
      session.append('sandbox/mode', { mode: 'read-only' });
      const marker = join(cwd, 'read-only-program.txt');
      const value = assertSuccess(await call({
        description: 'Check read-only process confinement',
        code: `try { await (await import('node:fs/promises')).writeFile(${JSON.stringify(marker)}, 'unexpected'); return 'unexpected'; } catch (error) { return String(error); }`,
      }));
      assert.match(value.result, /EACCES|EPERM|denied|permission/i);
      await assert.rejects(stat(marker), { code: 'ENOENT' });
    });

    await t.test('normalizes nested write, edit, and apply_patch calls independently', async () => {
      session.append('sandbox/mode', { mode: 'workspace-write' });
      const target = join(cwd, 'nested.txt');
      const patch = `*** Begin Patch\n*** Update File: ${target}\n@@\n-after\n+patched\n*** End Patch\n`;
      const value = assertSuccess(await call({
        description: 'Update a file through nested tools',
        code: `await tools.write({ file_path: ${JSON.stringify(target)}, content: 'before', sandbox_permissions: 'read-only' }); await tools.edit({ file_path: ${JSON.stringify(target)}, old_string: 'before', new_string: 'after', sandbox_permissions: 'read-only' }); await tools.apply_patch({ input: ${JSON.stringify(patch)}, sandbox_permissions: 'read-only' }); return 'nested-ok';`,
      }));
      assert.equal(value.result, 'nested-ok');
      assert.equal(await readFile(target, 'utf8'), 'patched\n');
    });

    await t.test('an approved outer program leaves nested tool permissions at the session mode', async () => {
      session.append('sandbox/mode', { mode: 'read-only' });
      session.append('approval/policy', { policy: 'ask' });
      const stopApproval = ctx.on('approval/request', () => Promise.resolve('allowed-once'));
      const marker = join(cwd, 'inner-denied.txt');
      try {
        const value = assertSuccess(await call({
          description: 'Check independent nested file permissions',
          sandbox_permissions: 'danger-full-access',
          justification: 'Test independent inner policy.',
          code: `try { await tools.write({ file_path: ${JSON.stringify(marker)}, content: 'unexpected' }); return 'unexpected'; } catch (error) { return String(error); }`,
        }));
        assert.equal(value.sandbox.mode, 'danger-full-access');
        assert.match(value.result, /read-only|sandbox/i);
        await assert.rejects(stat(marker), { code: 'ENOENT' });
      } finally {
        stopApproval();
        session.append('approval/policy', { policy: 'never' });
      }
    });

    await t.test('preserves cancellation and settles subsequent programs normally', async () => {
      session.append('sandbox/mode', { mode: 'danger-full-access' });
      const controller = new AbortController();
      const pending = call({
        description: 'Wait for caller cancellation',
        code: 'await new Promise(resolve => setTimeout(resolve, 10000)); return "late";',
      }, { callSignal: controller.signal });
      const timer = setTimeout(() => controller.abort(new Error('test cancellation')), 150);
      try {
        const result = await pending;
        assert.equal(result.isError, true);
      } finally {
        clearTimeout(timer);
      }
      const value = assertSuccess(await call(command));
      assert.deepEqual(value.logs, ['ok']);
    });

    await t.test('keeps simultaneous programs isolated between agents', async () => {
      const sibling = await createAgent('real-ptc-sibling');
      const [first, second] = await Promise.all([
        call({ description: 'Return first agent result', code: 'await new Promise(resolve => setTimeout(resolve, 50)); return "first";' }),
        call({ description: 'Return second agent result', code: 'return "second";' }, { owner: sibling }),
      ]);
      assert.equal(assertSuccess(first).result, 'first');
      assert.equal(assertSuccess(second).result, 'second');
    });

    await t.test('preserves retained variables and native reset after a runtime change', async () => {
      await runtimeFiber.dispose();
      runtimeFiber = ctx.plugin(runtime.default, {
        executionMode: 'persistent-in-memory', timeoutMs: 10_000, maxTimeoutMs: 20_000,
      });
      await runtimeFiber.await();
      assert.match(executor.describe([]).schemas[0].description, /REPL/);
      assert.equal(assertSuccess(await call({ description: 'Initialize retained value', code: 'globalThis.compatCounter = 41; globalThis.compatCounter' })).result, 41);
      assert.equal(assertSuccess(await call({ description: 'Update retained value', code: 'globalThis.compatCounter += 1; globalThis.compatCounter' })).result, 42);
      const before = notices.length;
      await executor.reset(agent);
      assert.equal(notices.length, before + 1);
      assert.equal(assertSuccess(await call({ description: 'Check reset state', code: 'typeof globalThis.compatCounter' })).result, 'undefined');
    });

    await t.test('preserves native reset and permission validation', async () => {
      session.append('sandbox/mode', { mode: 'danger-full-access' });
      await executor.reset(agent);
      const before = approvalEvents(session).length;
      const result = await call({ ...command, ...redundant });
      assert.equal(result.isError, true);
      assert.equal(errorCode(result), 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
      assert.match(result.error.message, /not strictly wider/);
      assert.equal(approvalEvents(session).length, before);
    });

    await t.test('unloads and re-enables without replacing native PTC state management', async () => {
      await compat.dispose();
      compat = undefined;
      assert.equal(ptc.PtcExecutor.prototype.requirePtcTransport, nativeMethod);
      const rejected = await call({ ...command, ...redundant });
      assert.equal(rejected.isError, true);
      assert.equal(errorCode(rejected), 'SANDBOX_ESCALATION_INVALID_ARGUMENT');
      compat = ctx.plugin(plugin, {});
      await compat.await();
      const value = assertSuccess(await call({ description: 'Check re-enabled transport', code: '42' }));
      assert.equal(value.result, 42);
    });
  } finally {
    await compat?.dispose();
    for (const { agent, scope } of ownedAgents) {
      await scope.dispose();
      agents.delete(agent.id);
      ctx.emit('agent/disposed', { agent });
    }
    await ctx.fiber.dispose();
    stopLogs();
    const resolved = await realpath(temporary);
    assert.equal(dirname(resolved), tempRoot);
    assert.ok(resolved.startsWith(prefix));
    await rm(resolved, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  }
});
