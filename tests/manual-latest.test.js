import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {join,relative,resolve} from 'node:path';
import {resolveRuntimeFiles} from '../scripts/runtime-files.mjs';

const root=resolve(import.meta.dirname,'..'),latest=join(root,'manual-test/latest');
async function filesIn(dir){
  const entries=await readdir(dir,{withFileTypes:true}),files=[];
  for(const entry of entries){const path=join(dir,entry.name);if(entry.isDirectory())files.push(...await filesIn(path));else if(entry.isFile())files.push(relative(latest,path).replaceAll('\\','/'));else throw new Error('unexpected file type');}
  return files;
}
test('fixed latest folder contains exactly the current extension runtime',async()=>{
  const report=await resolveRuntimeFiles(root);assert.deepEqual(report.missing,[]);assert.deepEqual(report.bareImports,[]);
  assert.deepEqual((await filesIn(latest)).sort(),[...report.files].sort());
  for(const name of report.files)assert.deepEqual(await readFile(join(latest,name)),await readFile(join(root,name)),`${name} differs; run npm run manual:latest`);
});
