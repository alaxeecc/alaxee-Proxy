#!/usr/bin/env node
/** Disposable headed Edge capability probe. No product code or network requests.
 * Run with ALAXEE_PERMISSION_GESTURE_LAB=1, DISPLAY, Node 22+ and an Edge path.
 * Answers whether a click's user activation reaches an MV3 worker's synchronous
 * permissions.request, and whether its result survives the caller page closing.
 */
import {spawn,spawnSync} from 'node:child_process';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';

const binary=process.argv[2];
if(process.env.ALAXEE_PERMISSION_GESTURE_LAB!=='1' || !binary || !process.env.DISPLAY || typeof WebSocket!=='function'){
  console.error('仅允许在隔离显示环境和临时浏览器配置中运行');process.exit(2);
}
const root=resolve(import.meta.dirname,'..'),wait=ms=>new Promise(r=>setTimeout(r,ms));
const timeout=(p,ms,label)=>{let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label)),ms);})]).finally(()=>clearTimeout(timer));};
let dir,child,ws;
try {
  dir=await mkdtemp(join(tmpdir(),'alaxee-permission-gesture-'));
  const key=generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({type:'spki',format:'der'});
  const id=[...createHash('sha256').update(key).digest().subarray(0,16)].flatMap(n=>[n>>>4,n&15]).map(n=>String.fromCharCode(97+n)).join('');
  await writeFile(join(dir,'manifest.json'),JSON.stringify({manifest_version:3,name:'Disposable permission gesture control',version:'1.0',key:key.toString('base64'),permissions:['storage'],optional_permissions:['webRequest'],optional_host_permissions:['https://probe.example/*'],action:{default_popup:'popup.html'},background:{service_worker:'worker.js'}}));
  await writeFile(join(dir,'worker.js'),`chrome.runtime.onMessage.addListener((m,s,reply)=>{if(m?.type!=='probe')return;try{chrome.permissions.request({permissions:['webRequest'],origins:['https://probe.example/*']},ok=>{const error=chrome.runtime.lastError?.message??null;chrome.storage.session.set({outcome:{ok,error}}).then(()=>reply({ok,error}));});}catch(e){chrome.storage.session.set({outcome:{ok:false,error:String(e)}}).then(()=>reply({ok:false}));}return true;});`);
  await writeFile(join(dir,'page.html'),'<!doctype html><button id="probe">Request</button><script src="page.js"></script>');
  await writeFile(join(dir,'popup.html'),'<!doctype html><button id="probe">Request</button><script src="page.js"></script>');
  await writeFile(join(dir,'page.js'),`document.querySelector('#probe').addEventListener('click',()=>chrome.runtime.sendMessage({type:'probe'},()=>void chrome.runtime.lastError));`);
  const args=['--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',`--user-data-dir=${join(dir,'profile')}`,`--disable-extensions-except=${dir}`,`--load-extension=${dir}`,'--remote-debugging-port=0','--remote-allow-origins=*','about:blank'];
  if(process.env.SMART_LAB_NO_SANDBOX==='1')args.push('--no-sandbox');
  child=spawn(binary,args,{detached:true,stdio:['ignore','ignore','pipe'],env:{PATH:process.env.PATH??'/usr/bin:/bin',HOME:dir,LANG:'C',DISPLAY:process.env.DISPLAY,...(process.env.XAUTHORITY?{XAUTHORITY:process.env.XAUTHORITY}:{})}});
  const url=await timeout(new Promise((resolve,reject)=>{let logs='';child.stderr.on('data',d=>{logs+=d;const m=/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/.exec(logs);if(m)resolve(m[1]);});child.once('error',reject);child.once('exit',()=>reject(new Error('临时浏览器退出 '+logs.slice(-500))));}),60000,'浏览器启动超时');
  ws=new WebSocket(url);await timeout(new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});}),10000,'CDP 连接超时');
  let seq=0;const pending=new Map();ws.addEventListener('message',event=>{const m=JSON.parse(String(event.data)),p=pending.get(m.id);if(!p)return;pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);});
  async function send(method,params={},sessionId){const id=++seq;const promise=new Promise((resolve,reject)=>pending.set(id,{resolve,reject}));ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));try{return await timeout(promise,10000,method+' 超时');}finally{pending.delete(id);}}
  async function page(){const t=await send('Target.createTarget',{url:`chrome-extension://${id}/page.html`});const a=await send('Target.attachToTarget',{targetId:t.targetId,flatten:true});return {target:t.targetId,session:a.sessionId};}
  async function evalIn(p,expression,gesture=false){const r=await send('Runtime.evaluate',{expression,awaitPromise:true,userGesture:gesture,returnByValue:true},p.session);if(r.exceptionDetails)throw new Error('隔离页异常 '+r.exceptionDetails.text);return r.result?.value;}
  async function until(fn,label){const end=Date.now()+20000;while(Date.now()<end){try{const x=await fn();if(x)return x;}catch(e){if(!/execution context|Cannot find context/i.test(e.message))throw e;}await wait(100);}throw new Error(label+'超时');}
  function keypress(key){const r=spawnSync('python3',[join(root,'scripts/fixture-keypress.py'),key],{encoding:'utf8',timeout:5000,env:{...process.env,ALAXEE_LAB_HOST_UI:'1'}});if(r.status!==0)throw new Error('隔离权限提示按键失败');}
  const observer=await page();await until(()=>evalIn(observer,"Boolean(chrome.storage?.session)"),'观察页');
  async function run(closeCaller,keys){
    await evalIn(observer,"chrome.storage.session.remove('outcome')");const caller=await page();
    await until(()=>evalIn(caller,"Boolean(document.querySelector('#probe') && chrome.runtime?.sendMessage)"),'请求页');
    await send('Target.activateTarget',{targetId:caller.target});
    await evalIn(caller,"document.querySelector('#probe').click(); true",true);
    await wait(1000);
    if(closeCaller)await send('Target.closeTarget',{targetId:caller.target});
    for(const key of keys){keypress(key);await wait(150);}
    const result=await until(()=>evalIn(observer,"chrome.storage.session.get('outcome').then(x=>x.outcome ?? null)"),'授权结果');
    if(!closeCaller)await send('Target.closeTarget',{targetId:caller.target});
    return result;
  }
  console.log('阶段：扩展页面发起后台权限请求，拒绝授权');
  const rejected=await run(false,['Escape']);
  console.log('拒绝结果：'+JSON.stringify(rejected));
  if(rejected.ok!==false || rejected.error)throw new Error('拒绝权限未可靠返回：'+JSON.stringify(rejected));
  console.log('阶段：关闭请求页后同意授权');
  const granted=await run(true,['Tab','Return']);
  console.log('关闭请求页结果：'+JSON.stringify(granted));
  if(granted.ok!==true || granted.error)throw new Error('关闭请求页后未可靠授权：'+JSON.stringify(granted));
  const actual=await evalIn(observer,"chrome.permissions.contains({permissions:['webRequest'],origins:['https://probe.example/*']})");
  if(actual!==true)throw new Error('浏览器未授予预期权限');
  // Also exercise the actual extension action popup, not only a tab closed by
  // CDP. The browser decides whether its permission UI dismisses the popup.
  console.log('阶段：真实扩展弹窗后台授权');
  const removed=await evalIn(observer,"chrome.permissions.remove({permissions:['webRequest'],origins:['https://probe.example/*']})");
  if(removed!==true)throw new Error('无法重置隔离权限');
  await evalIn(observer,"chrome.storage.session.remove('outcome')");
  await send('Target.activateTarget',{targetId:observer.target});
  await evalIn(observer,"chrome.action.openPopup().then(()=>true)",true);
  const target=await until(async()=>{const all=await send('Target.getTargets');return all.targetInfos.find(t=>t.url===`chrome-extension://${id}/popup.html`);},'真实扩展弹窗');
  const attached=await send('Target.attachToTarget',{targetId:target.targetId,flatten:true});const popup={target:target.targetId,session:attached.sessionId};
  await until(()=>evalIn(popup,"Boolean(document.querySelector('#probe'))"),'弹窗按钮');
  await evalIn(popup,"document.querySelector('#probe').click(); true",true);
  await wait(1000);keypress('Tab');await wait(150);keypress('Return');
  const popupResult=await until(()=>evalIn(observer,"chrome.storage.session.get('outcome').then(x=>x.outcome ?? null)"),'弹窗授权结果');
  console.log('真实弹窗结果：'+JSON.stringify(popupResult));
  if(popupResult.ok!==true || popupResult.error)throw new Error('真实扩展弹窗未可靠授权：'+JSON.stringify(popupResult));
  if(!await evalIn(observer,"chrome.permissions.contains({permissions:['webRequest'],origins:['https://probe.example/*']})"))throw new Error('弹窗授权后浏览器未授予权限');
  console.log('隔离能力验证通过：拒绝不授权；请求页关闭后后台仍能收到授权；真实扩展弹窗可完成后台授权。');
} catch(error) {
  console.error('探测失败：'+(error?.stack??String(error)));process.exitCode=1;
} finally {
  try{ws?.close();}catch{}
  if(child){
    try{process.kill(-child.pid,'SIGTERM');}catch{}
    if(child.exitCode===null)await Promise.race([new Promise(r=>child.once('exit',r)),wait(5000)]);
    try{process.kill(-child.pid,'SIGKILL');}catch{}
  }
  if(dir)try{await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch(error){console.error('临时目录清理失败：'+error.message);process.exitCode=1;}
}
