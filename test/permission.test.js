import assert from 'node:assert/strict';
import test from 'node:test';
import { hasSandboxPermissionsEnum, withPermissionCompatibility } from '../src/permission.js';

const modes = ['read-only', 'workspace-write', 'danger-full-access'];
const definition = {
  name: 'bash',
  parameters: {
    type: 'object',
    properties: {
      sandbox_permissions: { enum: modes.slice(1), description: 'Original permission description.' },
      justification: { description: 'Original justification description.' },
    },
  },
  execute: (args, exec) => ({ args, exec }),
  presentCall: (args) => ({ presented: args }),
  presentResult: (args, result) => ({ presented: args, result }),
};
const exec = { agent: { session: {} } };
const command = { command: 'pwd', description: 'Show directory' };

for (let i = 0; i < modes.length; i++) {
  const current = modes[i];
  test(`normalizes satisfied requests under ${current}`, async () => {
    const tool = withPermissionCompatibility(definition, {
      resolve(target) {
        assert.equal(target.session, exec.agent.session);
        return { mode: current };
      },
    });
    assert.deepEqual(tool.parameters, {
      ...definition.parameters,
      properties: {
        ...definition.parameters.properties,
        sandbox_permissions: {
          ...definition.parameters.properties.sandbox_permissions,
          enum: [...modes.slice(1), 'read-only'],
        },
      },
    });
    assert.deepEqual(definition.parameters.properties.sandbox_permissions.enum, modes.slice(1));
    for (const [j, requested] of modes.entries()) {
      for (const reason of [{}, { justification: '' }, { justification: 'A reason.' }]) {
        const args = Object.freeze({ ...command, sandbox_permissions: requested, ...reason });
        assert.deepEqual(await tool.execute(args, exec), { args: j <= i ? command : args, exec });
      }
    }
  });
}

test('does not duplicate read-only when already present in the enum', async () => {
  const policy = { resolve: () => ({ mode: 'danger-full-access' }) };
  const withReadOnly = {
    ...definition,
    parameters: {
      ...definition.parameters,
      properties: {
        ...definition.parameters.properties,
        sandbox_permissions: {
          ...definition.parameters.properties.sandbox_permissions,
          enum: [...modes],
        },
      },
    },
  };
  const tool = withPermissionCompatibility(withReadOnly, policy);
  assert.deepEqual(tool.parameters.properties.sandbox_permissions.enum, modes);
  const args = { ...command, sandbox_permissions: 'read-only', justification: 'Reason.' };
  assert.deepEqual(await tool.execute(args, exec), { args: command, exec });
  assert.deepEqual(tool.presentCall(args), { presented: args });
  assert.deepEqual(tool.presentResult(args, 'ok'), { presented: args, result: 'ok' });
});

test('adapts native presenters only for newly added read-only requests', () => {
  const policy = { resolve: () => ({ mode: 'danger-full-access' }) };
  const tool = withPermissionCompatibility(definition, policy);
  const readOnlyArgs = { ...command, sandbox_permissions: 'read-only', justification: 'Reason.' };
  const writeArgs = { ...command, sandbox_permissions: 'workspace-write', justification: 'Reason.' };
  assert.deepEqual(tool.presentCall(readOnlyArgs), { presented: command });
  assert.deepEqual(tool.presentResult(readOnlyArgs, 'ok'), { presented: command, result: 'ok' });
  assert.deepEqual(tool.presentCall(writeArgs), { presented: writeArgs });
  assert.deepEqual(tool.presentResult(writeArgs, 'ok'), { presented: writeArgs, result: 'ok' });
});

test('passes unsandboxed definitions and invalid or unrecognized requests through', async () => {
  const policy = { resolve: () => ({ mode: 'danger-full-access' }) };
  const unsandboxed = { ...definition, parameters: {} };
  assert.equal(hasSandboxPermissionsEnum(unsandboxed), false);
  assert.equal(hasSandboxPermissionsEnum(definition), true);
  assert.equal(withPermissionCompatibility(unsandboxed, policy), unsandboxed);
  const tool = withPermissionCompatibility(definition, policy);
  for (const args of [command, { ...command, sandbox_permissions: 'unknown' },
    { ...command, sandbox_permissions: 'read-only', justification: false }]) {
    assert.equal((await tool.execute(args, exec)).args, args);
  }
  const unrecognized = withPermissionCompatibility(definition, { resolve: () => ({ mode: 'unknown' }) });
  const args = { ...command, sandbox_permissions: 'workspace-write' };
  assert.equal((await unrecognized.execute(args, exec)).args, args);
});

test('retains live runtime descriptions, controls, and sandbox availability', async () => {
  let confined = true;
  let language = 'typescript';
  let timeoutMs = 1_000;
  const native = {
    ...definition,
    get description() {
      return `Execute ${language} code`;
    },
    get parameters() {
      return {
        type: 'object',
        properties: {
          code: { type: 'string', description: language },
          timeoutMs: { type: 'number', description: `Default ${timeoutMs}` },
          ...(confined ? definition.parameters.properties : {}),
        },
        required: ['code'],
      };
    },
  };
  const tool = withPermissionCompatibility(native, { resolve: () => ({ mode: 'danger-full-access' }) });
  const args = { code: 'return 1', sandbox_permissions: 'read-only', justification: 'Reason.' };

  assert.equal(tool.description, 'Execute typescript code');
  assert.deepEqual(tool.parameters.properties.sandbox_permissions.enum, [...modes.slice(1), 'read-only']);
  assert.deepEqual((await tool.execute(args, exec)).args, { code: 'return 1' });
  assert.equal(Object.getOwnPropertyDescriptor(tool, 'description').get,
    Object.getOwnPropertyDescriptor(native, 'description').get);

  language = 'python';
  timeoutMs = 2_000;
  assert.equal(tool.description, 'Execute python code');
  assert.equal(tool.parameters.properties.code.description, 'python');
  assert.equal(tool.parameters.properties.timeoutMs.description, 'Default 2000');
  assert.deepEqual(tool.parameters.required, ['code']);

  confined = false;
  assert.equal(tool.parameters.properties.sandbox_permissions, undefined);
  assert.equal((await tool.execute(args, exec)).args, args);
});

test('rejects asynchronously when sandboxPolicy.resolve throws and avoids double wrapping', async () => {
  const boom = new Error('invalid session cwd');
  const tool = withPermissionCompatibility(definition, {
    resolve() {
      throw boom;
    },
  });
  assert.equal(withPermissionCompatibility(tool, { resolve: () => ({ mode: 'read-only' }) }), tool);
  const promise = tool.execute({ ...command, sandbox_permissions: 'workspace-write' }, exec);
  assert.equal(typeof promise?.then, 'function');
  await assert.rejects(promise, (error) => error === boom);
});
