/**
 * Serialized smart-beta and manual browser proxy writer.
 *
 * A session-only journal is written before a proxy change, allowing a worker
 * that wakes in the same browser session to restore the original configuration
 * only if the browser still exactly matches a configuration this writer made or
 * attempted. Chrome provides no compare-and-swap: another extension or policy
 * may still race between our read and set. Session storage can also disappear
 * across browser restarts. Neither limitation is a safety guarantee.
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
export function createSmartBetaWriter(io) {
  for (const key of ['readProxy','writeProxy','readJournal','writeJournal','clearJournal']) {
    if (typeof io?.[key] !== 'function') throw new TypeError(`missing ${key}`);
  }
  let queue=Promise.resolve(), generation=0, active=false, journal=null;
  function enqueue(fn) {
    const task=queue.then(fn);
    queue=task.catch(()=>{});
    return task;
  }
  function owned(state,value) { return valid(value) && isOwnedProxyConfig(state,value); }
  function validJournal(record) {
    return record?.version===1 && valid(record.baseline) && valid(record.expected) &&
      (record.pending===null || valid(record.pending)) &&
      (record.manualPending===undefined || record.manualPending===true);
  }
  async function restore({preserve=false}={}) {
    const record=await io.readJournal();
    active=false; journal=null;
    if (record == null) {
      // A browser restart clears storage.session, not necessarily the regular
      // proxy setting. Do not silently report a clean stop after a comparison.
      return io.recoverComparison ? io.recoverComparison() : {status:'nothing'};
    }
    if (!validJournal(record)) return {status:'invalid-journal'};
    // A manual write may have reached the browser but not been confirmed.
    // Never guess or automatically overwrite it after a worker restart.
    if (record.manualPending===true) return {status:'conflict'};
    const current=await io.readProxy();
    // The baseline may already have been restored by an explicit action.
    // Only accept an exact match controlled by this extension.
    if (owned(current,record.baseline)) {
      if (!preserve) await io.clearJournal();
      return {status:'restored'};
    }
    if (!owned(current,record.expected) && !(record.pending && owned(current,record.pending))) {
      // Never overwrite a setting that cannot be identified exactly as ours.
      // Keep the journal so retries and worker restarts cannot mistake a
      // conflict for a confirmed recovery. An explicit manual write may discard it.
      return {status:'conflict'};
    }
    if (!owned(current,record.baseline)) {
      // Journal remains intact on errors, allowing a later retry.
      await io.writeProxy(copy(record.baseline));
      const after=await io.readProxy();
      if (!owned(after,record.baseline)) return {status:'unconfirmed'};
    }
    if (!preserve) await io.clearJournal();
    return {status:'restored'};
  }
  function recover() {
    generation++; active=false;
    return enqueue(()=>restore());
  }
  function stop() { return recover(); }
  function start(baseline) {
    if (!valid(baseline)) return Promise.reject(new TypeError('invalid baseline'));
    const token=++generation;
    active=false;
    const original=copy(baseline);
    return enqueue(async()=>{
      if (token!==generation) return {status:'cancelled'};
      if (await io.readJournal() != null) return {status:'recovery-required'};
      const state=await io.readProxy();
      if (token!==generation) return {status:'cancelled'};
      if (!owned(state,original)) return {status:'conflict'};
      const record={version:1,baseline:original,expected:copy(original),pending:null};
      await io.writeJournal(copy(record));
      if (token!==generation) return {status:'cancelled'};
      journal=record; active=true;
      return {status:'started'};
    });
  }
  function apply(value, {temporary=false}={}) {
    if (!valid(value)) return Promise.reject(new TypeError('invalid proxy configuration'));
    const next=copy(value), token=generation;
    return enqueue(async()=>{
      try {
        if (!active || !journal || token!==generation) return {status:'cancelled'};
        const current=await io.readProxy();
        if (token!==generation || !active) return {status:'cancelled'};
        if (!owned(current,journal.expected)) { active=false; return {status:'conflict'}; }
        if (proxyConfigEquals(journal.expected,next)) {
          if (!temporary) await io.endComparison?.();
          return {status:'unchanged'};
        }
        if (temporary && io.markComparison) {
          await io.markComparison(journal.baseline,journal.expected,next);
          if (token!==generation || !active) return {status:'cancelled'};
          if (!owned(await io.readProxy(),journal.expected)) {active=false;return {status:'conflict'};}
        }
        // Write the intended value first: an interrupted set can leave either
        // the previously confirmed value or this target in the browser.
        const pending={...journal,pending:copy(next)};
        await io.writeJournal(copy(pending));
        journal=pending;
        if (token!==generation || !active) return {status:'cancelled'};
        await io.writeProxy(copy(next));
        const after=await io.readProxy();
        if (!owned(after,next)) { active=false; return {status:'unconfirmed'}; }
        const confirmed={...journal,expected:copy(next),pending:null};
        await io.writeJournal(copy(confirmed));
        journal=confirmed;
        if (!temporary) await io.endComparison?.();
        return {status:'applied'};
      } catch (error) {
        // Browser or storage failures can leave an uncertain write. Require
        // explicit recovery before accepting any more automatic writes.
        active=false;
        throw error;
      }
    });
  }
  function verify() {
    const token=generation;
    return enqueue(async()=>{
      if (!active || !journal || token!==generation) return {status:'inactive'};
      const state=await io.readProxy();
      if (!active || token!==generation) return {status:'inactive'};
      if (!owned(state,journal.expected)) {active=false;return {status:'conflict'};}
      return {status:'owned'};
    });
  }
  // All in-extension manual changes must eventually use this same queue.
  // Explicit user actions may replace a foreign setting, unlike automatic
  // recovery. Persistence of UI settings is a separate, non-atomic operation.
  function manual(value, finalize=null, authorize=null) {
    if (!valid(value)) return Promise.reject(new TypeError('invalid proxy configuration'));
    if (finalize!==null && typeof finalize!=='function') return Promise.reject(new TypeError('invalid finalizer'));
    const next=copy(value);
    generation++; active=false;
    return enqueue(async()=>{
      // Preserve any existing recovery record through restoration and the
      // subsequent manual write; no gap may look like a clean shutdown.
      if (authorize && !await authorize()) return {status:'cancelled'};
      const prior=await restore({preserve:true});
      if (!['restored','nothing','conflict'].includes(prior.status)) return {status:'recovery-required'};
      const current=await io.readProxy();
      const unchanged=owned(current,next);
      if (unchanged && !finalize) {
        if (prior.status!=='nothing') await io.clearJournal();
        return {status:'unchanged'};
      }
      const existing=await io.readJournal();
      const marker=existing ? {...existing,manualPending:true}
        : {version:1,baseline:copy(next),expected:copy(next),pending:null,manualPending:true};
      await io.writeJournal(copy(marker));
      if (authorize && !await authorize()) return {status:'cancelled'};
      if (!unchanged) await io.writeProxy(copy(next));
      if (!owned(await io.readProxy(),next)) return {status:'unconfirmed'};
      // The operation is not complete until the matching settings are saved.
      // A failed finalizer or interrupted worker leaves the marker for review.
      if (finalize) await finalize();
      if (!owned(await io.readProxy(),next)) return {status:'unconfirmed'};
      await io.clearJournal();
      return {status:unchanged?'unchanged':'applied'};
    });
  }
  return {start,apply,stop,recover,manual,verify,get active() {return active;}};
}
