/** Opt-in beta controls. The panel deliberately uses the system font. */
export function mountSmartBetaPanel(mount, api=chrome, onStatusChange=()=>{}) {
  if (!mount) return;
  const make=(tag,text,className)=>{const el=document.createElement(tag);if(text)el.textContent=text;if(className)el.className=className;return el;};
  const panel=make('details',null,'smart-beta-panel');
  const summary=make('summary','智能分流（试用）','section-heading compact-heading panel-summary');
  const body=make('div',null,'panel-body');
  const warning=make('div',null,'sync-privacy');
  warning.append(make('strong','试用功能：开启前请确认风险'));
  for(const text of [
    '试用需要先开启并验证普通代理模式。智能模式初始将非本机网站交给代理，并忽略普通白名单、黑名单及代理失败后直连选项，因此原本可访问的网站可能超时。直连试验也可能暴露真实网络地址；系统 VPN 或 TUN 仍可能接管。',
    '同域名的所有请求都可能受影响，包括登录、支付和 POST；InPrivate 窗口也可能直连。不能保证故障或撤权后立即回退，也不能保证实际路线归因。',
    '需要可选的网站访问和请求观察权限。仅在本地处理有限的域名和请求统计，不读取页面内容、不发送数据、不保存完整网址，也不重发请求。',
    '首次授权后 Edge 可能没有观察事件。如长期没有样本，请关闭 Edge 的所有窗口并重新打开，再次开启试用。后台重启会停止学习并尝试恢复普通设置，首个请求不保证等待恢复。'
  ]) warning.append(make('p',text));
  const row=make('label',null,'check-row');
  const consent=make('input');consent.type='checkbox';const check=make('span',null,'custom-check');check.setAttribute('aria-hidden','true');row.append(consent,check,make('span','我已了解并接受以上风险'));
  const actions=make('div',null,'backup-actions');
  const start=make('button','授权并开启试用','secondary-button');start.type='button';
  const stop=make('button','停止试用并恢复普通设置','secondary-button');stop.type='button';
  const revoke=make('button','撤销观察权限','secondary-button');revoke.type='button';
  actions.append(start,stop,revoke);
  const state=make('p','读取试用状态中','microcopy');state.setAttribute('role','status');state.setAttribute('aria-live','polite');
  const progress=make('div',null,'smart-beta-progress');progress.hidden=true;
  body.append(warning,row,actions,state,progress);panel.append(summary,body);mount.append(panel);
  const labels={off:'试用未开启。',active:'试用已开启；图标状态可能显示未知，不代表实际网络出口。',starting:'正在开启试用。',stopping:'正在停止试用。',recovering:'正在检查上次的代理设置。',
    'recovery-required':'试用已停止或状态不确定。请检查代理设置；可点击停止重试恢复。'};
  let busy=false, alive=true, lastStatus=null, notice='';
  const send=(message,done)=>{try {api.runtime.sendMessage(message,result=>{const error=api.runtime.lastError;done(error ? null : result);});}catch{done(null);}};
  function display(result){const status=result?.status;if(status!==lastStatus){lastStatus=status;onStatusChange(status);}state.textContent=notice || (status==='active' && Number.isSafeInteger(result?.observations) ? `试用已开启，已观察 ${result.observations} 个可用样本；图标状态可能显示未知。` : (labels[status]??'无法确认试用状态，请检查代理设置。'));const p=result?.progress;
    progress.hidden=!(status==='active' && p);
    if(!progress.hidden) {
      const count=n=>Number.isSafeInteger(n)&&n>=0?n:0;
      progress.replaceChildren(
        make('p',`策略记录：${count(p.domains)} 个域名；单组可比较样本：代理 ${count(p.proxySamples)}/3，直连 ${count(p.directSamples)}/3。`),
        make('p',`策略阶段：${count(p.trials)} 个域名直连试验中，${count(p.decisions)} 个域名暂定直连，${count(p.cooldowns)} 个域名冷却中。${result.updating?' 配置更新中。':''}`),
        make('p', p.timing && [p.timing.proxyCount,p.timing.directCount,p.timing.proxyMedianMs,p.timing.directMedianMs].every(Number.isSafeInteger)
          ? `同组成功请求耗时中位数：代理 ${p.timing.proxyMedianMs} 毫秒（${p.timing.proxyCount} 条），直连 ${p.timing.directMedianMs} 毫秒（${p.timing.directCount} 条）。`
          : '耗时对比：同组两条路线各需至少 3 个成功样本，目前数据不足。'),
        make('p','这是请求事件耗时，不是页面加载时间；不含失败、缓存或重定向，路线是推测的。不同请求、时间和服务器负载会影响对比，不能判断整体体验是否改善。'),
        make('p','仅显示本地内存中的策略估计，不含网址；不同域名及资源不能直接累计。不是实际出口、加速效果或隐私安全的证明。')
      );
    }
    start.disabled=busy || status!=='off';stop.disabled=busy || !['active','starting','recovery-required'].includes(status);revoke.disabled=busy || status==='active' || status==='starting';}
  function refresh(){if(!alive)return;send({type:'SMART_BETA_STATUS'},display);}
  const timer=setInterval(refresh,2000);
  window.addEventListener('pagehide',()=>{alive=false;clearInterval(timer);},{once:true});
  start.addEventListener('click',()=>{
    if(busy)return;
    notice='';
    if(!consent.checked){notice='请先确认并接受试用风险。';state.textContent=notice;return;}
    busy=true;start.disabled=true;
    // Request synchronously from the explicit click; awaiting first can lose
    // the browser's required user gesture.
    try {api.permissions.request({permissions:['webRequest'],origins:['<all_urls>']},granted=>{
      if(api.runtime.lastError || granted!==true){busy=false;state.textContent=notice='未获得权限，试用未开启。';start.disabled=false;return;}
      send({type:'SMART_BETA_START',consent:true,directTrialConsent:true},result=>{
        busy=false;
        if(result?.status==='started'){refresh();return;}
        if(result?.status==='proxy-mode-required')state.textContent=notice='请先切换到普通代理模式，并确认代理可正常访问测试网站；试用未开启。';
        else if(result?.status==='permission-required')state.textContent=notice='权限或观察接口未就绪。请关闭并重新打开 Edge，然后再次开启。';
        else state.textContent=notice='试用未开启，请确认代理地址和控制权，或停止并检查设置。';
        start.disabled=false;
      });
    });}catch{busy=false;state.textContent=notice='无法请求权限，试用未开启。';start.disabled=false;}
  });
  stop.addEventListener('click',()=>{if(busy)return;notice='';busy=true;stop.disabled=true;send({type:'SMART_BETA_STOP'},result=>{busy=false;if(result?.status==='off')consent.checked=false;display(result);});});
  revoke.addEventListener('click',()=>{if(busy)return;notice='';busy=true;revoke.disabled=true;try{api.permissions.remove({permissions:['webRequest'],origins:['<all_urls>']},removed=>{const error=api.runtime.lastError;busy=false;state.textContent=notice=error || removed!==true?'撤销权限失败，请在扩展管理页检查。':'已撤销观察权限。';revoke.disabled=false;});}catch{busy=false;state.textContent=notice='撤销权限失败，请在扩展管理页检查。';}});
  refresh();
}
