import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// Regression: background.js routes popup messages through a hardcoded type
// allowlist. Every smart beta message type the popup can send must appear in
// it, or the control silently does nothing - the failure-trial toggle shipped
// broken exactly this way (click flashed, then reverted with no effect).
test('background forwards every smart beta message type the popup sends', () => {
  const background=readFileSync(new URL('../background.js',import.meta.url),'utf8');
  const sent=new Set();
  for (const name of ['smart-beta-ui.js','popup-controller.js']) {
    const source=readFileSync(new URL(`../src/${name}`,import.meta.url),'utf8');
    for (const match of source.matchAll(/type:\s*['"]((?:SMART_BETA_|MANUAL_)[A-Z_]+)['"]/g)) sent.add(match[1]);
  }
  assert.ok(sent.has('SMART_BETA_REQUEST_START'),'popup must send the permission and start request');
  assert.ok(sent.has('SMART_BETA_FAILURE_TRIAL_CONSENT'),'popup must send the risk toggle message');
  for (const type of sent) assert.ok(background.includes(`'${type}'`),`background.js must forward ${type}`);
});
