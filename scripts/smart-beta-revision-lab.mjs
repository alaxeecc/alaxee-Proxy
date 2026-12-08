/**
 * Synthetic-only checkpoint/journal ordering model. It has no browser API,
 * network, actual user settings or runtime integration. Its caller supplies
 * mocked PAC ownership and permissions; these are not browser guarantees.
 */
import {proxyConfigEquals,isOwnedProxyConfig} from '../src/core.js';
import {restoreFixtureCheckpoint} from './smart-beta-checkpoint-lab.mjs';
const CONFIGS=new Set(['fixture-proxy','fixture-direct']);
const config=data=>({mode:'pac_script',pacScript:{data,mandatory:true}});
function assert(value){if(!value)throw new Error('invalid synthetic revision state');}
function valid(value){return value?.mode==='pac_script' && CONFIGS.has(value.pacScript?.data) && value.pacScript.mandatory===true && value.pacScript.url===undefined;}
function copy(value){return structuredClone(value);}
export function createSyntheticJournal(){return {version:1,revision:0,expected:config('fixture-proxy'),pending:null};}
export function beginSyntheticWrite(journal,next){
  assert(journal?.version===1 && Number.isSafeInteger(journal.revision) && journal.revision>=0 && journal.revision<1_000_000 && journal.pending===null && valid(journal.expected) && valid(next));
  return {...copy(journal),revision:journal.revision+1,pending:copy(next)};
}
export function commitSyntheticWrite(journal){
  assert(journal?.version===1 && Number.isSafeInteger(journal.revision) && journal.revision>0 && valid(journal.expected) && valid(journal.pending));
  return {...copy(journal),expected:copy(journal.pending),pending:null};
}
export function publishSyntheticCheckpoint(journal,checkpoint){
  assert(journal?.version===1 && Number.isSafeInteger(journal.revision) && journal.revision>=0 && journal.pending===null && valid(journal.expected));
  return {version:1,revision:journal.revision,expected:copy(journal.expected),checkpoint:copy(checkpoint)};
}
export function inspectSyntheticRecovery({journal,record,proxyState,now,checks}){
  assert(journal?.version===1 && record?.version===1 && Number.isSafeInteger(journal.revision) && journal.revision>=0 &&
    journal.pending===null && journal.revision===record.revision && valid(journal.expected) && valid(record.expected));
  assert(proxyConfigEquals(journal.expected,record.expected) && isOwnedProxyConfig(proxyState,journal.expected));
  assert(checks?.consent===true && checks.permissions===true && checks.settingsUnchanged===true && checks.eventsComplete===true && checks.networkUnchanged===true);
  const replay=restoreFixtureCheckpoint(record.checkpoint,now);
  return {revision:record.revision,replay};
}
export function syntheticConfig(name){assert(CONFIGS.has(name));return config(name);}
