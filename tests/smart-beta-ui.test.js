import test from 'node:test';
import assert from 'node:assert/strict';
import {mountSmartBetaPanel} from '../src/smart-beta-ui.js';

class Element {
  constructor(tag){this.tagName=tag;this.children=[];this.attributes={};this.events={};this.hidden=false;this.open=false;this.checked=false;this.className='';this.textContent='';}
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=[...items];}
  setAttribute(name,value){this.attributes[name]=value;}
  addEventListener(name,handler){this.events[name]=handler;}
  click(){this.events.click?.();}
  dispatch(name){this.events[name]?.();}
}
function find(root,predicate){if(predicate(root))return root;for(const child of root.children){const result=find(child,predicate);if(result)return result;}return null;}
const byClass=(root,name)=>find(root,x=>x.className.split(' ').includes(name));
const byText=(root,text)=>find(root,x=>x.textContent===text);

test('smart panel keeps important controls visible while folding supporting detail',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  let tick, pagehide, status={status:'off'};
  try{
    globalThis.document={createElement:tag=>new Element(tag)};
    globalThis.window={addEventListener:(name,fn)=>{if(name==='pagehide')pagehide=fn;}};
    globalThis.setInterval=fn=>{tick=fn;return 1;};globalThis.clearInterval=()=>{};
    const api={runtime:{lastError:null,sendMessage:(message,done)=>{if(message.type==='SMART_BETA_STOP')status={status:'off'};done(status);}},permissions:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);
    const panel=byClass(mount,'smart-beta-panel'),setup=byClass(panel,'smart-beta-setup');
    const comparison=byClass(panel,'smart-beta-compare'),progress=byClass(panel,'smart-beta-progress'),management=byClass(panel,'smart-beta-management');
    const risk=byClass(panel,'smart-beta-risk'),riskDetail=byText(panel,'查看权限与风险详情');
    const body=byClass(panel,'panel-body');assert.ok(body.children.indexOf(progress)<body.children.indexOf(comparison),'learning is shown before optional active tests');
    const summaryState=byClass(panel,'smart-beta-summary-state');
    assert.equal(summaryState.textContent,'未开启');assert.equal(panel.tagName,'section','quick actions must not require expanding a disclosure');
    assert.equal(setup.hidden,false);assert.equal(comparison.hidden,true);assert.equal(risk.hidden,false);
    assert.match(risk.textContent,/InPrivate/);assert.match(risk.textContent,/请求观察权限/);assert.ok(riskDetail);
    assert.equal(progress.hidden,true);assert.equal(management.open,false);
    status={status:'active',observations:1,progress:{domains:1,proxySamples:1,directSamples:0}};tick();
    assert.equal(setup.hidden,true);assert.equal(comparison.hidden,false);assert.equal(progress.hidden,false);assert.equal(progress.open,false);
    assert.equal(summaryState.textContent,'试用中');
    status={status:'active',observations:1,progress:{domains:2,proxySamples:1,directSamples:0,stuckDomains:2}};tick();
    assert.match(JSON.stringify(progress.children),/默认不会仅因代理失败自动尝试直连/);
    assert.match(JSON.stringify(progress.children),/当前没有可用的代理成功样本/);
    status={status:'active',memoryFailed:true};tick();assert.equal(summaryState.textContent,'试用中 · 保存失败');
    status={status:'active',sessionFailed:true};tick();assert.equal(summaryState.textContent,'试用中 · 保存失败');
    const state=find(panel,x=>x.attributes.role==='status' && x.className==='microcopy');
    assert.match(state.textContent,/会话快照保存失败/);
    status={status:'active',observations:1,recoveryNotice:'worker-resumed'};tick();
    assert.match(state.textContent,/试用已自动恢复/);
    assert.match(state.textContent,/浏览器完全退出后不会自动恢复/);
    status={status:'recovery-required'};tick();assert.equal(summaryState.textContent,'需检查设置');
    status={};tick();assert.equal(summaryState.textContent,'状态未知');
    status={status:'active'};tick();
    assert.equal(byText(panel,'停止试用并恢复普通设置').hidden,false);
    assert.match(comparison.children[1].textContent,/其他页面及 InPrivate/);
    byText(panel,'停止试用并恢复普通设置').click();
    assert.equal(setup.hidden,false);assert.equal(comparison.hidden,true);assert.equal(progress.hidden,true);assert.equal(summaryState.textContent,'未开启');
    pagehide();
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('trial state is readable at a glance from the summary',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  let tick,status={status:'off'};
  try{
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=fn=>{tick=fn;return 1;};globalThis.clearInterval=()=>{};
    const api={runtime:{lastError:null,sendMessage:(message,done)=>{done(status);}},permissions:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);
    const panel=byClass(mount,'smart-beta-panel'),summaryState=byClass(panel,'smart-beta-summary-state');
    assert.match(summaryState.className,/\bis-off\b/,'off reads as off');
    assert.doesNotMatch(panel.className,/\bis-active\b/);
    status={status:'active'};tick();
    assert.match(summaryState.className,/\bis-active\b/,'active lights the summary in the route colour');
    assert.match(panel.className,/\bis-active\b/,'and the panel border follows');
    status={status:'recovery-required'};tick();
    assert.match(summaryState.className,/\bis-warn\b/,'problems read as warnings, not as off');
    assert.doesNotMatch(panel.className,/\bis-active\b/);
    const banner=find(panel,x=>x.id==='smart-beta-statusline');
    assert.ok(banner,'the body status line is addressable as the banner');
    assert.equal(banner.attributes['aria-live'],'polite');
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});


test('comparison locks inputs and clears stale results on edits or stop',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  let tick,complete,cancelCalls=0,status={status:'active',observations:0,progress:{}};
  try {
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=fn=>{tick=fn;return 1;};globalThis.clearInterval=()=>{};
    const api={runtime:{lastError:null,sendMessage:(message,done)=>{
      if(message.type==='SMART_BETA_COMPARE'){complete=done;return;}
      if(message.type==='SMART_BETA_COMPARE_CANCEL'){cancelCalls++;done({status:'cancelling'});return;}
      if(message.type==='SMART_BETA_STOP')status={status:'off'};done(status);
    }},permissions:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);
    const panel=byClass(mount,'smart-beta-panel'),comparison=byClass(panel,'smart-beta-compare');
    const input=find(comparison,x=>x.tagName==='textarea'),consent=find(comparison,x=>x.tagName==='input');
    const start=byText(comparison,'开始对照测试'),cancel=byText(comparison,'取消对照测试'),result=byClass(comparison,'smart-beta-compare-result');
    input.value='https://one.example/';consent.checked=true;start.click();
    assert.equal(input.disabled,true);assert.equal(consent.disabled,true);assert.equal(cancel.hidden,false);
    tick();assert.equal(input.disabled,true,'a stale status response must not unlock an active test');
    cancel.click();cancel.click();assert.equal(cancelCalls,1);tick();assert.equal(cancel.disabled,true);
    complete({status:'cancelled'});assert.equal(input.disabled,false);assert.equal(cancel.hidden,true);
    start.click();
    const stats={successes:3,medianMs:100,samples:[100,100,100],failures:0,failuresByReason:{}};
    complete({status:'completed',results:[{target:1,proxy:stats,direct:stats,recommendation:'proxy'}]});
    assert.match(JSON.stringify(result.children),/5 分钟/);
    input.value='https://another.example/';input.dispatch('input');assert.equal(result.textContent,'地址已更改，请重新对比。');
    start.click();byText(panel,'停止试用并恢复普通设置').click();
    assert.equal(consent.checked,false);complete({status:'cancelled'});
    assert.equal(result.textContent,'先开启智能试用并确保普通代理可用，再手动开始测试。');
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('one explicit click delegates permission with local saving disclosed and failure fallback off',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try {
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};
    const messages=[];let finish;
    const api={runtime:{lastError:null,sendMessage:(message,done)=>{messages.push(message);if(message.type==='SMART_BETA_REQUEST_START')finish=done;else done({status:'off'});}},permissions:{request:()=>assert.fail('popup must not own permission callback')}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);const panel=byClass(mount,'smart-beta-panel'),setup=byClass(panel,'smart-beta-setup');
    const start=byText(setup,'同意风险并开启试用'),saving=find(setup,x=>x.tagName==='input');
    assert.equal(saving.checked,false);start.click();start.click();
    const requests=messages.filter(m=>m.type==='SMART_BETA_REQUEST_START');assert.equal(requests.length,1);
    assert.deepEqual(requests[0],{type:'SMART_BETA_REQUEST_START',consent:true,directTrialConsent:true,saveLearning:false,proxyFailureTrialConsent:false});
    assert.equal(saving.disabled,true);finish({status:'permission-denied'});assert.equal(saving.disabled,false);
    const state=find(panel,x=>x.id==='smart-beta-statusline');assert.match(state.textContent,/未获得权限/);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('starting keeps chosen saving option fixed until the worker finishes',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try{
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};
    let startDone,startMessage,status={status:'off'};
    const api={runtime:{lastError:null,sendMessage:(m,done)=>{if(m.type==='SMART_BETA_REQUEST_START'){startMessage=m;startDone=done;}else done(status);}},permissions:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);const panel=byClass(mount,'smart-beta-panel'),setup=byClass(panel,'smart-beta-setup');
    const start=byText(setup,'同意风险并开启试用'),saving=find(setup,x=>x.tagName==='input'),state=find(panel,x=>x.id==='smart-beta-statusline');
    assert.equal(start.attributes['aria-describedby'],'smart-beta-risk');saving.checked=true;start.click();
    assert.match(state.textContent,/正在请求权限/);assert.equal(saving.disabled,true);assert.equal(startMessage.saveLearning,true);
    status={status:'active',observations:0};startDone({status:'started'});assert.equal(saving.disabled,false);assert.match(state.textContent,/试用已开启/);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('a failed start surfaces the recovery-required state despite an earlier notice',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try {
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};
    let status={status:'off'};
    const api={runtime:{lastError:null,sendMessage:(message,done)=>{
      if(message.type==='SMART_BETA_REQUEST_START'){status={status:'recovery-required'};done({status:'failed'});} else done(status);
    }},permissions:{request:(_p,done)=>done(true)}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);
    const panel=byClass(mount,'smart-beta-panel');byText(panel,'同意风险并开启试用').click();
    const state=find(panel,x=>x.attributes.role==='status' && x.className==='microcopy');
    assert.match(state.textContent,/状态不确定/);
    assert.equal(byClass(panel,'smart-beta-summary-state').textContent,'需检查设置');
    assert.equal(byText(panel,'停止试用并恢复普通设置').hidden,false);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('the apply button submits the displayed comparison identifier',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try {
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};
    let applied;const stats={successes:3,medianMs:100,samples:[100,100,100],failures:0};
    const api={runtime:{lastError:null,sendMessage:(message,done)=>{
      if(message.type==='SMART_BETA_COMPARE')done({status:'completed',comparisonId:'report-123',results:[
        {target:1,proxy:stats,direct:stats,recommendation:'proxy',manualRule:true},
        {target:2,proxy:stats,direct:stats,recommendation:'direct'}
      ]});
      else if(message.type==='SMART_BETA_APPLY_COMPARISON'){applied=message;done({status:'applied'});}
      else done({status:'active'});
    }},permissions:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);const panel=byClass(mount,'smart-beta-panel');
    const compare=byClass(panel,'smart-beta-compare');find(compare,x=>x.tagName==='textarea').value='https://locked.example/\nhttps://site.example/';
    assert.ok(find(compare,x=>x.textContent.includes('暂时忽略手动白名单和黑名单')));
    find(compare,x=>x.tagName==='input').checked=true;byText(compare,'开始对照测试').click();
    const locked=byClass(compare,'smart-beta-result-card');
    assert.ok(find(locked,x=>x.textContent.includes('不能应用建议')));
    assert.equal(find(locked,x=>x.tagName==='button'),null);
    byText(compare,'应用直连建议').click();
    assert.deepEqual(applied,{type:'SMART_BETA_APPLY_COMPARISON',target:2,comparisonId:'report-123',consent:true});
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('failure-trial risk option is opt-in at start and switchable while running',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  let tick,status={status:'off'};const messages=[];
  try {
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=fn=>{tick=fn;return 1;};globalThis.clearInterval=()=>{};
    const api={runtime:{lastError:null,sendMessage:(message,done)=>{
      messages.push(message);
      if(message.type==='SMART_BETA_REQUEST_START')done({status:'started'});
      else if(message.type==='SMART_BETA_FAILURE_TRIAL_CONSENT')done({status:'set',proxyFailureTrialConsent:message.enabled===true});
      else done(status);
    }},permissions:{request:(perms,granted)=>granted(true)}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);const panel=byClass(mount,'smart-beta-panel');
    const setup=byClass(panel,'smart-beta-setup'),management=byClass(panel,'smart-beta-management');
    // The start-time checkbox and its warning are present and default unchecked.
    assert.match(JSON.stringify(setup.children),/代理失败时允许直连试验（风险）/);
    assert.match(JSON.stringify(setup.children),/可能绕过代理暴露真实地址/);
    const setupRow=find(setup,x=>x.tagName==='label' && x.children.some(c=>c.textContent==='可选：代理失败时允许直连试验（风险）'));
    const setupConsent=setupRow.children[0];assert.equal(setupConsent.checked,false);
    // The mid-session toggle stays hidden until the beta runs.
    const toggleRow=find(management,x=>x.tagName==='label' && x.children.some(c=>c.textContent==='代理失败时允许直连试验（风险）'));
    const failureToggle=toggleRow.children[0];assert.equal(failureToggle.hidden,true);
    // Starting with the checkbox on passes the consent along.
    setupConsent.checked=true;byText(panel,'同意风险并开启试用').click();
    assert.ok(messages.some(m=>m.type==='SMART_BETA_REQUEST_START' && m.proxyFailureTrialConsent===true));
    // Running: the toggle shows the current flag and switching it is a message.
    status={status:'active',observations:1,progress:{},proxyFailureTrialConsent:false};tick();
    assert.equal(failureToggle.hidden,false);assert.equal(failureToggle.checked,false);
    failureToggle.checked=true;failureToggle.dispatch('change');
    assert.ok(messages.some(m=>m.type==='SMART_BETA_FAILURE_TRIAL_CONSENT' && m.enabled===true));
    assert.match(JSON.stringify(management.children),/若代理整体故障，大量网站都可能被尝试直连/);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});


test('recovery offers explicit saved proxy reapplication and warns of takeover',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try {
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    let tick,status={status:'recovery-required'}, messages=[];
    globalThis.setInterval=fn=>{tick=fn;return 1;};globalThis.clearInterval=()=>{};
    const api={runtime:{lastError:null,sendMessage:(message,done)=>{messages.push(message);if(message.type==='SMART_BETA_REAPPLY_NORMAL'){status={status:'off'};done({status:'applied'});}else done(status);}},permissions:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);
    const button=byText(mount,'重新应用已保存的普通代理');
    assert.equal(button.hidden,false);assert.equal(button.disabled,false);
    assert.ok(find(mount,x=>x.textContent.includes('可能覆盖其他扩展或系统')));
    button.click();assert.ok(messages.some(m=>m.type==='SMART_BETA_REAPPLY_NORMAL' && m.consent===true));
    assert.equal(button.hidden,true);tick();assert.equal(button.hidden,true);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});


test('a failed explicit recovery remains visible during status refresh',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try {
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    let tick;globalThis.setInterval=fn=>{tick=fn;return 1;};globalThis.clearInterval=()=>{};
    const api={runtime:{lastError:null,sendMessage:(m,done)=>done(m.type==='SMART_BETA_REAPPLY_NORMAL'?{status:'failed'}:{status:'recovery-required'})},permissions:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);
    const state=find(mount,x=>x.attributes.role==='status' && x.className==='microcopy');
    byText(mount,'重新应用已保存的普通代理').click();
    assert.match(state.textContent,/状态不确定/);assert.match(state.textContent,/未能重新应用普通代理/);
    tick();assert.match(state.textContent,/未能重新应用普通代理/);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('quality report shows aggregate partial observations without claiming overall speed',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try {
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};
    const status={status:'active',progress:{domains:1},diagnostics:{proxySuccess:2,proxyFailure:1,directSuccess:1,directFailure:0,excludedCache:2,excludedHttp:1,excludedSize:3,excludedOther:0}};
    const mount=new Element('div');mountSmartBetaPanel(mount,{runtime:{lastError:null,sendMessage:(_m,done)=>done(status)},permissions:{}});
    const progress=byClass(mount,'smart-beta-progress');const text=JSON.stringify(progress.children);
    assert.match(text,/代理成功 2、失败 1/);assert.match(text,/大小不可用 3/);assert.match(text,/不能证明整体加速/);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('long evaluation is opt-in, session-bound and cancellable without applying a route',async()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval,setTimeout:globalThis.setTimeout,clearTimeout:globalThis.clearTimeout};
  try {
    globalThis.document={createElement:tag=>new Element(tag),documentElement:{classList:{contains:name=>name==='full-page'}}};let hide;
    globalThis.window={addEventListener:(name,fn)=>{if(name==='pagehide')hide=fn;}};
    globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};globalThis.setTimeout=()=>123;globalThis.clearTimeout=()=>{};
    const messages=[];let finish;
    const status={status:'active',evaluationEpoch:'session-a',progress:{}};
    const api={runtime:{lastError:null,sendMessage:(m,done)=>{messages.push(m);if(m.type==='SMART_BETA_EVALUATE_WINDOW'){finish=done;return;}done(status);}},permissions:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);
    const compare=byClass(mount,'smart-beta-compare');const target=find(compare,x=>x.tagName==='textarea'),consent=find(compare,x=>x.tagName==='input');
    const button=byText(compare,'开始多时段评估（约两小时）'),cancel=byText(compare,'停止多时段评估');
    target.value='https://safe.example/';button.click();assert.equal(messages.filter(m=>m.type==='SMART_BETA_EVALUATE_WINDOW').length,0);
    consent.checked=true;button.click();
    const event=messages.find(m=>m.type==='SMART_BETA_EVALUATE_WINDOW');assert.equal(typeof event.owner,'string');assert.deepEqual(event,{type:'SMART_BETA_EVALUATE_WINDOW',owner:event.owner,targets:['https://safe.example/'],consent:true,epoch:'session-a'});
    assert.equal(target.disabled,true);assert.equal(cancel.hidden,false);cancel.click();
    assert.ok(messages.some(m=>m.type==='SMART_BETA_COMPARE_CANCEL'));assert.ok(!messages.some(m=>m.type==='SMART_BETA_APPLY_COMPARISON'));
    finish({status:'completed',results:[{target:1,proxy:[100,100,100],direct:[100,100,100]}]});hide();
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('network transition cancels evaluation and never displays the single-test cancel control',async()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval,setTimeout:globalThis.setTimeout,clearTimeout:globalThis.clearTimeout};
  try {
    globalThis.document={createElement:tag=>new Element(tag),documentElement:{classList:{contains:name=>name==='full-page'}}};const events={};globalThis.window={addEventListener:(name,fn)=>{events[name]=fn;}};
    globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};globalThis.setTimeout=()=>1;globalThis.clearTimeout=()=>{};
    const messages=[];const status={status:'active',evaluationEpoch:'epoch',progress:{}};
    const api={runtime:{lastError:null,sendMessage:(m,done)=>{messages.push(m);if(m.type==='SMART_BETA_EVALUATE_WINDOW')return;done(status);}},permissions:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);const panel=byClass(mount,'smart-beta-compare');
    find(panel,x=>x.tagName==='textarea').value='https://example.com/';find(panel,x=>x.tagName==='input').checked=true;
    byText(panel,'开始多时段评估（约两小时）').click();
    assert.equal(byText(panel,'取消对照测试').hidden,true);assert.equal(byText(panel,'停止多时段评估').hidden,false);
    events.offline();assert.ok(messages.some(m=>m.type==='SMART_BETA_COMPARE_CANCEL'));
    assert.equal(byText(panel,'停止多时段评估').hidden,true);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('long evaluation is unavailable in the transient popup',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try {
    globalThis.document={createElement:tag=>new Element(tag),documentElement:{classList:{contains:()=>false}}};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};const sent=[];
    const status={status:'active',evaluationEpoch:'session',progress:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,{runtime:{lastError:null,sendMessage:(m,done)=>{sent.push(m);done(status);}},permissions:{}});
    const panel=byClass(mount,'smart-beta-compare');const button=byText(panel,'开始多时段评估（约两小时）');
    assert.equal(button.disabled,true);assert.ok(find(panel,x=>x.textContent.includes('请在完整设置页使用')));
    find(panel,x=>x.tagName==='input').checked=true;button.click();assert.ok(!sent.some(m=>m.type==='SMART_BETA_EVALUATE_WINDOW'));
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('automatic diagnosis uses learned groups and respects the failure-trial setting',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try {
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    let tick;globalThis.setInterval=fn=>{tick=fn;return 1;};globalThis.clearInterval=()=>{};
    let status={status:'active',proxyFailureTrialConsent:false,progress:{domains:14,cooldowns:6,stuckDomains:5,comparisonGroups:{total:0,directLower:0,proxyLower:0,similar:0}},diagnostics:{proxySuccess:870,proxyFailure:314,directSuccess:9,directFailure:18,excludedCache:3291,excludedHttp:27,excludedSize:1608,excludedOther:108}};
    const mount=new Element('div');mountSmartBetaPanel(mount,{runtime:{lastError:null,sendMessage:(_m,done)=>done(status)},permissions:{}});
    const progress=byClass(mount,'smart-beta-progress');let text=JSON.stringify(progress.children);
    assert.match(text,/暂时无法比较/);assert.match(text,/直连失败记录（18）多于成功记录（9）/);
    assert.match(text,/默认不会仅因代理失败自动尝试直连/);assert.doesNotMatch(text,/失败率|已经加速/);
    status={...status,proxyFailureTrialConsent:true,progress:{...status.progress,comparisonGroups:{total:3,directLower:1,proxyLower:1,similar:1}}};tick();
    text=JSON.stringify(progress.children);assert.match(text,/已允许代理失败后尝试直连/);assert.doesNotMatch(text,/无法开启直连试验/);
    assert.match(text,/已有 3 组可比较/);assert.match(text,/直连观测耗时较低 1 组/);
    assert.match(text,/不能证明整体加速/);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('optional manual test uses a disclosed public example only after explicit consent',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try {
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};const sent=[];
    const mount=new Element('div');mountSmartBetaPanel(mount,{runtime:{lastError:null,sendMessage:(m,done)=>{sent.push(m);done({status:'active',progress:{}});}},permissions:{}});
    const panel=byClass(mount,'smart-beta-compare'),input=find(panel,x=>x.tagName==='textarea');input.value='';
    assert.ok(find(panel,x=>x.textContent.includes('留空时仅测试公共地址 https://example.com/')));
    byText(panel,'开始对照测试').click();assert.ok(!sent.some(m=>m.type==='SMART_BETA_COMPARE'));
    find(panel,x=>x.tagName==='input').checked=true;byText(panel,'开始对照测试').click();
    assert.deepEqual(sent.find(m=>m.type==='SMART_BETA_COMPARE').targets,['https://example.com/']);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});


test('compact learning status reports group categories and cautions without requiring a disclosure',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  let tick,status={status:'active',progress:{resources:{failingDomains:2,slowDomains:1},comparisonGroups:{total:3,directLower:1,proxyLower:1,similar:1}},diagnostics:{directFailure:18,directSuccess:9}};
  try{
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};
    globalThis.setInterval=fn=>{tick=fn;return 1;};globalThis.clearInterval=()=>{};
    const api={runtime:{sendMessage:(_message,done)=>done(status)},permissions:{}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);
    const panel=byClass(mount,'smart-beta-panel'),compact=byClass(panel,'smart-beta-compact-progress');
    assert.equal(panel.tagName,'section');assert.equal(compact.hidden,false);
    assert.match(compact.textContent,/2 个域名连续失败，1 个域名加载慢/);
    assert.match(JSON.stringify(byClass(panel,'smart-beta-progress').children),/近 5 分钟子资源异常/);
    assert.match(compact.textContent,/直连较低 1 组，代理较低 1 组，差异不明显 1 组/);
    assert.match(compact.textContent,/直连失败记录多于成功，原因未知/);
    status={status:'active',progress:{comparisonGroups:{total:0}},diagnostics:{directFailure:1,directSuccess:0}};tick();
    assert.match(compact.textContent,/样本不足/);assert.doesNotMatch(compact.textContent,/失败记录多于成功/);
    status={status:'off'};tick();assert.equal(compact.hidden,true);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});


test('saving choice is visible, remembered and never overrides a previous opt-out while loading',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try{
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};
    let record={},readDone,status={status:'off'};const sent=[];
    const api={runtime:{lastError:null,sendMessage:(m,cb)=>{sent.push(m);cb(status);}},storage:{local:{get:(_key,cb)=>{readDone=cb;},set:(items,cb)=>{Object.assign(record,items);cb();}}}};
    const first=new Element('div');mountSmartBetaPanel(first,api);
    const setup=byClass(first,'smart-beta-setup'),row=byClass(setup,'smart-beta-memory-row'),checkbox=find(row,x=>x.tagName==='input'),button=byText(setup,'同意风险并开启试用');
    assert.equal(button.disabled,true);button.click();assert.equal(sent.filter(m=>m.type==='SMART_BETA_REQUEST_START').length,0);
    readDone({});assert.equal(checkbox.checked,false);assert.equal(button.disabled,false);
    assert.match(byClass(setup,'smart-beta-memory-warning').textContent,/本机.*不.*同步/);
    checkbox.checked=true;checkbox.dispatch('change');assert.equal(record.smartBetaSaveLearningPreference,true);
    checkbox.checked=false;checkbox.dispatch('change');assert.equal(record.smartBetaSaveLearningPreference,false);
    const second=new Element('div');mountSmartBetaPanel(second,api);const secondCheck=find(byClass(second,'smart-beta-memory-row'),x=>x.tagName==='input');
    const secondButton=byText(second,'同意风险并开启试用');assert.equal(secondButton.disabled,true);
    readDone(record);assert.equal(secondCheck.checked,false);assert.equal(secondButton.disabled,false);
    secondButton.click();assert.equal(sent.filter(m=>m.type==='SMART_BETA_REQUEST_START').at(-1).saveLearning,false);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

test('failed preference write restores prior choice and reports the error',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try{
    globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener:()=>{}};globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};
    const api={runtime:{lastError:null,sendMessage:(_m,cb)=>cb({status:'off'})},storage:{local:{get:(_k,cb)=>cb({}),set:(_v,cb)=>{api.runtime.lastError={message:'failed'};cb();api.runtime.lastError=null;}}}};
    const root=new Element('div');mountSmartBetaPanel(root,api);const checkbox=find(byClass(root,'smart-beta-memory-row'),x=>x.tagName==='input');
    checkbox.checked=true;checkbox.dispatch('change');assert.equal(checkbox.checked,false);
    assert.match(find(root,x=>x.id==='smart-beta-statusline').textContent,/保存选项未能记住/);
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});


test('a passive popup cannot cancel another evaluation and tracks local opt-out',()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
  try {
    globalThis.document={createElement:tag=>new Element(tag)};
    const listeners={};globalThis.window={addEventListener:(name,fn)=>{listeners[name]=fn;}};
    globalThis.setInterval=()=>1;globalThis.clearInterval=()=>{};
    let changed;const sent=[];
    const api={storage:{onChanged:{addListener(fn){changed=fn;},removeListener(){changed=null;}},local:{get(key,cb){cb({[key]:true});}}},
      runtime:{sendMessage(m,done){sent.push(m);done({status:'active',comparing:true,evaluationEpoch:'other'});}}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);
    const check=find(byClass(mount,'smart-beta-memory-row'),x=>x.tagName==='input');
    assert.equal(check.checked,true);
    changed({smartBetaSaveLearningPreference:{newValue:false}},'local');
    assert.equal(check.checked,false);
    listeners.pagehide();
    assert.equal(changed,null);
    assert.ok(!sent.some(m=>m.type==='SMART_BETA_COMPARE_CANCEL'));
  } finally {Object.assign(globalThis,saved);}
});

test('completed multi-window results are invalidated by changing address or session',async()=>{
  const saved={document:globalThis.document,window:globalThis.window,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval,setTimeout:globalThis.setTimeout,clearTimeout:globalThis.clearTimeout};
  const clock=Object.getOwnPropertyDescriptor(globalThis,'performance');
  try {
    let at=5000,runNext,refresh,epoch='initial';
    Object.defineProperty(globalThis,'performance',{value:{now:()=>at},configurable:true});
    globalThis.document={createElement:tag=>new Element(tag),documentElement:{classList:{contains:()=>true}}};
    globalThis.window={addEventListener:()=>{}};globalThis.setInterval=fn=>{refresh=fn;return 1;};globalThis.clearInterval=()=>{};
    globalThis.setTimeout=fn=>{runNext=fn;return 1;};globalThis.clearTimeout=()=>{};
    const api={runtime:{sendMessage(m,done){if(m.type==='SMART_BETA_EVALUATE_WINDOW')return done({status:'completed',results:[{target:1,proxy:[600,600,600],direct:[100,100,100]}]});done({status:'active',evaluationEpoch:epoch});}}};
    const mount=new Element('div');mountSmartBetaPanel(mount,api);
    const panel=byClass(mount,'smart-beta-compare'),input=find(panel,x=>x.tagName==='textarea');
    const result=byText(panel,'尚未开始多时段评估。');
    for(const reason of ['input','session']) {
      input.value='https://one.example/';find(panel,x=>x.tagName==='input').checked=true;
      byText(panel,'开始多时段评估（约两小时）').click();
      await new Promise(resolve=>setImmediate(resolve));
      for(let i=0;i<4;i++) {at+=1800000;runNext();await new Promise(resolve=>setImmediate(resolve));}
      assert.match(result.textContent,/地址 1/);
      if(reason==='input'){input.value='https://two.example/';input.dispatch('input');}else{epoch='replacement';refresh();}
      assert.doesNotMatch(result.textContent,/地址 1/);
    }
  } finally {Object.assign(globalThis,saved);Object.defineProperty(globalThis,'performance',clock);}
});
