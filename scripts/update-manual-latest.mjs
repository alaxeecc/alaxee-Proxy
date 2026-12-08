#!/usr/bin/env node
/** Refresh the fixed, unpacked manual-test build from the runtime closure. */
import {copyFile, mkdir, rm} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {resolveRuntimeFiles} from './runtime-files.mjs';

const root=resolve(import.meta.dirname,'..');
const target=join(root,'manual-test','latest');
const report=await resolveRuntimeFiles(root);
if(report.missing.length || report.bareImports.length || !report.files.includes('manifest.json'))
  throw new Error('Extension runtime closure is incomplete; latest folder was not modified.');
// This is a generated test folder. Removing it prevents stale files from being
// shipped when the runtime closure changes. Never point this at user data.
await rm(target,{recursive:true,force:true});
for(const file of report.files){
  const dest=join(target,file);await mkdir(dirname(dest),{recursive:true});
  await copyFile(join(root,file),dest);
}
console.log(`Updated manual-test/latest with ${report.files.length} runtime files.`);
