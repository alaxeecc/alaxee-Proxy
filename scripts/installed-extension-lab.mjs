#!/usr/bin/env node
/** Disposable Edge UI-install lifecycle experiment, never a product component.
 * It uses a new profile, a temporary synthetic extension and loopback servers.
 * No extension, profile or network destination belonging to a user is touched.
 * Requires a full headed Edge/Chromium and Node 22. */
import {spawn} from 'node:child_process';
import {generateKeyPairSync,createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import http from 'node:http';

const binary=process.argv[2];
if (!binary || typeof WebSocket!=='function' || process.env.ALAXEE_INSTALL_LAB!=='1' || !process.env.DISPLAY) {
  console.error('仅供独立有头浏览器实验使用，需要可执行文件、Node 22、DISPLAY 和 ALAXEE_INSTALL_LAB=1'); process.exit(2);
}
const timeout=(p,ms,label)=>{let timer; return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label)),ms);})]).finally(()=>clearTimeout(timer));};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function cdpConnect(child) {
  let logs='';
  const url=await timeout(new Promise((resolve,reject)=>{
    child.stderr.on('data',chunk=>{logs=(logs+chunk).slice(-8000); const match=/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/.exec(logs); if(match) resolve(match[1]);});
    child.once('error',reject); child.once('exit',()=>reject(new Error(`临时浏览器退出：${logs}`)));
  }),60000,'临时浏览器启动超时');
  const ws=new WebSocket(url); await timeout(new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});}),10000,'CDP 连接超时');
  let id=0; const pending=new Map();
  ws.addEventListener('message',event=>{const msg=JSON.parse(String(event.data));const item=pending.get(msg.id);if(!item)return;pending.delete(msg.id);if(msg.error)item.reject(new Error(msg.error.message));else item.resolve(msg.result);});
  return {async send(method,params={},sessionId){const request=++id; const p=new Promise((resolve,reject)=>pending.set(request,{resolve,reject})); ws.send(JSON.stringify({id:request,method,params,...(sessionId?{sessionId}:{})})); try{return await timeout(p,10000,`${method} 超时`);}finally{pending.delete(request);}},close(){ws.close();}};
}
async function server(label) {
  const srv=http.createServer((req,res)=>{res.writeHead(200,{'Content-Type':'text/plain','Cache-Control':'no-store'});res.end(label);});
  await new Promise((resolve,reject)=>{srv.once('error',reject);srv.listen(0,'127.0.0.1',resolve);});
  return srv;
}
let dir, child, cdp; const servers=[];
try {
  dir=await mkdtemp(join(tmpdir(),'alaxee-installed-lab-'));
  const extension=join(dir,'fixture'), profile=join(dir,'profile'); await mkdir(extension);
  const key=generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({type:'spki',format:'der'});
  const id=[...createHash('sha256').update(key).digest().subarray(0,16)].flatMap(n=>[n>>>4,n&15]).map(n=>String.fromCharCode(97+n)).join('');
  await writeFile(join(extension,'manifest.json'),JSON.stringify({manifest_version:3,name:'Alaxee disposable lifecycle fixture',version:'1.0.0',key:key.toString('base64'),permissions:['proxy','storage']}));
  await writeFile(join(extension,'fixture.html'),'<!doctype html><title>Isolated fixture</title>');
  const origin=await server('DIRECT_FIXTURE'); servers.push(origin);
  const proxy=await server('PROXY_FIXTURE'); servers.push(proxy);
  const originPort=origin.address().port, proxyPort=proxy.address().port;
  const args=['--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-sync',
    '--host-resolver-rules=MAP installed.alaxee.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `--user-data-dir=${profile}`,'--remote-debugging-port=0','--remote-allow-origins=*','about:blank'];
  if(process.env.SMART_LAB_NO_SANDBOX==='1')args.push('--no-sandbox');
  const env={PATH:process.env.PATH??'/usr/bin:/bin',HOME:dir,LANG:'C',DISPLAY:process.env.DISPLAY,...(process.env.XAUTHORITY?{XAUTHORITY:process.env.XAUTHORITY}:{})};
  async function launch(){child=spawn(binary,args,{stdio:['ignore','ignore','pipe'],env}); cdp=await cdpConnect(child);}
  async function stop(){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await timeout(exited,10000,'临时浏览器停止超时');cdp.close();}
  async function page(url){const t=await cdp.send('Target.createTarget',{url});const s=await cdp.send('Target.attachToTarget',{targetId:t.targetId,flatten:true});return {target:t.targetId,session:s.sessionId};}
  async function evaluate(session,expression){const result=await cdp.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},session);if(result.exceptionDetails)throw new Error(`页面脚本失败：${result.exceptionDetails.text}`);return result.result?.value;}
  async function until(fn,label,ms=20000){const end=Date.now()+ms;let last;do{try{last=await fn();if(last)return last;}catch(e){if(!/execution context|Cannot find context/i.test(e.message))throw e;}await delay(150);}while(Date.now()<end);throw new Error(`${label}超时`);}
  await launch();
  const manager=await page('edge://extensions/');
  await until(()=>evaluate(manager.session,"Boolean(chrome.developerPrivate && document.readyState==='complete')"),'扩展管理页');
  await evaluate(manager.session,'chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true}).then(()=>true)');
  await until(()=>evaluate(manager.session,'chrome.developerPrivate.getProfileConfiguration().then(info=>info.inDeveloperMode && info.canLoadUnpacked)'),'开发者模式');
  // A genuine drop on this isolated management page should install an unpacked
  // fixture persistently. No --load-extension command-line flag is used.
  await evaluate(manager.session,`(()=>{globalThis.fixtureDrag=[]; globalThis.fixtureInstall=null;
    document.addEventListener('dragenter',e=>{chrome.developerPrivate.notifyDragInstallInProgress(); e.preventDefault();},true);
    document.addEventListener('dragover',e=>e.preventDefault(),true);
    document.addEventListener('drop',e=>{
      const item=e.dataTransfer?.items?.[0]; const entry=item?.webkitGetAsEntry?.();
      fixtureDrag.push({types:[...(e.dataTransfer?.types??[])],files:e.dataTransfer?.files?.length??0,kind:item?.kind??null,directory:entry?.isDirectory??null});
      if(entry?.isDirectory) {e.preventDefault();e.stopImmediatePropagation();
        chrome.developerPrivate.loadUnpacked({useDraggedPath:true,failQuietly:true,populateError:true})
          .then(result=>fixtureInstall={ok:!result,error:result?.error??null},err=>fixtureInstall={ok:false,error:String(err)});
      }
    },true);return true;})()`);
  const drag={items:[],files:[extension],dragOperationsMask:1};
  for (const type of ['dragEnter','dragOver','drop']) await cdp.send('Input.dispatchDragEvent',{type,x:200,y:200,data:drag},manager.session);
  try {
    await until(()=>evaluate(manager.session,`chrome.developerPrivate.getExtensionsInfo({includeDisabled:true}).then(items=>items.some(x=>x.id===${JSON.stringify(id)}))`),'临时扩展安装');
  } catch(error) {
    const events=await evaluate(manager.session,'({events:globalThis.fixtureDrag,install:globalThis.fixtureInstall})').catch(()=>null);
    throw new Error(`${error.message}，拖放事件=${JSON.stringify(events)}`);
  }
  await evaluate(manager.session,`chrome.developerPrivate.updateExtensionConfiguration({extensionId:${JSON.stringify(id)},incognitoAccess:true}).then(()=>true)`);
  const fixture=await page(`chrome-extension://${id}/fixture.html`);
  await until(()=>evaluate(fixture.session,"location.protocol==='chrome-extension:' && Boolean(chrome.proxy?.settings)"),'扩展测试页');
  const configured=await evaluate(fixture.session,`(async()=>{await chrome.proxy.settings.set({scope:'regular',value:{mode:'direct'}});await chrome.proxy.settings.set({scope:'incognito_persistent',value:{mode:'fixed_servers',rules:{singleProxy:{scheme:'http',host:'127.0.0.1',port:${proxyPort}}}}});const a=await chrome.proxy.settings.get({incognito:true});return {level:a.levelOfControl,specific:a.incognitoSpecific};})()`);
  if(configured?.level!=='controlled_by_this_extension'||configured.specific!==true)throw new Error('独立代理配置未生效');
  async function visit(label,incognito,extensionSession,referenceTarget){
    const url=`http://installed.alaxee.test:${originPort}/fixture?case=${label}`;let target;
    if(incognito){await evaluate(extensionSession,`chrome.windows.create({url:${JSON.stringify(url)},incognito:true,type:'popup'}).then(()=>true)`);target=await until(async()=>{const all=await cdp.send('Target.getTargets');return all.targetInfos.find(t=>t.type==='page'&&t.url===url);},'隐私页面');const regular=(await cdp.send('Target.getTargetInfo',{targetId:referenceTarget})).targetInfo;if(!target.browserContextId||!regular?.browserContextId||target.browserContextId===regular.browserContextId)throw new Error('隐私页面上下文未隔离');}
    else target={targetId:(await cdp.send('Target.createTarget',{url})).targetId};
    try{const session=(await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;return await until(()=>evaluate(session,"document.readyState==='complete' && ['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(document.body?.innerText) ? document.body.innerText : null"),'测试请求');}finally{await cdp.send('Target.closeTarget',{targetId:target.targetId}).catch(()=>{});}
  }
  const before={normal:await visit('before-normal',false,fixture.session,fixture.target),private:await visit('before-private',true,fixture.session,fixture.target)};
  if(before.normal!=='DIRECT_FIXTURE'||before.private!=='PROXY_FIXTURE')throw new Error(`重启前测试请求不符：${JSON.stringify(before)}`);
  await stop(); await launch();
  const afterPage=await page(`chrome-extension://${id}/fixture.html`);
  await until(()=>evaluate(afterPage.session,"location.protocol==='chrome-extension:' && Boolean(chrome.proxy?.settings)"),'重启后扩展测试页');
  const state=await evaluate(afterPage.session,"(async()=>{const r=await chrome.proxy.settings.get({incognito:false});const p=await chrome.proxy.settings.get({incognito:true});return {normal:{level:r.levelOfControl,mode:r.value?.mode},private:{level:p.levelOfControl,mode:p.value?.mode,specific:p.incognitoSpecific}}})()");
  const after={normal:await visit('after-normal',false,afterPage.session,afterPage.target),private:await visit('after-private',true,afterPage.session,afterPage.target)};
  console.log(`隔离 Edge 管理页安装对照：临时解压扩展通过管理页拖放安装，不使用 --load-extension。重启前=${JSON.stringify(before)}；重启后配置=${JSON.stringify(state)}，请求=${JSON.stringify(after)}。只使用本机合成请求，非商店扩展或用户配置。`);
} catch(error){console.error(`隔离管理页安装对照未完成：${error.message}`);process.exitCode=1;}
finally {cdp?.close();if(child?.pid&&child.exitCode===null&&child.signalCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await timeout(exited,3000,'停止超时').catch(()=>child.kill('SIGKILL'));}for(const s of servers){s.closeAllConnections();await new Promise(resolve=>s.close(resolve));}if(dir)await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200}).catch(()=>{});}
