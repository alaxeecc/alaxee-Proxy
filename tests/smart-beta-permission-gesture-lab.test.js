import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

const script='scripts/smart-beta-permission-gesture-lab.mjs';
test('permission capability lab is syntactically valid and cannot run without explicit isolation',()=>{
  const syntax=spawnSync(process.execPath,['--check',script],{encoding:'utf8'});
  assert.equal(syntax.status,0,syntax.stderr);
  const env={...process.env};delete env.ALAXEE_PERMISSION_GESTURE_LAB;delete env.DISPLAY;
  const blocked=spawnSync(process.execPath,[script,'/nonexistent-browser'],{encoding:'utf8',env});
  assert.equal(blocked.status,2);assert.match(blocked.stderr,/隔离/);
});
