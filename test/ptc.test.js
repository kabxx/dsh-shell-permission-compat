import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { installPtcCompatibility } from '../src/ptc.js';

const installDir = process.env.DSH_INSTALL_DIR;

test('PTC outer compatibility stays disabled and leaves the native executor untouched', {
  skip: !installDir && 'Set DSH_INSTALL_DIR to run against an installed DSH.',
}, async () => {
  const require = createRequire(`${installDir}/package.json`);
  const ptcEntry = require.resolve('@deepseek-ai/dsh-tool-executor-ptc');
  const ptcModule = await import(pathToFileURL(ptcEntry).href);
  const prototype = ptcModule.PtcExecutor.prototype;
  const originalDescriptor = Object.getOwnPropertyDescriptor(prototype, 'requirePtcTransport');
  assert.ok(originalDescriptor);

  let contextReads = 0;
  const context = new Proxy({}, {
    get(_target, property) {
      contextReads++;
      throw new Error(`Unexpected PTC context read: ${String(property)}`);
    },
  });

  assert.equal(await installPtcCompatibility(context), false);
  assert.equal(await installPtcCompatibility(context), false);
  assert.equal(contextReads, 0);
  assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, 'requirePtcTransport'), originalDescriptor);
});

test('PTC installer does not register lifecycle effects or warnings', async () => {
  const calls = [];
  const context = {
    effect(...args) { calls.push(['effect', ...args]); },
    logger: { warn(...args) { calls.push(['warn', ...args]); } },
  };

  assert.equal(await installPtcCompatibility(context), false);
  assert.deepEqual(calls, []);
});
