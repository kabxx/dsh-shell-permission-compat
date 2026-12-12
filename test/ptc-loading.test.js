import assert from 'node:assert/strict';
import { copyFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

test('native PTC fallback works without resolving the optional executor peer', async () => {
  const tempRoot = await realpath(tmpdir());
  const prefix = join(tempRoot, 'dsh-ptc-native-fallback-');
  const temporary = await mkdtemp(prefix);
  try {
    await writeFile(join(temporary, 'package.json'), JSON.stringify({ type: 'module' }));
    await copyFile(new URL('../src/ptc.js', import.meta.url), join(temporary, 'ptc.js'));
    const adapter = await import(pathToFileURL(join(temporary, 'ptc.js')).href);
    const effects = [];
    const context = {
      effect(...args) { effects.push(['effect', ...args]); },
      logger: { warn(...args) { effects.push(['warn', ...args]); } },
    };

    assert.equal(await adapter.installPtcCompatibility(context), false);
    assert.deepEqual(effects, []);
  } finally {
    const resolved = await realpath(temporary);
    assert.equal(dirname(resolved), tempRoot);
    assert.ok(resolved.startsWith(prefix));
    await rm(resolved, { recursive: true, force: true });
  }
});
