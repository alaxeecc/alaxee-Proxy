#!/usr/bin/env node
/** Disposable, headed Edge beta UI test. Node 22+, Xvfb and a local browser.
 * Only a generated extension copy, temporary profile and loopback servers are
 * used. The copied manifest keeps the product's optional permissions intact.
 */
import {spawn,spawnSync} from 'node:child_process';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {resolveRuntimeFiles} from './runtime-files.mjs';
import {buildChromeProxyConfig} from '../src/core.js';
import {oracle} from './smart-beta-validation.mjs';
import {replayHoldouts} from './smart-beta-holdout-replay.mjs';

const binary=process.argv[2];
if(process.env.ALAXEE_PRODUCT_BETA_LAB!=='1' || !binary || !process.env.DISPLAY || typeof WebSocket!=='function') {console.error('仅供隔离有头浏览器试用版测试使用');process.exit(2);}
const root=resolve(import.meta.dirname,'..');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const timeout=(promise,ms,label)=>{let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label)),ms);})]).finally(()=>clearTimeout(timer));};
async function connect(child){
  let logs='';
  const url=await timeout(new Promise((resolve,reject)=>{child.stderr.on('data',data=>{logs=(logs+data).slice(-8000);const match=/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/.exec(logs);if(match)resolve(match[1]);});child.once('error',reject);child.once('exit',()=>reject(new Error('临时浏览器退出 '+logs.slice(-500))));}),60000,'浏览器启动超时');
  const ws=new WebSocket(url);await timeout(new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});}),20000,'CDP 连接超时');
  const pending=new Map();let n=0;ws.addEventListener('message',event=>{const value=JSON.parse(String(event.data));const entry=pending.get(value.id);if(!entry)return;pending.delete(value.id);if(value.error)entry.reject(new Error(value.error.message));else entry.resolve(value.result);});
  return {async send(method,params={},sessionId){const id=++n;const promise=new Promise((resolve,reject)=>pending.set(id,{resolve,reject}));ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));try{return await timeout(promise,10000,`${method} 超时`);}finally{pending.delete(id);}},close(){ws.close();}};
}
async function server(label){const srv=http.createServer((req,res)=>{const body=label;setTimeout(()=>{if(!res.destroyed){res.writeHead(label==='DIRECT_FIXTURE' && req.url.startsWith('/failure')?503:200,{'Content-Type':'text/plain','Content-Length':String(body.length),'Cache-Control':'no-store'});res.end(body);}},label==='PROXY_FIXTURE'?200:30);});await new Promise((resolve,reject)=>{srv.once('error',reject);srv.listen(0,'127.0.0.1',resolve);});return srv;}
let dir,child,cdp;const servers=[];
try {
  dir=await mkdtemp(join(tmpdir(),'alaxee-product-beta-'));const extension=join(dir,'extension'),profile=join(dir,'profile');
  const runtime=await resolveRuntimeFiles(root);if(runtime.missing.length || runtime.bareImports.length)throw new Error('扩展文件不完整');
  // Synthetic replay helper is added only to this disposable test copy.
  await mkdir(join(extension,'scripts'),{recursive:true});await copyFile(join(root,'scripts/smart-beta-checkpoint-lab.mjs'),join(extension,'scripts/smart-beta-checkpoint-lab.mjs'));
  await copyFile(join(root,'scripts/smart-beta-revision-lab.mjs'),join(extension,'scripts/smart-beta-revision-lab.mjs'));
  for(const file of runtime.files){const dest=join(extension,file);await mkdir(dirname(dest),{recursive:true});await copyFile(join(root,file),dest);}
  const key=generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({type:'spki',format:'der'});
  const id=[...createHash('sha256').update(key).digest().subarray(0,16)].flatMap(n=>[n>>>4,n&15]).map(n=>String.fromCharCode(97+n)).join('');
  const manifest=JSON.parse(await readFile(join(extension,'manifest.json'),'utf8'));manifest.key=key.toString('base64');
  if(manifest.permissions.includes('webRequest') || !manifest.optional_permissions.includes('webRequest') || !manifest.optional_host_permissions.includes('<all_urls>'))throw new Error('试用版权限清单不符');
  await writeFile(join(extension,'manifest.json'),JSON.stringify(manifest));
  await writeFile(join(extension,'fixture.html'),'<!doctype html><title>isolated fixture</title>');
  // A second, disposable extension performs the same enable/disable operation
  // as the extension management UI. It has no proxy or host permissions and is
  // never packaged with the product.
  const manager=join(dir,'manager');await mkdir(manager,{recursive:true});
  const managerKey=generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({type:'spki',format:'der'});
  const managerId=[...createHash('sha256').update(managerKey).digest().subarray(0,16)].flatMap(n=>[n>>>4,n&15]).map(n=>String.fromCharCode(97+n)).join('');
  await writeFile(join(manager,'manifest.json'),JSON.stringify({manifest_version:3,name:'Disposable extension lifecycle controller',version:'1.0',key:managerKey.toString('base64'),permissions:['management']}));
  await writeFile(join(manager,'fixture.html'),'<!doctype html><title>temporary lifecycle controller</title>');

  const origin=await server('DIRECT_FIXTURE');servers.push(origin);const proxy=await server('PROXY_FIXTURE');servers.push(proxy);
  const proxySourcePorts=new Set();const comparisonRoutes=[],learnRoutes=[],matrixRoutes=[],applyRoutes=[];let slowRequests=0;
  const tls=https.createServer({cert:await readFile(join(root,'tests/fixtures/smart-routing/lab-cert.pem')),key:await readFile(join(root,'tests/fixtures/smart-routing/lab-key.pem'))},(req,res)=>{
    const route=proxySourcePorts.has(req.socket.remotePort)?'proxy':'direct';
    if(['probe.example','probe2.example'].includes(req.headers.host))comparisonRoutes.push(route);
    if(req.headers.host==='probe.example' && req.url.startsWith('/verify-apply'))applyRoutes.push(route);
    if(req.headers.host==='learn.example')learnRoutes.push(route);
    if(['learn.example','fastproxy.example','equal.example'].includes(req.headers.host))matrixRoutes.push({host:req.headers.host,route,path:req.url});
    if(req.headers.host==='slow.example')slowRequests++;
    const body='COMPARISON_FIXTURE';
    setTimeout(()=>{if(!res.destroyed){res.writeHead(200,{'Content-Type':'text/plain','Content-Length':String(body.length),'Cache-Control':'no-store'});res.end(body);}},req.headers.host==='slow.example'?5000:req.headers.host==='learn.example' && route==='proxy'?230:req.headers.host==='fastproxy.example' && route==='direct'?230:req.headers.host==='equal.example'?30:10);
  });await new Promise((resolve,reject)=>{tls.once('error',reject);tls.listen(0,'127.0.0.1',resolve);});servers.push(tls);
  proxy.on('connect',(_req,client,head)=>{const upstream=net.connect(tls.address().port,'127.0.0.1',()=>{proxySourcePorts.add(upstream.localPort);client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);upstream.pipe(client);client.pipe(upstream);});upstream.on('error',()=>client.destroy());client.on('error',()=>upstream.destroy());});
  // Comparison fixtures must remain outside manual rules: applying a displayed
  // recommendation is intentionally blocked for manually locked domains.
  const settings={mode:'proxy',scheme:'http',host:'127.0.0.1',port:String(proxy.address().port),localBypass:true,whitelist:[],blacklist:[{host:'locked.example',includeSubdomains:false}]};
  const config=buildChromeProxyConfig(settings);
  const args=['--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-sync',
    `--host-resolver-rules=MAP route.alaxee.test 127.0.0.1, MAP failure.alaxee.test 127.0.0.1, MAP probe.example 127.0.0.1:${tls.address().port}, MAP probe2.example 127.0.0.1:${tls.address().port}, MAP locked.example 127.0.0.1:${tls.address().port}, MAP learn.example 127.0.0.1:${tls.address().port}, MAP fastproxy.example 127.0.0.1:${tls.address().port}, MAP equal.example 127.0.0.1:${tls.address().port}, MAP slow.example 127.0.0.1:${tls.address().port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`, '--ignore-certificate-errors',`--user-data-dir=${profile}`,
    `--disable-extensions-except=${extension},${manager}`,`--load-extension=${extension},${manager}`,'--remote-debugging-port=0','--remote-allow-origins=*','about:blank'];
  if(process.env.SMART_LAB_NO_SANDBOX==='1')args.push('--no-sandbox');
  const env={PATH:process.env.PATH??'/usr/bin:/bin',HOME:dir,LANG:'C',DISPLAY:process.env.DISPLAY,
    ...(process.env.XAUTHORITY?{XAUTHORITY:process.env.XAUTHORITY}:{}),...(process.env.DBUS_SESSION_BUS_ADDRESS?{DBUS_SESSION_BUS_ADDRESS:process.env.DBUS_SESSION_BUS_ADDRESS}:{})};
  async function launch(){child=spawn(binary,args,{stdio:['ignore','ignore','pipe'],env});cdp=await connect(child);}
  async function stop(){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await timeout(exited,10000,'浏览器停止超时');cdp.close();}
  async function page(url){const target=await cdp.send('Target.createTarget',{url});const attached=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:true});return {target:target.targetId,session:attached.sessionId};}
  async function evaluate(session,expression,gesture=false){const result=await cdp.send('Runtime.evaluate',{expression,awaitPromise:true,userGesture:gesture,returnByValue:true},session);if(result.exceptionDetails)throw new Error(`页面脚本异常：${result.exceptionDetails.text}`);return result.result?.value;}
  async function until(fn,label,ms=20000){const end=Date.now()+ms;let value;do{try{value=await fn();if(value)return value;}catch(error){if(!/execution context|Cannot find context/i.test(error.message))throw error;}await wait(100);}while(Date.now()<end);throw new Error(`${label}超时`);}
  async function openFixture(){const fixture=await page(`chrome-extension://${id}/fixture.html`);await until(()=>evaluate(fixture.session,"Boolean(chrome.proxy?.settings && chrome.storage?.local)"),'扩展测试页');return fixture;}
  async function prepare(fixture){const ok=await evaluate(fixture.session,`(async()=>{await chrome.storage.local.set({settings:${JSON.stringify(settings)}});await chrome.proxy.settings.set({value:${JSON.stringify(config)},scope:'regular'});return true;})()`);if(ok!==true)throw new Error('测试代理准备失败');}
  async function openPanel(resumed=false){const panel=await page(`chrome-extension://${id}/src/popup.html?full=1`);await until(()=>evaluate(panel.session,resumed?"document.querySelector('.smart-beta-panel [role=status]') && document.querySelector('.smart-beta-panel .backup-actions button')":"document.querySelector('.smart-beta-setup input') && document.querySelector('.smart-beta-setup button')?.disabled===false"),'试用面板');return panel;}
  async function enable(panel,needsPrompt,saveLearning=false){
    await cdp.send('Target.activateTarget',{targetId:panel.target});
    await evaluate(panel.session,`(()=>{const p=document.querySelector('.smart-beta-panel');p.open=true;const memory=p.querySelector('.smart-beta-setup input');if(memory.checked!==${saveLearning})memory.click();return true})()`,true);
    await until(()=>evaluate(panel.session,"(()=>{const p=document.querySelector('.smart-beta-setup');return !p.querySelector('input')?.disabled && !p.querySelector('button')?.disabled})()"),'保存选项写入');
    await evaluate(panel.session,"document.querySelector('.smart-beta-setup button').click();true",true);
    if(needsPrompt){await wait(1000);for(const key of ['Tab','Return']){const action=spawnSync('python3',[join(root,'scripts/fixture-keypress.py'),key],{encoding:'utf8',timeout:5000,env:{...process.env,ALAXEE_LAB_HOST_UI:'1'}});if(action.status!==0)throw new Error('隔离权限提示失败');await wait(150);}}
    try {await until(()=>evaluate(panel.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'}).then(s=>s.status==='active')"),'试用版开启');}
    catch(error){const details=await evaluate(panel.session,"(async()=>({status:await chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'}),proxy:await chrome.proxy.settings.get({incognito:false}),notice:document.querySelector('.smart-beta-panel [role=status]')?.textContent}))()").catch(()=>null);throw new Error(`${error.message}; detail=${JSON.stringify(details)}`);}
    await until(()=>evaluate(panel.session,"(()=>{const p=document.querySelector('.smart-beta-panel');return p.querySelector('.smart-beta-setup')?.hidden===true && p.querySelector('.smart-beta-compare')?.hidden===false && p.querySelector('.smart-beta-progress')?.hidden===false})()"),'精简面板状态');}

  async function rejectPermission(panel,fixture){
    const visible=await evaluate(panel.session,"(()=>{const p=document.querySelector('.smart-beta-panel');p.open=true;const i=p.querySelector('.smart-beta-setup input'),c=i.nextElementSibling;if(!c?.classList.contains('custom-check')||c.getBoundingClientRect().width<10)return false;i.focus();if(document.activeElement!==i)return false;if(i.checked)return false;i.click();return i.checked && getComputedStyle(c,'::after').content.includes('✓')})()");
    if(visible!==true)throw new Error('保存选项默认值、显示或键盘聚焦异常');
    await until(()=>evaluate(panel.session,"document.querySelector('.smart-beta-setup button')?.disabled===false"),'保存选项写入');
    await cdp.send('Target.activateTarget',{targetId:panel.target});
    await evaluate(panel.session,"(()=>{const p=document.querySelector('.smart-beta-panel');p.open=true;p.querySelector('.smart-beta-setup button').click();return true})()",true);
    await wait(1000);
    const action=spawnSync('python3',[join(root,'scripts/fixture-keypress.py'),'Escape'],{encoding:'utf8',timeout:5000,env:{...process.env,ALAXEE_LAB_HOST_UI:'1'}});
    if(action.status!==0)throw new Error('拒绝权限提示失败');
    await until(()=>evaluate(panel.session,"document.querySelector('.smart-beta-setup button')?.disabled===false"),'拒绝权限后的面板');
    const checked=await evaluate(fixture.session,`(async()=>{const granted=await chrome.permissions.contains({permissions:['webRequest'],origins:['<all_urls>']});const s=await chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'});const p=await chrome.proxy.settings.get({incognito:false});return !granted && s.status==='off' && p.value?.pacScript?.data===${JSON.stringify(config.pacScript.data)};})()`);
    if(checked!==true)throw new Error('拒绝权限后试用未保持关闭或原配置改变');
  }
  // Exercise the real action popup. The worker must finish starting even if
  // the popup is closed before the permission dialog is accepted.
  async function enableFromClosedPopup(fixture){
    await cdp.send('Target.activateTarget',{targetId:fixture.target});
    await evaluate(fixture.session,"chrome.action.openPopup().then(()=>true)",true);
    const target=await until(async()=>{const all=await cdp.send('Target.getTargets');return all.targetInfos.find(t=>t.url===`chrome-extension://${id}/src/popup.html`);},'真实扩展弹窗');
    const attached=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:true});const popup={target:target.targetId,session:attached.sessionId};
    await until(()=>evaluate(popup.session,"document.querySelector('.smart-beta-setup button')?.disabled===false"),'弹窗开启按钮');
    await evaluate(popup.session,"document.querySelector('.smart-beta-setup button').click();true",true);
    await wait(1000);
    const all=await cdp.send('Target.getTargets');
    if(all.targetInfos.some(t=>t.targetId===popup.target))await cdp.send('Target.closeTarget',{targetId:popup.target});
    for(const key of ['Tab','Return']){const action=spawnSync('python3',[join(root,'scripts/fixture-keypress.py'),key],{encoding:'utf8',timeout:5000,env:{...process.env,ALAXEE_LAB_HOST_UI:'1'}});if(action.status!==0)throw new Error('隔离权限提示失败');await wait(150);}
    await until(()=>evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'}).then(s=>s.status==='active')"),'弹窗关闭后的自动开启',30000);
    console.log('真实扩展弹窗关闭后，允许权限自动开启智能分流');
  }
  // Use the real full settings surface tied to the synthetic site's tab. This
  // verifies the controller, background API and displayed card together.
  async function verifySmartSiteCard(fixture,expected){
    const tabId=await until(()=>evaluate(fixture.session,"chrome.tabs.query({}).then(t=>t.find(x=>x.url?.startsWith('http://route.alaxee.test:'))?.id ?? null)"),'合成网站标签');
    const inspected=await page(`chrome-extension://${id}/src/popup.html?full=1&sourceTabId=${tabId}`);
    try{
      const desired=expected==='direct'?'智能 · 配置直连':'智能 · 配置代理';
      const card=await until(()=>evaluate(inspected.session,`(()=>{const host=document.querySelector('#currentHost')?.textContent,pill=document.querySelector('#siteRoutePill')?.textContent;if(host!=='route.alaxee.test' || pill!==${JSON.stringify(desired)})return null;const parent=document.querySelector('#overviewView');return {pill,route:document.querySelector('#currentRoute').textContent,hint:document.querySelector('#siteHint').textContent,disabled:document.querySelector('#addCurrentDirectButton').disabled && document.querySelector('#addCurrentProxyButton').disabled,order:[...parent.children].map(x=>x.id||x.className)};})()`),'智能模式当前网站状态');
      if(!card.route.includes('实际出口可能不同') || !card.hint.includes('手动白名单和黑名单仍优先') || !card.disabled || card.order.slice(0,4).join(',')!=='site-panel,smartBetaMount,mode-panel,overview-side')throw new Error('当前网站卡片状态不符 '+JSON.stringify(card));
      const background=await evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_CURRENT_ROUTE',host:'route.alaxee.test'})");
      if(background?.route!==expected)throw new Error('智能路线与配置不符 '+JSON.stringify(background));
      console.log('隔离网站卡片：'+desired+'，已说明实际出口；试用中禁用规则编辑且手动规则仍优先。');
    }finally{await cdp.send('Target.closeTarget',{targetId:inspected.target}).catch(()=>{});}
  }
  async function samplePhase(fixture,panel,expectTrial){const target=await page(`http://route.alaxee.test:${origin.address().port}/sample`);try{await until(()=>evaluate(target.session,"document.readyState==='complete' && location.hostname==='route.alaxee.test'"),'合成页面');const outputs=[];
    for(let i=0;i<3;i++){outputs.push(await evaluate(target.session,`fetch('/sample?n=${i}',{cache:'no-store'}).then(r=>r.text())`));await wait(350);}
    await wait(1200);
    const direct=await evaluate(fixture.session,"chrome.proxy.settings.get({incognito:false}).then(s=>s.value?.pacScript?.data?.includes('\\\"route.alaxee.test\\\":')===true)");
    if(expectTrial){
      const display=await until(()=>evaluate(panel.session,"(()=>{const p=document.querySelector('.smart-beta-progress');return p && !p.hidden && p.textContent.includes('代理 3/3') && p.textContent.includes('1 个域名直连试验中') && p.textContent.includes('目前数据不足') ? p.textContent : ''})()"),'试验进度显示');
      if(display.includes('route.alaxee.test'))throw new Error('进度显示泄露测试域名');
    }
    await verifySmartSiteCard(fixture,expectTrial?'direct':'proxy');
    const fourth=await evaluate(target.session,"fetch('/sample?n=4',{cache:'no-store'}).then(r=>r.text())");
    if(outputs.some(x=>x!=='PROXY_FIXTURE') || !['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(fourth))throw new Error('本机样本路线未确认');
    return {outputs,fourth,direct};}finally{await cdp.send('Target.closeTarget',{targetId:target.target}).catch(()=>{});}}
  async function httpFailureTrial(fixture){
    const target=await page(`http://failure.alaxee.test:${origin.address().port}/sample`);
    try{
      await until(()=>evaluate(target.session,"document.readyState==='complete' && location.hostname==='failure.alaxee.test'"),'失败对照页面');
      for(let i=0;i<3;i++){
        const body=await evaluate(target.session,`fetch('/sample?n=${i}',{cache:'no-store'}).then(r=>r.text())`);
        if(body!=='PROXY_FIXTURE')throw new Error('失败对照代理样本错误');
        await wait(350);
      }
      await until(()=>evaluate(fixture.session,"chrome.proxy.settings.get({incognito:false}).then(s=>s.value?.pacScript?.data?.includes('\\\"failure.alaxee.test\\\":')===true)"),'失败对照进入直连');
      const response=await evaluate(target.session,"fetch('/failure',{cache:'no-store'}).then(async r=>({status:r.status,body:await r.text()}))");
      if(response?.status!==503 || response.body!=='DIRECT_FIXTURE')throw new Error('直连 HTTP 错误对照未到达直连服务');
      await until(()=>evaluate(fixture.session,"chrome.proxy.settings.get({incognito:false}).then(s=>s.value?.pacScript?.data?.includes('\\\"failure.alaxee.test\\\":')===false)"),'HTTP 错误后退出直连试验');
      const next=await evaluate(target.session,"fetch('/sample?after=1',{cache:'no-store'}).then(r=>r.text())");
      if(next!=='PROXY_FIXTURE')throw new Error('HTTP 错误后未回代理');
    }finally{await cdp.send('Target.closeTarget',{targetId:target.target}).catch(()=>{});}
  }
  async function stopPanel(panel,fixture){await evaluate(panel.session,"(()=>{document.querySelector('.smart-beta-panel .panel-body > .backup-actions > button').click();return true})()",true);
    await until(()=>evaluate(fixture.session,`(async()=>{const s=await chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'});const p=await chrome.proxy.settings.get({incognito:false});return s.status==='off' && p.levelOfControl==='controlled_by_this_extension' && p.value?.pacScript?.data===${JSON.stringify(config.pacScript.data)} && p.value.pacScript.mandatory===true;})()`),'停止恢复');}
  await launch();let fixture=await openFixture();await prepare(fixture);let panel=await openPanel();await rejectPermission(panel,fixture);await cdp.send('Target.closeTarget',{targetId:panel.target});await enableFromClosedPopup(fixture);panel=await openPanel(true);
  const granted=await evaluate(fixture.session,"chrome.permissions.contains({permissions:['webRequest'],origins:['<all_urls>']})");if(granted!==true)throw new Error('首次可选权限未授予');
  // A worker restart is not the same as disabling the extension. Keep the
  // product's own manifest unchanged and exercise a real browser-level toggle.
  const controller=await page(`chrome-extension://${managerId}/fixture.html`);
  await until(()=>evaluate(controller.session,"Boolean(chrome.management?.setEnabled)"),'临时生命周期控制器');
  await evaluate(controller.session,`chrome.management.setEnabled(${JSON.stringify(id)},false)`,true);
  await until(()=>evaluate(controller.session,`chrome.management.get(${JSON.stringify(id)}).then(x=>x.enabled===false)`),'扩展禁用');
  await evaluate(controller.session,`chrome.management.setEnabled(${JSON.stringify(id)},true)`,true);
  await until(()=>evaluate(controller.session,`chrome.management.get(${JSON.stringify(id)}).then(x=>x.enabled===true)`),'扩展重新启用');
  fixture=await openFixture();
  let lifecycle=await until(()=>evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'}).then(s=>['off','active','recovery-required'].includes(s.status)?s.status:null)"),'重新启用后的试用状态');
  // Even when recovery is blocked, startup must not silently apply the saved
  // normal proxy over an unknown value. The user-facing button is an explicit
  // takeover; after it succeeds, the normal baseline must match exactly.
  panel=await page(`chrome-extension://${id}/src/popup.html?full=1`);
  await until(()=>evaluate(panel.session,"Boolean(document.querySelector('.smart-beta-panel'))"),'重新启用后的面板');
  if(lifecycle==='off') {
    await until(()=>evaluate(panel.session,"document.querySelector('.smart-beta-setup button')?.disabled===false"),'重新启用后的开启按钮');
    await evaluate(panel.session,"document.querySelector('.smart-beta-setup button').click()",true);
    lifecycle=await until(()=>evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'}).then(s=>['active','recovery-required'].includes(s.status)?s.status:null)"),'重新开启试用');
  }
  if(lifecycle==='recovery-required') {
    await until(()=>evaluate(panel.session,"[...document.querySelectorAll('.smart-beta-panel button')].some(b=>b.textContent==='重新应用已保存的普通代理' && !b.disabled && !b.hidden)"),'恢复按钮');
    const clicked=await evaluate(panel.session,`(()=>{const p=document.querySelector('.smart-beta-panel');p.open=true;const b=[...p.querySelectorAll('button')].find(x=>x.textContent==='重新应用已保存的普通代理');if(!b || b.disabled || b.hidden)return false;b.click();return true})()`,true);
    if(!clicked)throw new Error('恢复操作不可用');
    await until(()=>evaluate(fixture.session,`(async()=>{const s=await chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'});const p=await chrome.proxy.settings.get({incognito:false});return s.status==='off' && p.levelOfControl==='controlled_by_this_extension' && p.value?.pacScript?.data===${JSON.stringify(config.pacScript.data)};})()`),'主动恢复已保存的普通代理');
    await enable(panel,false);
  }
  if(await evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'}).then(s=>s.status)")!=='active')throw new Error('禁用后重新启用无法开启智能分流');
  console.log(`扩展禁用/启用隔离测试：重新启用状态=${lifecycle}；智能分流可开启`);
  // The exploratory evaluation window uses the same guarded proxy writer, but
  // must not produce an applicable recommendation or feed learning. Only the
  // loopback fixture is contacted, and the previous smart PAC must be restored.
  const evalCheck=await evaluate(fixture.session,`(async()=>{
    const before=await chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'});
    const proxyBefore=await chrome.proxy.settings.get({incognito:false});
    const result=await chrome.runtime.sendMessage({type:'SMART_BETA_EVALUATE_WINDOW',targets:['https://probe.example/'],consent:true,epoch:before.evaluationEpoch});
    const after=await chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'});
    const proxyAfter=await chrome.proxy.settings.get({incognito:false});
    return {result,before:before.observations,after:after.observations,restored:JSON.stringify(proxyBefore.value)===JSON.stringify(proxyAfter.value),control:proxyAfter.levelOfControl};
  })()`);
  if(evalCheck?.result?.status!=='completed' || evalCheck.result.comparisonId!==undefined || evalCheck.result.results?.[0]?.proxy?.length!==3 || evalCheck.result.results?.[0]?.direct?.length!==3 || evalCheck.before!==evalCheck.after || !evalCheck.restored || evalCheck.control!=='controlled_by_this_extension')throw new Error('独立评估窗口未隔离或未恢复：'+JSON.stringify(evalCheck));
  comparisonRoutes.length=0;
  console.log('独立评估窗口：无路由建议、未进入学习、原智能配置已恢复。');
  const before=await samplePhase(fixture,panel,false);await stopPanel(panel,fixture);await stop();
  await launch();fixture=await openFixture();
  if(await evaluate(fixture.session,"chrome.permissions.contains({permissions:['webRequest'],origins:['<all_urls>']})")!==true)throw new Error('重启后可选权限未保留');
  await prepare(fixture);
  // Predefined independent route measurements before enabling learning. These
  // use temporary global proxy settings only in this disposable profile. The
  // production observer is off; no holdout request enters its training set.
  const matrixHosts=['learn.example','fastproxy.example','equal.example'];
  const matrixPages={},holdouts={};
  for(const host of matrixHosts){matrixPages[host]=await page(`https://${host}/`);await until(()=>evaluate(matrixPages[host].session,`document.readyState==='complete' && location.hostname===${JSON.stringify(host)}`),'对照页面');holdouts[host]={proxy:[],direct:[]};}
  for(let i=0;i<8;i++)for(const route of (i%2?['direct','proxy']:['proxy','direct'])){
    await evaluate(fixture.session,`chrome.proxy.settings.set({scope:'regular',value:${JSON.stringify(route==='direct'?{mode:'direct'}:config)}})`);
    for(const host of matrixHosts){
      const prior=matrixRoutes.length;
      const result=await evaluate(matrixPages[host].session,`(async()=>{const t=performance.now();try{const r=await fetch('/holdout?i=${i}',{cache:'no-store'});await r.arrayBuffer();return {success:r.ok,ms:performance.now()-t};}catch{return {success:false,ms:performance.now()-t};}})()`);
      const observed=matrixRoutes.slice(prior).filter(x=>x.host===host&&x.path.startsWith('/holdout'));
      if(observed.length!==1||observed[0].route!==route)throw new Error('独立对照实际路径不符 '+JSON.stringify({host,route,observed}));
      holdouts[host][route].push(result);
    }
  }
  await evaluate(fixture.session,`chrome.proxy.settings.set({scope:'regular',value:${JSON.stringify(config)}})`);
  panel=await openPanel();await enable(panel,false,true);const after=await samplePhase(fixture,panel,true);
  if(after.direct!==true || after.fourth!=='DIRECT_FIXTURE')throw new Error(`重启后实际可选权限未完成试验：${JSON.stringify(after)}`);
  // Stopping and reopening is the user's common workflow: learning must
  // survive, while the previous direct decision must not be blindly revived.
  await stopPanel(panel,fixture);
  await enable(panel,false,true);
  const reopened=await evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'})");
  if(reopened?.memoryEnabled!==true || reopened?.memoryLoaded<1 || reopened?.progress?.proxySamples<3)throw new Error('停止再开启未恢复学习样本 '+JSON.stringify(reopened));
  console.log('停止并重新开启后已载入本机学习样本，旧直连决定不会直接恢复。');
  await httpFailureTrial(fixture);
  const compare=await evaluate(panel.session,`(async()=>{
    const p=document.querySelector('.smart-beta-compare');p.querySelector('textarea').value='https://probe.example/\\nhttps://probe2.example/';
    p.querySelector('input').click();p.querySelector('button').click();
    return true;
  })()`,true);
  if(compare!==true)throw new Error('对照面板未启动');
  const report=await until(()=>evaluate(panel.session,"document.querySelector('.smart-beta-compare-result')?.textContent.includes('地址 2：') && document.querySelector('.smart-beta-compare-result')?.textContent"),'对照测试完成',45000);
  if(!report.includes('代理 3/3 成功') || !report.includes('直连 3/3 成功'))throw new Error('对照请求未全部成功: '+report);
  const routeCounts={proxy:comparisonRoutes.filter(x=>x==='proxy').length,direct:comparisonRoutes.filter(x=>x==='direct').length};
  if(routeCounts.proxy!==6 || routeCounts.direct!==6)throw new Error('隔离测试实际路线不符 '+JSON.stringify(routeCounts));
  // Explicitly apply the first displayed recommendation through the real UI,
  // then verify the next request's route at the instrumented HTTPS server.
  const chosen=await evaluate(panel.session,"(()=>{const c=document.querySelector('.smart-beta-result-card');const b=c?.querySelector('button');if(!b)return null;const route=b.textContent.includes('直连')?'direct':'proxy';b.click();return route})()",true);
  if(!['proxy','direct'].includes(chosen))throw new Error('未显示应用建议按钮');
  await until(()=>evaluate(panel.session,"document.querySelector('.smart-beta-result-card [role=status]')?.textContent.includes('已应用')"),'应用建议');
  const beforeApplyRequest=applyRoutes.length;
  const verifyPage=await page('https://probe.example/verify-apply');
  try {await until(()=>applyRoutes.length>beforeApplyRequest,'应用后请求');
    const actual=applyRoutes.slice(beforeApplyRequest);
    if(actual.some(route=>route!==chosen))throw new Error('应用后请求路径不符 '+JSON.stringify({chosen,actual}));
  } finally {await cdp.send('Target.closeTarget',{targetId:verifyPage.target}).catch(()=>{});}
  console.log('隔离 Edge：应用建议后，HTTPS 服务端确认请求路径为 '+chosen+'。');
  // Check the runtime guard independently of the UI with a valid, fresh result.
  const locked=await evaluate(fixture.session,`(async()=>{
    const send=message=>chrome.runtime.sendMessage(message);
    const report=await send({type:'SMART_BETA_COMPARE',targets:['https://locked.example/'],consent:true});
    const row=report?.results?.[0];
    if(report?.status!=='completed' || !row?.manualRule || row.proxy.successes!==3 || row.direct.successes!==3)return {report};
    const outcome=await send({type:'SMART_BETA_APPLY_COMPARISON',target:1,comparisonId:report.comparisonId,consent:true});
    const current=await send({type:'SMART_BETA_CURRENT_ROUTE',host:'locked.example'});
    return {status:outcome?.status,route:current?.route};
  })()`);
  if(locked?.status!=='unavailable' || locked.route!=='proxy')throw new Error('手动锁定域名保护异常 '+JSON.stringify(locked));
  console.log('隔离 Edge：黑名单域名拒绝应用建议，仍配置为代理。');
  await cdp.send('Target.activateTarget',{targetId:panel.target});
  // Real production policy timing: three independent direct trials, with its
  // full one-minute minimum between trials, followed by the actual UI compare.
  const learned=matrixPages['learn.example'];
  let learnedReport,phase='load',matrixResults=[];
  try {
    async function learnFetch(host,n){const result=await evaluate(matrixPages[host].session,`fetch('/training?n=${n}',{cache:'no-store'}).then(r=>r.text())`);if(result!=='COMPARISON_FIXTURE')throw new Error('学习请求失败');await wait(400);}
    async function inPac(host,expected){await until(()=>evaluate(fixture.session,`chrome.proxy.settings.get({incognito:false}).then(s=>s.value?.pacScript?.data?.includes(${JSON.stringify(String.fromCharCode(34)+host+String.fromCharCode(34)+':')})===${expected})`),'学习 PAC 更新 '+host,20000);}
    phase='three-proxy-samples';for(const host of matrixHosts)for(let i=0;i<3;i++)await learnFetch(host,i);
    // In-flight requests can be conservatively discarded when another host
    // changes the global PAC. Feed a few additional proxy requests if needed.
    async function ensureTrial(host){
      for(let i=0;i<5;i++){
        const active=await evaluate(fixture.session,`chrome.proxy.settings.get({incognito:false}).then(s=>s.value?.pacScript?.data?.includes(${JSON.stringify(String.fromCharCode(34)+host+String.fromCharCode(34)+':')})===true)`);
        if(active)return;
        await learnFetch(host,100+i);
      }
      await inPac(host,true);
    }
    for(const host of matrixHosts){phase=`first-direct-${host}`;await ensureTrial(host);await learnFetch(host,3);await inPac(host,false);}
    for(let trial=1;trial<3;trial++){
      phase=`interval-${trial}`;
      for(let i=0;i<6;i++){await wait(10000);await evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'})");}
      await wait(1000);
      for(const host of matrixHosts){phase=`trial-${trial}-${host}`;await learnFetch(host,3+trial*2);await ensureTrial(host);await learnFetch(host,4+trial*2);if(trial<2)await inPac(host,false);}
    }
    await until(()=>evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'}).then(s=>s.status==='active')"),'学习后试用状态');
    for(const host of matrixHosts){
      const choice=await evaluate(fixture.session,`chrome.proxy.settings.get({incognito:false}).then(s=>s.value?.pacScript?.data?.includes(${JSON.stringify(String.fromCharCode(34)+host+String.fromCharCode(34)+':')})?'direct':'proxy')`);
      const truth=oracle(holdouts[host].proxy,holdouts[host].direct);
      const grade=['direct','proxy'].includes(truth.preference)?(truth.preference===choice?'consistent':'inconsistent'):'unresolved';
      const training=matrixRoutes.filter(x=>x.host===host&&x.path.startsWith('/training'));
      matrixResults.push({host,choice,grade,truth,training:training.reduce((a,x)=>(a[x.route]++,a),{proxy:0,direct:0}),holdout:holdouts[host]});
    }
    // Freeze all decisions before sending verification requests; subsequent
    // requests can themselves update the policy. Record endpoint observations
    // rather than treating a PAC entry as proof of an actual route.
    for(const item of matrixResults){
      const prior=matrixRoutes.length;
      const success=await evaluate(matrixPages[item.host].session,"fetch('/verify-choice',{cache:'no-store'}).then(r=>r.ok,()=>false)");
      await wait(400);
      const seen=matrixRoutes.slice(prior).filter(x=>x.host===item.host && x.path.startsWith('/verify-choice'));
      item.actualChoiceRequest={success,route:seen.length===1?seen[0].route:'unconfirmed',serverHits:seen.length};
      if(item.actualChoiceRequest.route!==item.choice)item.grade='unresolved-route';
    }
    // Controlled off-policy replay of the *actual ordinary PAC* versus frozen
    // policy choices, using the earlier independent fixture holdouts. Requests
    // and choices are verified above, but this is not a live or causal estimate.
    const ordinaryRoute=new Function(`${config.pacScript.data}\nreturn FindProxyForURL`)();
    const replayRecords=matrixResults.map(item=>{
      const plan=ordinaryRoute(`https://${item.host}/`,item.host);
      const baselineRoute=plan==='DIRECT'?'direct':/^(PROXY|SOCKS|SOCKS5) /.test(plan)?'proxy':null;
      return {baselineRoute,smartRoute:item.choice,observedSmartRoute:item.actualChoiceRequest.route,holdout:item.holdout};
    });
    const replay=replayHoldouts(replayRecords);
    console.log('EDGE_BASELINE_REPLAY_V1 '+JSON.stringify({scope:'isolated fixtures; retrospective route replay, not real-world or causal',...replay}));
    if(matrixResults.find(x=>x.host==='learn.example').choice==='direct') {
    await cdp.send('Target.activateTarget',{targetId:panel.target});
    await until(()=>evaluate(panel.session,"document.querySelector('.smart-beta-progress')?.textContent.includes('暂定直连')"),'暂定直连显示');
    const prior=learnRoutes.length;
    await evaluate(panel.session,"(()=>{const p=document.querySelector('.smart-beta-compare');p.querySelector('textarea').value='https://learn.example/';p.querySelector('button').click();return true})()",true);
    learnedReport=await until(()=>evaluate(panel.session,"(()=>{const t=document.querySelector('.smart-beta-compare-result')?.textContent;return t?.includes('地址 1：')?t:''})()"),'已学习域名对照',45000);
    if(!learnedReport.includes('代理 3/3 成功')||!learnedReport.includes('直连 3/3 成功'))throw new Error('学习后对照未成功 '+learnedReport);
    const routes=learnRoutes.slice(prior),p=routes.filter(x=>x==='proxy').length,d=routes.filter(x=>x==='direct').length;
    if(p!==3||d!==3)throw new Error('学习后对照实际路线不符 '+JSON.stringify({p,d}));
    if(!learnedReport.includes('建议使用直连'))throw new Error('直连更快但建议不符 '+learnedReport);
    } else {learnedReport='策略未选择直连，未进行依赖直连的面板对照；独立测量结果如 EDGE_MATRIX_V1 所示。';}
  } catch(error){const state=await evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'})").catch(()=>null);throw new Error(`${error.message}; phase=${phase}; state=${JSON.stringify(state)}; lastRoutes=${JSON.stringify(matrixRoutes.slice(-12))}`);}
  finally {for(const p of Object.values(matrixPages))await cdp.send('Target.closeTarget',{targetId:p.target}).catch(()=>{});}
  console.log('EDGE_MATRIX_V1 '+JSON.stringify(matrixResults));
  // Cancel a live comparison while a controlled response is still delayed.
  const smartPac=await evaluate(fixture.session,"chrome.proxy.settings.get({incognito:false}).then(s=>s.value.pacScript.data)");
  await evaluate(panel.session,"(()=>{const p=document.querySelector('.smart-beta-compare');p.querySelector('textarea').value='https://slow.example/';p.querySelector('button').click();return true})()",true);
  await until(()=>slowRequests>=1,'慢响应请求启动');
  await evaluate(panel.session,"(()=>{document.querySelectorAll('.smart-beta-compare button')[1].click();return true})()",true);
  await until(()=>evaluate(panel.session,"document.querySelector('.smart-beta-compare-result')?.textContent.includes('测试已取消')"),'取消完成');
  const restored=await evaluate(fixture.session,`(async()=>{const p=await chrome.proxy.settings.get({incognito:false});const s=await chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'});return p.value?.pacScript?.data===${JSON.stringify(smartPac)} && s.status==='active' && s.comparing===false;})()`);
  if(restored!==true)throw new Error('取消对照后智能配置未恢复');
  // Start a second slow comparison through the product runtime, then force a
  // worker stop *during* its request. The panel is closed first so pagehide's
  // ordinary cancellation does not turn this into a cancellation-only test.
  await cdp.send('Target.closeTarget',{targetId:panel.target});await wait(500);
  await evaluate(fixture.session,"(()=>{void chrome.runtime.sendMessage({type:'SMART_BETA_COMPARE',targets:['https://slow.example/'],consent:true}).catch(()=>{});return true})()");
  await until(()=>slowRequests>=2,'后台停止对照的慢请求启动');
  // Store only a hard-coded synthetic checkpoint from the fixture page; it is
  // not the product's learning data and cannot enable or alter proxy settings.
  await evaluate(fixture.session,`(async()=>{const m=await import('./scripts/smart-beta-checkpoint-lab.mjs');const t=Date.now();const host='fixture.example.test';
    const s=(at,route='proxy',durationMs=500)=>({kind:'sample',host,at,route,result:'success',bytes:1024,durationMs});
    const checkpoint=m.createFixtureCheckpoint([s(t-4),s(t-3),s(t-2),{kind:'trial',host,at:t-1},s(t,'direct',100)],t);
    const r=await import('./scripts/smart-beta-revision-lab.mjs');const journal=r.createSyntheticJournal();const record=r.publishSyntheticCheckpoint(journal,checkpoint);
    await chrome.storage.session.set({fixtureCheckpoint:checkpoint,fixtureRevisionJournal:journal,fixtureRevisionRecord:record});return true;})()`);
  await cdp.send('ServiceWorker.enable',{},fixture.session);
  let workerStopped=false;const stopUntil=Date.now()+10000;
  do {
    await cdp.send('ServiceWorker.stopAllWorkers',{},fixture.session);await wait(150);
    workerStopped=!(await cdp.send('Target.getTargets')).targetInfos.some(t=>t.type==='service_worker' && t.url===`chrome-extension://${id}/background.js`);
  } while(!workerStopped && Date.now()<stopUntil);
  if(!workerStopped)throw new Error('无法确认产品后台已停止');
  // This baseline has no direct fallback. After wake manual rules survive but
  // learned direct decisions do not, so the fresh PAC must match it exactly.
  const wake=await evaluate(fixture.session,`(async()=>{
    const s=await chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'});
    const p=await chrome.proxy.settings.get({incognito:false});
    const {smartBetaSessionJournal:j,smartBetaSession:snap}=await chrome.storage.session.get(['smartBetaSessionJournal','smartBetaSession']);
    const matches=v=>v?.mode==='pac_script' && v.pacScript?.mandatory===true && v.pacScript.data===${JSON.stringify(config.pacScript.data)};
    return {s,resumed:p.levelOfControl==='controlled_by_this_extension' && matches(p.value),
      journalActive:j?.pending===null && matches(j.baseline) && matches(j.expected),sessionKept:snap?.state==='active'};
  })()`);
  if(wake?.s?.status!=='active'||wake.s.recoveryNotice!=='worker-resumed'||wake.s.comparing!==false||wake.resumed!==true||wake.journalActive!==true||wake.sessionKept!==true)throw new Error('后台唤醒自动恢复未确认 '+JSON.stringify(wake));
  const checkpoint=await evaluate(fixture.session,"(async()=>{const m=await import('./scripts/smart-beta-checkpoint-lab.mjs');const {fixtureCheckpoint}=await chrome.storage.session.get('fixtureCheckpoint');return m.restoreFixtureCheckpoint(fixtureCheckpoint,Date.now())})()");
  if(checkpoint?.routes?.[0]?.route!=='proxy'||checkpoint.progress.proxySamples!==3||checkpoint.progress.directSamples!==1)throw new Error('合成会话样本回放失败');
  const cautious=await evaluate(fixture.session,`(async()=>{const m=await import('./scripts/smart-beta-checkpoint-lab.mjs');const {fixtureCheckpoint}=await chrome.storage.session.get('fixtureCheckpoint');
    const baseline={mode:'pac_script',pacScript:{data:'fixture-proxy',mandatory:true}};
    const options={checkpoint:fixtureCheckpoint,now:Date.now(),baseline,journal:{pending:null,sequence:1,expected:baseline},
      proxyState:{levelOfControl:'controlled_by_this_extension',value:baseline},checks:{consent:true,permissions:true,settingsUnchanged:true,eventCoverageConfirmed:true,networkContinuityConfirmed:true,sequence:1}};
    const result=m.restoreProxyOnlyFixture(options);let rejected=false;try{m.restoreProxyOnlyFixture({...options,checks:{...options.checks,eventCoverageConfirmed:false}});}catch{rejected=true;}return {result,rejected};})()`);
  if(cautious?.result?.routes?.[0]?.route!=='proxy'||cautious.result.progress.proxySamples!==3||cautious.result.progress.directSamples!==0||cautious.result.freshProxyRequired!==true||!cautious.rejected)throw new Error('仅代理侧合成恢复未满足保守条件');
  const revision=await evaluate(fixture.session,`(async()=>{const r=await import('./scripts/smart-beta-revision-lab.mjs');const saved=await chrome.storage.session.get(['fixtureRevisionJournal','fixtureRevisionRecord']);
    const old=saved.fixtureRevisionRecord;let j=saved.fixtureRevisionJournal;const checks={consent:true,permissions:true,settingsUnchanged:true,eventsComplete:true,networkUnchanged:true};
    j=r.beginSyntheticWrite(j,r.syntheticConfig('fixture-direct'));await chrome.storage.session.set({fixtureRevisionJournal:j});let pendingRejected=false;
    try{r.inspectSyntheticRecovery({journal:j,record:old,proxyState:{levelOfControl:'controlled_by_this_extension',value:j.expected},now:Date.now(),checks});}catch{pendingRejected=true;}
    j=r.commitSyntheticWrite(j);j=r.commitSyntheticWrite(r.beginSyntheticWrite(j,r.syntheticConfig('fixture-proxy')));await chrome.storage.session.set({fixtureRevisionJournal:j});
    let abaRejected=false;try{r.inspectSyntheticRecovery({journal:j,record:old,proxyState:{levelOfControl:'controlled_by_this_extension',value:j.expected},now:Date.now(),checks});}catch{abaRejected=true;}
    return {pendingRejected,abaRejected,revision:j.revision};})()`);
  if(revision?.pendingRejected!==true||revision?.abaRejected!==true||revision.revision!==2)throw new Error('合成版本与中断标记未拒绝旧快照');
  panel=await openPanel(true);
  await until(()=>evaluate(panel.session,"document.querySelector('.smart-beta-panel [role=status]')?.textContent.includes('后台重新启动')"),'后台恢复提示');
  const savedBefore=await evaluate(fixture.session,"chrome.storage.local.get('smartBetaLocalLearning').then(r=>r.smartBetaLocalLearning)");
  if(!savedBefore?.learning?.domains?.length)throw new Error('真实产品本机学习数据未保存');
  // The trial resumes itself from the session snapshot; no re-enable is needed.
  const loaded=await evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'})");
  if(loaded?.status!=='active'||loaded?.memoryEnabled!==true||loaded?.memoryLoaded<1)throw new Error('后台唤醒后未载入会话学习数据 '+JSON.stringify(loaded));
  await stopPanel(panel,fixture);
  await stop();await launch();fixture=await openFixture();
  const survived=await evaluate(fixture.session,"chrome.storage.session.get('fixtureCheckpoint').then(r=>Object.hasOwn(r,'fixtureCheckpoint'))");
  if(survived!==false)throw new Error('临时浏览器重启后的合成会话状态仍存在');
  const diskSaved=await evaluate(fixture.session,"chrome.storage.local.get('smartBetaLocalLearning').then(r=>!!r.smartBetaLocalLearning?.learning?.domains?.length)");
  if(diskSaved!==true)throw new Error('临时浏览器重启后的本机学习数据未保留');
  // This fixture sets its baseline directly, outside the product's ordinary
  // mode UI. Edge resets that temporary proxy setting to system on relaunch;
  // restore the identical fixture baseline before exercising a fresh start.
  await prepare(fixture);
  panel=await openPanel();
  const preference=await evaluate(panel.session,"document.querySelector('.smart-beta-memory-row input')?.checked");
  if(preference!==true)throw new Error('浏览器重启后未记住本机保存选项');
  await enable(panel,false,true);
  const afterBrowserRestart=await evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'})");
  if(afterBrowserRestart?.memoryEnabled!==true || afterBrowserRestart?.memoryLoaded<1)throw new Error('浏览器重启后未恢复本机学习数据 '+JSON.stringify(afterBrowserRestart));
  await stopPanel(panel,fixture);await cdp.send('Target.closeTarget',{targetId:panel.target});
  console.log('浏览器重启后保留本机保存选项，重新开启时载入学习样本。');
  // Dead proxy end-to-end: with the endpoint gone every proxied request fails,
  // the panel surfaces the stuck-domain count, and only the explicitly enabled
  // risk option lets the real browser recover through measured direct trials
  // and settle into a direct decision from failure evidence.
  panel=await openPanel();
  // The writer only starts when the browser proxy already equals the baseline:
  // write the dead endpoint into both the settings and the live proxy config.
  const deadSettings={...settings,port:'1'};
  const deadConfig=buildChromeProxyConfig(deadSettings);
  await evaluate(fixture.session,`(async()=>{await chrome.storage.local.set({settings:${JSON.stringify(deadSettings)}});await chrome.proxy.settings.set({value:${JSON.stringify(deadConfig)},scope:'regular'});return true})()`);
  await enable(panel,false);
  const probe=await page(`http://127.0.0.1:${origin.address().port}/sample`);
  await until(()=>evaluate(probe.session,"document.readyState==='complete' && location.hostname==='127.0.0.1'"),'回环探测页');
  const stuckUrl=`http://route.alaxee.test:${origin.address().port}/sample`;
  // A dead proxy can make Chromium retry the connection for longer than one
  // evaluate; race each probe and treat a stall as the expected failure.
  const attempt=n=>evaluate(probe.session,`Promise.race([fetch(${JSON.stringify(`${stuckUrl}?n=${n}`)},{mode:'no-cors',cache:'no-store'}).then(()=>'LOADED',()=> 'FAILED'),new Promise(r=>setTimeout(()=>r('FAILED'),8000))])`);
  for(let i=1;i<=3;i++)if(await attempt(i)!=='FAILED')throw new Error('代理下线后请求未失败');
  await until(()=>evaluate(panel.session,"document.querySelector('.smart-beta-progress')?.textContent.includes('当前没有可用的代理成功样本')"),'卡死域名提示',30000);
  const routeInPac=()=>evaluate(fixture.session,`chrome.proxy.settings.get({incognito:false}).then(s=>s.value?.pacScript?.data?.includes(${JSON.stringify('"route.alaxee.test":')})===true)`);
  await evaluate(panel.session,"(()=>{document.querySelector('.smart-beta-management input').click();return true})()",true);
  await until(()=>evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'}).then(s=>s.proxyFailureTrialConsent===true)"),'风险选项生效');
  for(let trial=1;trial<=3;trial++){
    if(trial>1){for(let i=0;i<7;i++){await wait(10000);await evaluate(fixture.session,"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'})");}}
    if(await attempt(10+trial)!=='FAILED')throw new Error(`第 ${trial} 次试验触发请求未走代理失败`);
    await until(routeInPac,`失败触发直连试验 ${trial}`,30000);
    if(await attempt(20+trial)!=='LOADED')throw new Error(`直连试验 ${trial} 期间页面未恢复`);
  }
  await until(()=>evaluate(panel.session,"document.querySelector('.smart-beta-progress')?.textContent.includes('暂定直连')"),'失败证据直连决定',30000);
  if(await attempt(99)!=='LOADED')throw new Error('直连决定后页面未保持');
  // Stop restores the dead baseline exactly (it is this run's journal baseline).
  await evaluate(panel.session,"(()=>{document.querySelector('.smart-beta-panel .panel-body > .backup-actions > button').click();return true})()",true);
  await until(()=>evaluate(fixture.session,`(async()=>{const s=await chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'});const p=await chrome.proxy.settings.get({incognito:false});return s.status==='off' && p.levelOfControl==='controlled_by_this_extension' && p.value?.pacScript?.data===${JSON.stringify(deadConfig.pacScript.data)};})()`),'死端点基线恢复');
  await evaluate(fixture.session,`(async()=>{await chrome.storage.local.set({settings:${JSON.stringify(settings)}});await chrome.proxy.settings.set({value:${JSON.stringify(config)},scope:'regular'});return true})()`);
  await cdp.send('Target.closeTarget',{targetId:probe.target}).catch(()=>{});
  await cdp.send('Target.closeTarget',{targetId:panel.target}).catch(()=>{});
  panel=await openPanel();
  await evaluate(panel.session,"(()=>{const p=document.querySelector('.smart-beta-panel');p.open=true;p.querySelectorAll('.smart-beta-management button')[1].click();return true})()",true);
  await until(()=>evaluate(fixture.session,"chrome.storage.local.get('smartBetaLocalLearning').then(r=>!Object.hasOwn(r,'smartBetaLocalLearning'))"),'清除已保存学习数据');
  console.log(`隔离 Edge 产品试用版可选权限对照：通过面板先拒绝再接受组合授权，拒绝时保持关闭，首次样本=${JSON.stringify(before)}；重启临时浏览器并重载解压扩展后重新开启，样本=${JSON.stringify(after)}；面板显示匿名进度；另一虚构域名直连收到 HTTP 503 后回代理；两个虚构 HTTPS 地址各 6 次对照，服务端确认直连 6 次、代理 6 次；第三个域名经真实间隔学习（期间测试页显式保持后台运行）后，面板交错对照并由服务端确认各 3 次代理与直连，耗时报告=${learnedReport}；慢请求中途取消后智能配置已恢复；强制停止对照中途的产品后台并唤醒后，试用自动恢复并延续会话学习进度、应用智能配置，面板显示后台重启与自动恢复提示；仅测试副本的合成会话快照在后台停止后可回放、临时浏览器重启后消失；模拟声明下的保守回放丢弃直连样本并拒绝未确认覆盖；模拟版本与中断标记拒绝过期快照。另通过产品面板自愿启用本机保存，后台唤醒自动恢复时载入会话快照数据；临时浏览器重启后会话快照消失、本机数据仍存在并可清除。合成检查点回放与模拟控制声明仅存在于测试副本，未接入产品。代理端点下线后请求全部失败、面板按聚合计数提示卡死域名且不自动改走直连；显式开启风险选项后，真实浏览器经失败证据直连试验恢复访问，三次试验后形成持续直连决定。只访问虚构域名和本机服务，不证明商店版、隐私安全或真实路线归因。`);
} catch(error){console.error(`隔离 Edge 产品试用版可选权限对照未完成：${error.message}`);process.exitCode=1;}
finally {cdp?.close();if(child?.pid && child.exitCode===null && child.signalCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await timeout(exited,3000,'停止超时').catch(()=>child.kill('SIGKILL'));}for(const s of servers){s.closeAllConnections();await new Promise(resolve=>s.close(resolve));}if(dir)await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200}).catch(()=>{});}
