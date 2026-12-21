import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// Regression: background.js routes popup messages through a small type
// allowlist. The popup and the worker must agree on the only write message
// that remains, or the control silently does nothing.
test('background forwards the manual proxy write message the popup sends', () => {
  const background=readFileSync(new URL('../background.js',import.meta.url),'utf8');
  const popup=readFileSync(new URL('../src/popup-controller.js',import.meta.url),'utf8');
  const sent=new Set();
  for (const match of popup.matchAll(/type:\s*['"]((?:SMART_BETA_|MANUAL_)[A-Z_]+)['"]/g)) sent.add(match[1]);
  assert.deepEqual([...sent], ['MANUAL_PROXY_WRITE']);
  assert.ok(background.includes(`'MANUAL_PROXY_WRITE'`),'background.js must forward MANUAL_PROXY_WRITE');
  assert.ok(!/SMART_BETA_/.test(background),'background.js must not expose smart beta message types');
});
