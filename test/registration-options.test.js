import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const installDir = process.env.DSH_INSTALL_DIR;
const workspace = fileURLToPath(new URL('..', import.meta.url));
const sandboxModes = ['workspace-write', 'danger-full-access'];

function toolDefinition(name) {
  return {
    name,
    description: `Test ${name}`,
    parameters: {
      type: 'object',
      properties: {
        sandbox_permissions: { type: 'string', enum: [...sandboxModes] },
      },
    },
    output: { schema: { type: 'object', properties: {} }, render: () => '' },
    execute: async () => ({}),
  };
}

function createAgents() {
  const records = new Map();
  return {
    add(agent) { records.set(agent.id, agent); },
    remove(agent) { records.delete(agent.id); },
    get(id) { return records.get(id); },
    list() { return [...records.values()]; },
  };
}

test('unifies Shell and file compatibility while preserving DSH activation and restriction rules', {
  skip: !installDir && 'Set DSH_INSTALL_DIR to test against the installed DSH.',
  timeout: 30_000,
}, async (t) => {
  const packageName = JSON.parse(await readFile(join(workspace, 'package.json'), 'utf8')).name;
  const anchor = join(installDir, 'package.json');
  const require = createRequire(anchor);
  const fromDsh = (specifier) => import(pathToFileURL(require.resolve(specifier)).href);
  const [cordis, toolsModule, scopeModule, boot] = await Promise.all([
    fromDsh('@deepseek-ai/cordis'),
    fromDsh('@deepseek-ai/dsh-tools'),
    fromDsh('@deepseek-ai/dsh-scope'),
    fromDsh('@deepseek-ai/dsh-app-boot'),
  ]);
  const { Context } = cordis;
  const { ToolsService } = toolsModule;
  const { createScope } = scopeModule;
  const tempRoot = await realpath(tmpdir());
  const tempPrefix = join(tempRoot, 'dsh-file-registration-options-');
  const temporary = await mkdtemp(tempPrefix);
  const profileDir = join(temporary, 'profiles', 'test');
  const ctx = new Context();
  const agents = createAgents();
  const scopes = [];
  const globalRegistrations = [];
  const restrictionDisposers = [];
  const compatFibers = [];
  const errors = [];
  const stopErrors = ctx.logger.exporter({
    export(message) { if (message.type === 'error') errors.push(message); },
  });

  try {
    const linkedPackage = join(profileDir, 'node_modules', packageName);
    await mkdir(dirname(linkedPackage), { recursive: true });
    await symlink(workspace, linkedPackage, 'junction');
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'file-registration-options-test',
      dsh: { profile: { bundles: [packageName] } },
    }));
    const profile = boot.loadProfileDirectory('file-registration-options-test', profileDir, anchor);
    assert.deepEqual(profile.skippedBundles, []);
    const resolution = await boot.createRuntimeResolution({ installAnchor: anchor, profile, home: temporary });
    await ctx.plugin(boot.PluginPackages, { resolution }).await();
    const entry = join(profileDir, 'compat-entry.mjs');
    await writeFile(entry, `export * from ${JSON.stringify(packageName)};`);
    const plugin = await import(pathToFileURL(entry).href);

    const services = ctx.plugin((serviceCtx) => {
      serviceCtx.provide('agents', agents);
      serviceCtx.provide('systemPrompt', {
        tools() {},
        section() {},
        getSectionOrder() { return 0; },
      });
      serviceCtx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) });
    });
    await services.await();
    const toolsFiber = ctx.plugin(ToolsService);
    await toolsFiber.await();

    const definitions = new Map();
    for (const name of ['bash', 'pwsh', 'write', 'edit', 'apply_patch']) {
      const definition = toolDefinition(name);
      definitions.set(name, definition);
      globalRegistrations.push(ctx.tools.register(definition, name === 'edit' ? { when: () => false } : {}));
    }

    const createAgent = async (id, restrictBefore = false) => {
      const agent = { id, session: { mode: 'danger-full-access' } };
      const scope = createScope(ctx, agent);
      scopes.push({ agent, scope });
      agent.ctx = scope.ctx;
      if (restrictBefore) restrictionDisposers.push(agent.ctx.get('tools').restrict({ deny: ['write'] }));
      agents.add(agent);
      await ctx.serial('agent/created', { agent, source: 'test' });
      return agent;
    };

    const otherPluginAgent = await createAgent('file-tools-other-plugin-before-compat');
    const otherPluginWrite = { ...toolDefinition('write'), description: 'Other plugin bounded write' };
    const otherPluginEdit = { ...toolDefinition('edit'), description: 'Other plugin bounded edit' };
    restrictionDisposers.push(otherPluginAgent.ctx.get('tools').register(otherPluginWrite));
    restrictionDisposers.push(otherPluginAgent.ctx.get('tools').register(otherPluginEdit));

    let compat = ctx.plugin(plugin, {});
    compatFibers.push(compat);
    await compat.await();

    await t.test('enables compatibility for all unconditional tools by default', async () => {
      const agent = await createAgent('file-tools-default-on');
      for (const name of ['bash', 'pwsh', 'write', 'apply_patch']) {
        assert.ok(ctx.tools.get(name, agent).parameters.properties.sandbox_permissions.enum.includes('read-only'));
      }
      assert.equal(ctx.tools.get('edit', agent), definitions.get('edit'), 'conditional edit remains its original registration');
      assert.equal(ctx.tools.executable('edit', agent), undefined, 'DSH public executable lookup still marks the definition conditional');
      const resolved = await ctx.tools.resolve({
        agent,
        modelSelection: { provider: 'test', model: 'test' },
        signal: new AbortController().signal,
      });
      try {
        assert.equal(resolved.view(agent).has('edit'), false, 'the source when:false condition remains authoritative');
      } finally {
        resolved.dispose();
      }
    });

    await t.test('preserves same-scope tools that another plugin registered first', () => {
      assert.equal(ctx.tools.get('write', otherPluginAgent), otherPluginWrite);
      assert.equal(ctx.tools.get('edit', otherPluginAgent), otherPluginEdit);
    });

    await t.test('honors restrictions installed before agent shadowing', async () => {
      const agent = await createAgent('file-tools-pre-restricted', true);
      assert.equal(ctx.tools.get('write', agent), undefined);
      assert.equal(ctx.tools.executable('write', agent), undefined);
    });

    await t.test('a later restrict removes an existing local shadow and lifting it restores compatibility', async () => {
      const agent = agents.get('file-tools-default-on');
      const wrapped = ctx.tools.get('write', agent);
      assert.ok(wrapped.parameters.properties.sandbox_permissions.enum.includes('read-only'));
      const denyWrite = agent.ctx.get('tools').restrict({ deny: ['write'] });
      restrictionDisposers.push(denyWrite);
      assert.equal(ctx.tools.get('write', agent), undefined, 'post-wrap restriction immediately hides the tool');
      denyWrite();
      assert.ok(ctx.tools.get('write', agent).parameters.properties.sandbox_permissions.enum.includes('read-only'));
    });

    await compat.dispose();
    compatFibers.pop();
    compat = undefined;

    await t.test('disabling the plugin restores native tools and releases same-scope names', async () => {
      const agent = agents.get('file-tools-default-on');
      for (const name of ['write', 'edit', 'apply_patch']) {
        assert.equal(ctx.tools.get(name, agent), definitions.get(name), `${name} returns to its native registration`);
      }
      const write = { ...toolDefinition('write'), description: 'Other plugin bounded write' };
      const edit = { ...toolDefinition('edit'), description: 'Other plugin bounded edit' };
      restrictionDisposers.push(agent.ctx.get('tools').register(write));
      restrictionDisposers.push(agent.ctx.get('tools').register(edit));
      assert.equal(ctx.tools.get('write', agent), write);
      assert.equal(ctx.tools.get('edit', agent), edit);
    });
  } finally {
    for (const fiber of compatFibers.reverse()) await fiber.dispose();
    for (const dispose of restrictionDisposers.reverse()) {
      try { dispose(); } catch {}
    }
    for (const { agent, scope } of scopes.reverse()) {
      await scope.dispose();
      agents.remove(agent);
      await ctx.emit('agent/disposed', { agent });
    }
    for (const dispose of globalRegistrations.reverse()) dispose();
    await ctx.fiber.dispose();
    stopErrors();
    const resolved = await realpath(temporary);
    assert.equal(dirname(resolved), tempRoot);
    assert.ok(resolved.startsWith(tempPrefix));
    await rm(resolved, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  }
});
