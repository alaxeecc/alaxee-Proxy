import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChromeProxyConfig, migrateStoredSettings } from '../src/core.js';

// A fake Chrome API tests the packaged background's profile selection, not
// actual Edge networking or the behavior of an installed proxy endpoint.
test('toolbar reads the matching browser profile and fails closed for private tabs', async () => {
  const oldChrome=globalThis.chrome;
  const listeners={};
  const event=name=>({addListener(fn) {listeners[name]=fn;}});
  const settings=migrateStoredSettings({mode:'proxy',scheme:'http',host:'127.0.0.1',port:'7890',whitelist:[],blacklist:[]}).settings;
  const owned=value=>({levelOfControl:'controlled_by_this_extension',value});
  const regular=owned(buildChromeProxyConfig(settings));
  let privateState=owned(buildChromeProxyConfig({...settings,mode:'direct'}));
  let privateFailure=false;
  const tabs=[{id:1,url:'https://normal.example/',incognito:false},
    {id:2,url:'https://private.example/',incognito:true},
    {id:3,url:'https://unknown.example/'}];
  const titles=new Map();
  const runtime={id:'fixture',lastError:undefined,onMessage:event('message'),onInstalled:event('installed'),onStartup:event('startup')};
  const calls=[];
  globalThis.chrome={
    runtime,
    storage:{local:{get(key,callback){
      // The toolbar reads settings by callback; startup checks recovery by Promise.
      const data=key==='settings'?{settings}:{};
      if (callback) callback(data); else return Promise.resolve(data);
    }},session:{async get(){return {};},async set(){},async remove(){}},onChanged:event('storage')},
    proxy:{settings:{get({incognito},callback){
      calls.push(incognito);
      if (incognito && privateFailure) {runtime.lastError={message:'private unavailable'}; callback(); runtime.lastError=undefined;}
      else callback(incognito ? privateState : regular);
    },onChange:event('proxy')}},
    permissions:{contains(_request,callback){callback(true);},onAdded:event('added'),onRemoved:event('removed')},
    tabs:{query(_query,callback){callback(tabs);},get(id,callback){callback(tabs.find(tab=>tab.id===id));},
      onActivated:event('activated'),onUpdated:event('updated')},
    action:{setIcon(_details,callback){callback();},setTitle(details,callback){titles.set(details.tabId,details.title); callback();}}
  };
  try {
    await import(`../background.js?private-test=${Date.now()}`);
    const sync=()=>new Promise(resolve=>listeners.message({type:'SYNC_ALL_TABS'},{id:'fixture'},resolve));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal((await sync()).ok,true);
    assert.match(titles.get(1),/交给代理/);
    assert.match(titles.get(2),/浏览器直连/);
    assert.match(titles.get(3),/状态未知/);
    assert.ok(calls.includes(true));
    privateState=regular;
    assert.equal((await sync()).ok,true);
    assert.match(titles.get(2),/交给代理/);
    privateFailure=true;
    assert.equal((await sync()).ok,true);
    assert.match(titles.get(1),/交给代理/);
    assert.match(titles.get(2),/状态未知/);
    // Single-tab activation takes the same conservative path.
    titles.delete(2); listeners.activated({tabId:2});
    await new Promise(resolve=>setImmediate(resolve));
    assert.match(titles.get(2),/状态未知/);
  } finally {globalThis.chrome=oldChrome;}
});
