/**
 * Serialized manual browser proxy writer.
 *
 * A manual write is the only proxy mutation left in the shipping extension.
 * It still needs a session journal: Chrome has no compare-and-swap, so a worker
 * that wakes mid-write must not silently overwrite an unconfirmed value.
 */
import { isOwnedProxyConfig, proxyConfigEquals } from './core.js';

function valid(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.mode === 'direct') return true;
  return value.mode === 'pac_script' && typeof value.pacScript?.data === 'string' &&
    value.pacScript.data.length > 0 && value.pacScript.mandatory === true && value.pacScript.url === undefined;
}
function copy(value) { return structuredClone(value); }

/** io: readProxy(), writeProxy(value), readJournal(), writeJournal(record), clearJournal(). */
export function createProxyWriteCoordinator(io) {
  for (const key of ['readProxy','writeProxy','readJournal','writeJournal','clearJournal']) {
    if (typeof io?.[key] !== 'function') throw new TypeError(`missing ${key}`);
  }
  let queue=Promise.resolve();
  function enqueue(fn) {
    const task=queue.then(fn);
    queue=task.catch(()=>{});
    return task;
  }
  function owned(state,value) { return valid(value) && isOwnedProxyConfig(state,value); }
  function validJournal(record) {
    return record?.version===1 && valid(record.baseline) && valid(record.expected) &&
      (record.pending===null || valid(record.pending));
  }
  async function restore() {
    const record=await io.readJournal();
    if (record == null) return {status:'nothing'};
    if (!validJournal(record)) return {status:'invalid-journal'};
    const current=await io.readProxy();
    if (owned(current,record.baseline)) {
      await io.clearJournal();
      return {status:'restored'};
    }
    // Never overwrite a value that cannot be identified exactly as ours.
    if (!owned(current,record.expected) && !(record.pending && owned(current,record.pending))) {
      return {status:'conflict'};
    }
    await io.writeProxy(copy(record.baseline));
    const after=await io.readProxy();
    if (!owned(after,record.baseline)) return {status:'unconfirmed'};
    await io.clearJournal();
    return {status:'restored'};
  }
  function manual(value, finalize=null) {
    if (!valid(value)) return Promise.reject(new TypeError('invalid proxy configuration'));
    if (finalize!==null && typeof finalize!=='function') return Promise.reject(new TypeError('invalid finalizer'));
    const next=copy(value);
    return enqueue(async()=>{
      const prior=await restore();
      if (!['restored','nothing','conflict'].includes(prior.status)) return {status:'recovery-required'};
      const current=await io.readProxy();
      const unchanged=owned(current,next);
      if (unchanged && !finalize) {
        if (prior.status!=='nothing') await io.clearJournal();
        return {status:'unchanged'};
      }
      const existing=await io.readJournal();
      const marker=existing ? {...existing}
        : {version:1,baseline:copy(next),expected:copy(next),pending:null};
      await io.writeJournal(copy(marker));
      if (!unchanged) await io.writeProxy(copy(next));
      if (!owned(await io.readProxy(),next)) return {status:'unconfirmed'};
      if (finalize) await finalize();
      if (!owned(await io.readProxy(),next)) return {status:'unconfirmed'};
      await io.clearJournal();
      return {status:unchanged?'unchanged':'applied'};
    });
  }
  return {manual,recover:restore};
}
