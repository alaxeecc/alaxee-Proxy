import test from 'node:test';
import assert from 'node:assert/strict';
import {mountSmartBetaPanel} from '../src/smart-beta-ui.js';

class Element {
  constructor(tag){this.tagName=tag;this.children=[];this.attributes={};this.events={};this.hidden=false;this.open=false;this.className='';this.textContent='';}
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=[...items];}
  setAttribute(name,value){this.attributes[name]=value;}
  addEventListener(name,handler){this.events[name]=handler;}
  click(){this.events.click?.();}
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
    assert.equal(setup.hidden,false);assert.equal(comparison.hidden,true);assert.equal(risk.hidden,false);
    assert.match(risk.textContent,/InPrivate/);assert.match(risk.textContent,/请求观察权限/);assert.ok(riskDetail);
    assert.equal(progress.hidden,true);assert.equal(management.open,false);
    status={status:'active',observations:1,progress:{domains:1,proxySamples:1,directSamples:0}};tick();
    assert.equal(setup.hidden,true);assert.equal(comparison.hidden,false);assert.equal(progress.hidden,false);assert.equal(progress.open,false);
    assert.equal(byText(panel,'停止试用并恢复普通设置').hidden,false);
    assert.match(comparison.children[1].textContent,/其他页面及 InPrivate/);
    byText(panel,'停止试用并恢复普通设置').click();
    assert.equal(setup.hidden,false);assert.equal(comparison.hidden,true);assert.equal(progress.hidden,true);
    pagehide();
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});
