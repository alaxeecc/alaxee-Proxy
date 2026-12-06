import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';

const script=join(process.cwd(),'scripts/installed-extension-lab.mjs');
test('management-page lifecycle experiment cannot run without explicit isolation',()=>{
  const env={...process.env, ALAXEE_INSTALL_LAB:'0'};
  const result=spawnSync(process.execPath,[script,'not-a-real-browser'],{env,encoding:'utf8',timeout:5000});
  assert.equal(result.status,2);
  assert.match(result.stderr,/隔离|独立/);
  assert.doesNotMatch(result.stdout,/安装对照/);
});
test('management-page lifecycle experiment does not report a missing browser as success',()=>{
  if(typeof WebSocket!=='function') return;
  const env={...process.env, ALAXEE_INSTALL_LAB:'1',DISPLAY:':fixture'};
  const result=spawnSync(process.execPath,[script,join(process.cwd(),'no-such-edge-fixture')],{env,encoding:'utf8',timeout:5000});
  assert.equal(result.status,1);
  assert.match(result.stderr,/未完成/);
  assert.doesNotMatch(result.stdout,/安装对照/);
});
