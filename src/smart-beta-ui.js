/** Opt-in beta controls. The panel deliberately uses the system font. */
import {createEvaluationRunner} from './smart-beta-evaluation.js';
export function mountSmartBetaPanel(mount, api=chrome, onStatusChange=()=>{}) {
  if (!mount) return;
  const make=(tag,text,className)=>{const el=document.createElement(tag);if(text)el.textContent=text;if(className)el.className=className;return el;};
  const panel=make('section',null,'smart-beta-panel');
  const summary=make('div',null,'section-heading compact-heading panel-summary');
  const summaryTitle=make('span','智能分流（试用）');
  const summaryState=make('span','状态读取中','smart-beta-summary-state');
  const summaryMeta=make('span',null,'summary-meta');
  summaryMeta.append(summaryState);summary.append(summaryTitle,summaryMeta);
  const body=make('div',null,'panel-body');
  const riskBrief=make('p','请先确认普通代理可用。开启需要网站访问和请求观察权限；手动域名规则优先。智能直连可能暴露真实地址，影响同域登录、支付及 InPrivate。','smart-beta-risk');
  riskBrief.id='smart-beta-risk';
  const warning=make('details',null,'smart-beta-details');
  warning.append(make('summary','查看权限与风险详情'));
  for(const text of [
    '试用需要先开启并验证普通代理模式。智能模式初始将非本机网站交给代理；手动白名单和黑名单优先于智能学习，代理失败后的直连试验仍需单独授权。直连试验也可能暴露真实网络地址；系统 VPN 或 TUN 仍可能接管。',
    '同域名的所有请求都可能受影响，包括登录、支付和 POST；InPrivate 窗口也可能直连。不能保证故障或撤权后立即回退，也不能保证实际路线归因。',
    '需要可选的网站访问和请求观察权限。被动学习仅在本地处理有限的域名和请求统计，不读取页面内容、不保存完整网址，也不重发用户请求。下方对照测试仅在单独确认后主动访问指定地址。',
    '首次授权后 Edge 可能没有观察事件。如长期没有样本，请关闭 Edge 的所有窗口并重新打开，再次开启试用。扩展后台短暂重启会自动恢复试用并延续会话内学习进度；浏览器完全退出后会话数据清空，不会自动恢复。恢复不沿用旧直连决定，首个请求不保证等待恢复。',
    '如果某些网站经代理无法打开，试用默认不会自动改走直连（那有隐私风险），这些网站可能持续超时。请先确认代理可以访问它们。如你明确接受风险，可在「权限与数据管理」中开启『代理失败时允许直连试验』：代理连不通的网站会被允许直连试验，若代理整体故障，大量网站都可能被尝试直连并暴露真实地址。不开启时可在下方对照测试中验证后手动应用直连建议。',
    '保存数据：保存域名、资源类型、粗略大小、耗时、成功或失败及时间，不保存完整网址、页面内容或账号字段。试用进行中的学习进度会暂存在浏览器会话存储，扩展后台重启后自动延续，浏览器完全退出后清空；勾选本机保存后记录写入本机存储，保留至手动清除，超过 24 小时不用于学习。未完成写入的数据可能丢失；旧直连决定不会直接恢复，历史数据也可能不适合当前网络。',
    '对照测试：仅对你有权测试的 HTTPS 地址发起不带登录凭据的 GET，最多 3 个地址；浏览器或代理可能重试。请求可能有副作用，地址可能通过 DNS 解析到内网。不要输入密码、查询或片段；不跟随跳转，超时 8 秒、错误或超过 2 MiB 记为失败。测试结束后尝试恢复智能配置，配置不证明实际出口。结果不会自动应用；单独应用将影响该域名其他请求。'
  ]) warning.append(make('p',text));
  const memoryWarning=make('p','仅保存在本机，不同步；包括域名和请求统计，可能反映浏览习惯。可关闭或清除；超过 24 小时的数据不参与学习。','microcopy smart-beta-memory-warning');
  const memoryRow=make('label',null,'check-row smart-beta-memory-row');const memoryConsent=make('input');memoryConsent.type='checkbox';memoryConsent.checked=false;
  const memoryCheck=make('span',null,'custom-check');memoryCheck.setAttribute('aria-hidden','true');
  memoryRow.append(memoryConsent,memoryCheck,make('span','本机保存并恢复学习进度（可选）'));
  const failureRow=make('label',null,'check-row');const failureConsent=make('input');failureConsent.type='checkbox';
  const failureCheck=make('span',null,'custom-check');failureCheck.setAttribute('aria-hidden','true');
  failureRow.append(failureConsent,failureCheck,make('span','可选：代理失败时允许直连试验（风险）'));
  const failureWarning=make('p','开启后，代理连不通的网站会被允许直连试验，可能绕过代理暴露真实地址；若代理整体故障，大量网站都可能被尝试直连。默认关闭。','microcopy');
  const setup=make('div',null,'smart-beta-setup');
  const startActions=make('div',null,'backup-actions');
  const start=make('button','同意风险并开启试用','primary-button');start.type='button';start.setAttribute('aria-describedby','smart-beta-risk');
  startActions.append(start);setup.append(memoryRow,memoryWarning,startActions,failureRow,failureWarning);
  const actions=make('div',null,'backup-actions');
  const stop=make('button','停止试用并恢复普通设置','secondary-button');stop.type='button';
  const revoke=make('button','撤销观察权限','secondary-button');revoke.type='button';
  const clearLearning=make('button','清除已保存的学习数据','secondary-button');clearLearning.type='button';
  const reapply=make('button','重新应用已保存的普通代理','secondary-button');reapply.type='button';
  const reapplyNote=make('p','仅在你主动点击时重新应用已保存的普通代理，可能覆盖其他扩展或系统的浏览器代理设置；无法确认时请先检查控制权。','microcopy');
  actions.append(stop,reapply,reapplyNote);
  const management=make('div',null,'smart-beta-details smart-beta-management');management.append(make('strong','权限与数据管理'),make('p','观察权限可在停止试用后撤销；本机学习数据可清除。扩展后台重启会自动恢复试用并延续会话内进度；停止试用、手动切换设置或撤销权限后不会恢复。浏览器完全退出后会话数据清空。旧直连决定不会直接恢复。'));
  const managementActions=make('div',null,'backup-actions');managementActions.append(revoke,clearLearning);management.append(managementActions);
  const failureToggleRow=make('label',null,'check-row');const failureToggle=make('input');failureToggle.type='checkbox';failureToggle.hidden=true;
  const failureToggleCheck=make('span',null,'custom-check');failureToggleCheck.setAttribute('aria-hidden','true');
  failureToggleRow.append(failureToggle,failureToggleCheck,make('span','代理失败时允许直连试验（风险）'));
  const failureToggleNote=make('p','开启后，代理连不通的网站会被允许直连试验，可能绕过代理暴露真实地址；若代理整体故障，大量网站都可能被尝试直连。默认关闭，可随时切换；切换本身不改变任何域名的路线。','microcopy');
  management.append(failureToggleRow,failureToggleNote);
  const state=make('p','读取试用状态中','microcopy');state.id='smart-beta-statusline';state.setAttribute('role','status');state.setAttribute('aria-live','polite');
  const compactProgress=make('p','', 'smart-beta-compact-progress');
  const progress=make('div',null,'smart-beta-progress');progress.hidden=true;
  const progressBody=make('div');progress.append(make('strong','学习进度'),progressBody);
  const comparePanel=make('div',null,'smart-beta-compare');
  comparePanel.append(make('strong','直连与代理对比（手动）'));
  comparePanel.append(make('p','同一地址直连、代理各测 3 次。测试会切换整个浏览器代理，暂时忽略手动白名单和黑名单，可能影响其他页面及 InPrivate；直连可能暴露真实地址。请关闭其他页面。跳转、超时或响应超限会记为失败。'));
  const targetLabel=make('label','测试地址（可留空；默认 example.com）');targetLabel.htmlFor='smart-beta-targets';
  const targets=make('textarea');targets.id='smart-beta-targets';targets.rows=2;targets.placeholder='留空使用 https://example.com/，或每行填写一个地址（最多三个）';targets.spellcheck=false;
  const compareRow=make('label',null,'check-row');
  const compareConsent=make('input');compareConsent.type='checkbox';
  const compareCheck=make('span',null,'custom-check');compareCheck.setAttribute('aria-hidden','true');
  compareRow.append(compareConsent,compareCheck,make('span','我确认测试地址安全，并接受请求和代理切换风险'));
  const compareActions=make('div',null,'backup-actions');
  const compareButton=make('button','开始对照测试','secondary-button');compareButton.type='button';compareButton.disabled=true;
  const cancelButton=make('button','取消对照测试','secondary-button');cancelButton.type='button';cancelButton.disabled=true;
  const evaluateButton=make('button','开始多时段评估（约两小时）','secondary-button');evaluateButton.type='button';evaluateButton.disabled=true;
  const cancelEvaluation=make('button','停止多时段评估','secondary-button');cancelEvaluation.type='button';cancelEvaluation.hidden=true;
  const evaluationNotice=make('p','请在完整设置页使用多时段评估。它将对所填地址自动运行五轮，每轮间隔至少 30 分钟；每轮会多次切换整个浏览器代理，暂时忽略手动白名单和黑名单，可能影响其他页面及 InPrivate，直连可能暴露真实地址。请仅在确认安全时开启，保持本设置页打开；关闭页面、试用停止或网络断开时停止，不会自动恢复；网络切换未必能被检测。结果只用于对照，不自动更改路线。','microcopy');
  const evaluationResult=make('p','尚未开始多时段评估。','microcopy');evaluationResult.setAttribute('role','status');
  compareActions.append(compareButton,cancelButton,evaluateButton,cancelEvaluation);
  const compareResult=make('div','先开启智能试用并确保普通代理可用，再手动开始测试。','smart-beta-compare-result');compareResult.setAttribute('role','status');
  comparePanel.append(targetLabel,targets,make('p','留空时仅测试公共地址 https://example.com/；它不代表所有网站。可填写最多三个自己的 HTTPS 测试地址。','microcopy'),compareRow,compareActions,compareResult,evaluationNotice,evaluationResult);
  body.append(state,riskBrief,setup,actions,compactProgress,progress,comparePanel,management,warning);panel.append(summary,body);mount.append(panel);
  const labels={off:'试用未开启。',active:'试用已开启；策略配置不代表实际网络出口。',starting:'正在开启试用。',stopping:'正在停止试用。',recovering:'正在检查上次的代理设置。',
    'recovery-required':'试用已停止或状态不确定。请检查代理设置；可点击停止重试恢复。如仍有冲突，请检查控制权，再手动切换普通模式。'};
  let busy=false, alive=true, lastStatus=null, notice='', reapplyFailure='', failureTogglePending=false;
  let preferenceReady=!api.storage?.local, preferenceValue=false;
  memoryConsent.disabled=!preferenceReady;
  let comparePending=false, cancelPending=false, resultShown=false, compareSequence=0;
  let evaluationRunner=null,evaluationEpoch=null,currentEvaluationEpoch=null;
  let manualOwner=null, preferenceRevision=0;
  function resetEvaluationResult() {
    evaluationResult.textContent='尚未开始多时段评估。';
  }
  const send=(message,done)=>{try {api.runtime.sendMessage(message,result=>{const error=api.runtime.lastError;done(error ? null : result);});}catch{done(null);}};
  function display(result){const status=result?.status;
    const summaryLabels={off:'未开启',active:'试用中',starting:'开启中',stopping:'停止中',recovering:'恢复检查中','recovery-required':'需检查设置'};
    summaryState.textContent=status==='active' && (result?.memoryFailed || result?.sessionFailed) ? '试用中 · 保存失败' : (summaryLabels[status]??'状态未知');
    // State remains visible without opening another panel.
    summaryState.className='smart-beta-summary-state'+(status==='active'?' is-active':status==='off'?' is-off':['starting','stopping','recovering','recovery-required'].includes(status)?' is-warn':'');
    panel.className='smart-beta-panel'+(status==='active'?' is-active':'');
    currentEvaluationEpoch=status==='active' && typeof result?.evaluationEpoch==='string'?result.evaluationEpoch:null;
    if(evaluationRunner?.running && (status!=='active' || currentEvaluationEpoch!==evaluationEpoch)) evaluationRunner.cancel();
    if(evaluationEpoch && currentEvaluationEpoch!==evaluationEpoch) {
      resetEvaluationResult();evaluationEpoch=null;
    }
    if(lastStatus==='active' && status!=='active'){
      manualOwner=null;
      compareSequence++;comparePending=false;cancelPending=false;resultShown=false;compareConsent.checked=false;
      compareResult.textContent='先开启智能试用并确保普通代理可用，再手动开始测试。';
    }
    if(status!=='recovery-required')reapplyFailure='';
    if(status!==lastStatus){lastStatus=status;onStatusChange(status);}state.textContent=status==='recovery-required' ? labels[status]+(reapplyFailure?' '+reapplyFailure:'') : notice || (status==='off' && result?.recoveryNotice==='worker-restored' ? '扩展后台重新启动，会话状态不满足自动恢复条件，试用已停止并恢复普通配置；会话内样本已清空。如曾勾选本机保存，可重新开启并勾选以载入已保存数据。' : status==='active' && result?.recoveryNotice==='worker-resumed' ? `扩展后台重新启动，试用已自动恢复并延续会话内学习进度；浏览器完全退出后不会自动恢复。${Number.isSafeInteger(result?.observations)?`已观察 ${result.observations} 个可用样本。`:''}` : status==='active' && Number.isSafeInteger(result?.observations) ? `试用已开启，已观察 ${result.observations} 个可用样本；策略配置不代表实际出口。` : (labels[status]??'无法确认试用状态，请检查代理设置。'));const p=result?.progress;
    if(status==='off' && result?.startError)state.textContent=({ 'permission-denied':'未获得权限，试用未开启。', 'permission-request-failed':'权限请求未完成，请检查浏览器权限并重试。', 'permission-required':'权限或观察接口未就绪，请检查权限。', 'proxy-mode-required':'请先切换到普通代理模式，并确认代理可用。', 'memory-unavailable':'无法读取本机学习数据。' })[result.startError] ?? '开启失败，请检查代理设置后重试。';
    if(status==='active' && result?.memoryEnabled)state.textContent+=` 本机保存已开启，已载入 ${Number.isSafeInteger(result.memoryLoaded)?result.memoryLoaded:0} 个域名。`;
    if(result?.memoryRejected)state.textContent+=' 已保存记录已过期或与当前代理不匹配，暂不用于学习。';
    if(result?.memoryFailed)state.textContent+=' 最近一次本机保存失败，请检查存储。';
    if(result?.sessionFailed)state.textContent+=' 最近一次会话快照保存失败，后台重启后可能丢失最新进度。';
    const active=status==='active';setup.hidden=active;riskBrief.hidden=active;stop.hidden=!['active','starting','recovery-required'].includes(status);actions.hidden=stop.hidden;reapply.hidden=status!=='recovery-required';reapplyNote.hidden=reapply.hidden;comparePanel.hidden=!active;
    failureToggle.hidden=!active;
    // Never overwrite the checkbox from a status snapshot taken before the
    // user's change round-trip finished - that flash-and-revert looked broken.
    if(!failureTogglePending) failureToggle.checked=result?.proxyFailureTrialConsent===true;
    failureToggle.disabled=busy || failureTogglePending;
    compactProgress.hidden=!(active && p);
    const safeCount=n=>Number.isSafeInteger(n)&&n>=0?n:0;
    const groups=p?.comparisonGroups, diagnostics=result?.diagnostics;
    compactProgress.textContent=safeCount(groups?.total)>0
      ? `学习样本：直连较低 ${safeCount(groups.directLower)} 组，代理较低 ${safeCount(groups.proxyLower)} 组，差异不明显 ${safeCount(groups.similar)} 组；仅供参考。`
      : '学习中：同组样本不足，暂无法比较。';
    if(safeCount(diagnostics?.directFailure)>=3 && safeCount(diagnostics?.directFailure)>safeCount(diagnostics?.directSuccess))
      compactProgress.textContent+=' 直连失败记录多于成功，原因未知。';
    if (p?.resources) {
      const {failingDomains,slowDomains}=p.resources;
      compactProgress.textContent+=` 近 5 分钟子资源：${safeCount(failingDomains)} 个域名连续失败，${safeCount(slowDomains)} 个域名加载慢。`;
    }
    progress.hidden=!(active && p);
    if(!progress.hidden) {
      const count=n=>Number.isSafeInteger(n)&&n>=0?n:0;
      progressBody.replaceChildren(
        make('p',`策略记录：${count(p.domains)} 个域名；单组可比较样本：代理 ${count(p.proxySamples)}/3，直连 ${count(p.directSamples)}/3。`),
        make('p',`策略阶段：${count(p.trials)} 个域名直连试验中，${count(p.decisions)} 个域名暂定直连，${count(p.cooldowns)} 个域名冷却中。${result.updating?' 配置更新中。':''}`),
        ...(p.resources?[make('p',`近 5 分钟子资源异常：${count(p.resources.failingDomains)} 个域名同类请求连续失败，${count(p.resources.slowDomains)} 个域名同组请求连续 3 次耗时至少 3 秒。`)]:[]),
        ...(p.stuckDomains>0?[make('p',`有 ${count(p.stuckDomains)} 个域名当前没有可用的代理成功样本，可能无法正常访问。${result.proxyFailureTrialConsent===true?'已允许代理失败后尝试直连，是否试验仍取决于失败次数和冷却状态。':'默认不会仅因代理失败自动尝试直连。'}`)]:[]),
        make('p',p.comparisonGroups?.total>0
          ? `已有 ${count(p.comparisonGroups.total)} 组可比较的学习样本：直连观测耗时较低 ${count(p.comparisonGroups.directLower)} 组，代理较低 ${count(p.comparisonGroups.proxyLower)} 组，差异不明显 ${count(p.comparisonGroups.similar)} 组。`
          : '学习中的两条路线尚没有足够的同组样本，暂时无法比较。'),
        make('p', p.timing && [p.timing.proxyCount,p.timing.directCount,p.timing.proxyMedianMs,p.timing.directMedianMs].every(Number.isSafeInteger)
          ? `同组成功请求耗时中位数：代理 ${p.timing.proxyMedianMs} 毫秒（${p.timing.proxyCount} 条），直连 ${p.timing.directMedianMs} 毫秒（${p.timing.directCount} 条）。`
          : '耗时对比：同组两条路线各需至少 3 个成功样本，目前数据不足。'),
        make('p','仅比较同域名、类型和大小范围内的成功请求；组数不是域名数。请求和时间可能不同、路线是推测的，结果只能反映样本，不能证明整体加速或实际出口。')
      );
    }
    if(!progress.hidden && diagnostics) {
      const n=key=>Number.isSafeInteger(diagnostics[key]) && diagnostics[key]>=0?diagnostics[key]:0;
      if(n('directFailure')>=3 && n('directFailure')>n('directSuccess'))
        progressBody.append(make('p',`本次观察中直连失败记录（${n('directFailure')}）多于成功记录（${n('directSuccess')}）；可留意网站是否异常，暂时无法确定原因或实际路线。`));
      progressBody.append(make('p',`本次观察（后台重启后清零）：代理成功 ${n('proxySuccess')}、失败 ${n('proxyFailure')}；直连成功 ${n('directSuccess')}、失败 ${n('directFailure')}。未用于学习：缓存 ${n('excludedCache')}、HTTP 非成功 ${n('excludedHttp')}、大小不可用 ${n('excludedSize')}、其他 ${n('excludedOther')}。`),
        make('p','仅统计通过检查的部分事件，不包含所有浏览请求；重定向和未匹配请求未计入。'));
    }
    const evaluating=evaluationRunner?.running===true;
    const comparing=comparePending || result?.comparing===true || evaluating;
    const manualComparing=!evaluating && comparePending;
    compareButton.disabled=busy || status!=='active' || comparing;cancelButton.disabled=!manualComparing || cancelPending;
    compareButton.hidden=comparing;cancelButton.hidden=!manualComparing;
    targets.disabled=comparing;compareConsent.disabled=comparing;
    evaluateButton.disabled=busy || status!=='active' || comparing || !currentEvaluationEpoch || !document.documentElement?.classList?.contains('full-page');cancelEvaluation.hidden=!evaluating;cancelEvaluation.disabled=!evaluating;
    start.disabled=busy || !preferenceReady || status!=='off';reapply.disabled=busy || status!=='recovery-required';stop.disabled=busy || !['active','starting','recovery-required'].includes(status);revoke.disabled=busy || status==='active' || status==='starting';clearLearning.disabled=busy || !['off','recovery-required'].includes(status);}
  function refresh(){if(!alive)return;send({type:'SMART_BETA_STATUS'},display);}
  // Persist only this opt-out/opt-in choice, never browsing data here. Wait for
  // it before starting so a previously disabled preference cannot flash on.
  const preferenceKey='smartBetaSaveLearningPreference';
  function preferenceChanged(changes,area) {
    if(!alive || area!=='local' || !changes[preferenceKey])return;
    preferenceRevision++;
    preferenceValue=changes[preferenceKey].newValue===true;
    memoryConsent.checked=preferenceValue;
    preferenceReady=true;
    memoryConsent.disabled=busy;
  }
  if(api.storage?.local) {
    api.storage.onChanged?.addListener(preferenceChanged);
    const initialRevision=preferenceRevision;
    try {api.storage.local.get(preferenceKey,items=>{
      if(!alive || initialRevision!==preferenceRevision)return;
      if(api.runtime.lastError){memoryConsent.checked=false;preferenceValue=false;notice='无法读取本机保存选项，默认不保存；请检查存储。';}
      else {preferenceValue=items?.[preferenceKey]===true;memoryConsent.checked=preferenceValue;}
      preferenceReady=true;memoryConsent.disabled=busy;refresh();
    });} catch {memoryConsent.checked=false;preferenceValue=false;preferenceReady=true;memoryConsent.disabled=false;notice='无法读取本机保存选项，默认不保存；请检查存储。';}
  }
  memoryConsent.addEventListener('change',()=>{
    if(!api.storage?.local || busy || !preferenceReady)return;
    const desired=memoryConsent.checked, revision=++preferenceRevision;preferenceReady=false;memoryConsent.disabled=true;start.disabled=true;
    try {api.storage.local.set({[preferenceKey]:desired},()=>{
      if(!alive || revision!==preferenceRevision)return;
      if(api.runtime.lastError){memoryConsent.checked=preferenceValue;notice='保存选项未能记住，请检查存储后重试。';}
      else {preferenceValue=desired;notice='';}
      preferenceReady=true;memoryConsent.disabled=busy;refresh();
    });} catch {memoryConsent.checked=preferenceValue;preferenceReady=true;memoryConsent.disabled=false;notice='保存选项未能记住，请检查存储后重试。';refresh();}
  });
  const timer=setInterval(refresh,2000);
  window.addEventListener('offline',()=>evaluationRunner?.cancel());
  window.addEventListener('online',()=>evaluationRunner?.cancel());
  window.addEventListener('pagehide',()=>{
    alive=false;clearInterval(timer);
    api.storage?.onChanged?.removeListener?.(preferenceChanged);
    evaluationRunner?.cancel();
    if(comparePending && manualOwner)send({type:'SMART_BETA_COMPARE_CANCEL',owner:manualOwner},()=>{});
  },{once:true});
  start.addEventListener('click',()=>{
    if(busy || !preferenceReady)return;
    notice='';
    const saveLearning=memoryConsent.checked, proxyFailureTrialConsent=failureConsent.checked;
    busy=true;start.disabled=true;memoryConsent.disabled=true;failureConsent.disabled=true;
    state.textContent=notice='正在请求权限…';
    // Send directly from the click: the worker requests permission while the
    // forwarded gesture is live and finishes even if this popup disappears.
    send({type:'SMART_BETA_REQUEST_START',consent:true,directTrialConsent:true,saveLearning,proxyFailureTrialConsent},result=>{
      busy=false;memoryConsent.disabled=false;failureConsent.disabled=false;
      if(result?.status==='started'){notice='';refresh();return;}
      if(result?.status==='memory-unavailable')notice='无法读取本机学习数据，试用未开启；请检查浏览器存储。';
      else if(result?.status==='proxy-mode-required')notice='请先切换到普通代理模式，并确认代理可用。';
      else if(result?.status==='permission-denied')notice='未获得权限，试用未开启。';
      else if(result?.status==='permission-request-failed' || result?.status==='permission-required')notice='权限请求未完成，请检查浏览器权限并重试。';
      else if(result?.status==='cancelled')notice='开启已取消。';
      else notice='开启失败，请检查代理设置后重试。';
      state.textContent=notice;start.disabled=false;refresh();
    });
  });
  failureToggle.addEventListener('change',()=>{
    if(busy || failureTogglePending)return;
    const enabled=failureToggle.checked;
    busy=true;failureTogglePending=true;failureToggle.disabled=true;
    send({type:'SMART_BETA_FAILURE_TRIAL_CONSENT',enabled},result=>{
      busy=false;failureTogglePending=false;
      if(result?.status!=='set'){failureToggle.checked=!enabled;state.textContent=notice='风险选项切换失败，请重试。';}
      refresh();
    });
  });
  function selectedTargets(){const items=targets.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);return items.length?items:['https://example.com/'];}
  evaluateButton.addEventListener('click',()=>{
    if(evaluationRunner?.running || comparePending || lastStatus!=='active' || !currentEvaluationEpoch || !document.documentElement?.classList?.contains('full-page'))return;
    if(!compareConsent.checked){evaluationResult.textContent='请先确认测试地址安全，并接受代理切换与直连风险。';return;}
    const fixedTargets=selectedTargets(), owner=crypto.randomUUID();
    evaluationEpoch=currentEvaluationEpoch;const token=evaluationEpoch;
    evaluationRunner=createEvaluationRunner({
      runWindow:()=>new Promise((resolve,reject)=>send({type:'SMART_BETA_EVALUATE_WINDOW',owner,targets:fixedTargets,consent:true,epoch:token},result=>{
        if(result?.status!=='completed')reject(new Error('window failed'));else resolve(result.results);
      })),
      cancelWindow:()=>send({type:'SMART_BETA_COMPARE_CANCEL',owner},()=>{}),
      onUpdate:update=>{
        if(update.status==='measuring')evaluationResult.textContent=`正在进行第 ${update.completed+1}/5 轮，请勿关闭页面或更改代理。`;
        else if(update.status==='waiting')evaluationResult.textContent=`已完成 ${update.completed}/5 轮，至少 30 分钟后自动进行下一轮；请保持页面打开。`;
        else if(update.status==='cancelled')evaluationResult.textContent='评估已停止，未形成结论；正在尝试恢复原配置。';
        else if(update.status==='failed')evaluationResult.textContent='评估未完成，结果已丢弃；请检查地址、代理和试用状态。';
        else if(update.status==='completed'){
          const labels={'direct-lower-in-4-windows':'至少四轮直连耗时较低','proxy-lower-in-4-windows':'至少四轮代理耗时较低','no-clear-difference':'未检测到一致的明显差异','insufficient':'失败或数据不足，无法判断'};
          const rows=update.result?.targets??[];
          evaluationResult.textContent=rows.map(r=>`地址 ${r.target}：${labels[r.verdict]??'无法判断'}；代理失败 ${r.proxyFailures}，直连失败 ${r.directFailures}。`).join(' ')+' 仅是测试地址的探索性对比，不证明真实出口或整体浏览收益，也不是统计显著性结论。';
        }
        if(alive)refresh();
      }
    });
    evaluationRunner.start();refresh();
  });
  cancelEvaluation.addEventListener('click',()=>evaluationRunner?.cancel());
  compareButton.addEventListener('click',()=>{
    if(!compareConsent.checked){compareResult.textContent='请先确认对照测试的请求与代理切换风险。';return;}
    const lines=selectedTargets();
    manualOwner=crypto.randomUUID();
    const request=++compareSequence;comparePending=true;cancelPending=false;resultShown=false;targets.disabled=true;compareConsent.disabled=true;
    compareButton.disabled=true;compareButton.hidden=true;cancelButton.disabled=false;cancelButton.hidden=false;compareResult.textContent='对照测试进行中，请勿关闭此面板或更改代理；可点击取消。';
    send({type:'SMART_BETA_COMPARE',owner:manualOwner,targets:lines,consent:true},result=>{
      if(request!==compareSequence)return;
      manualOwner=null;
      comparePending=false;cancelPending=false;cancelButton.disabled=true;
      if(lastStatus!=='active'){refresh();return;}
      if(result?.status==='completed'){
        resultShown=true;
        const description=make('p','同一地址直连、代理各测 3 次，交错进行。先比较成功次数；成功次数相同时，比较成功请求的中位耗时。');
        const failureText=s=>s.failures ? `（失败：HTTP ${s.failuresByReason?.http??0}，超时 ${s.failuresByReason?.timeout??0}，超限 ${s.failuresByReason?.oversize??0}，网络或跳转 ${s.failuresByReason?.network??0}）` : '';
        const labels={proxy:'建议使用代理',direct:'建议使用直连',none:'两条路线均未测通'};
        const samples=s=>s.samples.map(ms=>ms===null?'失败':`${ms} ms`).join('、');
        const rows=result.results.map((r,i)=>{
          const row=make('div',null,'smart-beta-result-card');let host='';try{host=new URL(lines[i]).hostname;}catch{}
          row.append(make('strong',`地址 ${r.target}：${host}`),make('p',`代理 ${r.proxy.successes}/3 成功，中位耗时 ${r.proxy.medianMs??'—'} ms（${samples(r.proxy)}）${failureText(r.proxy)}。`),make('p',`直连 ${r.direct.successes}/3 成功，中位耗时 ${r.direct.medianMs??'—'} ms（${samples(r.direct)}）${failureText(r.direct)}。`),make('p',labels[r.recommendation]??'无法给出建议'));
          if(r.manualRule){
            row.append(make('p','该域名已设置手动规则，仅显示对照结果，不能应用建议。','microcopy'));
          }else if(['proxy','direct'].includes(r.recommendation)){
            const apply=make('button',`应用${r.recommendation==='direct'?'直连':'代理'}建议`,'secondary-button');apply.type='button';
            const message=make('p','','microcopy');message.setAttribute('role','status');
            apply.addEventListener('click',()=>{apply.disabled=true;message.textContent='正在应用…';send({type:'SMART_BETA_APPLY_COMPARISON',target:r.target,comparisonId:result.comparisonId,consent:true},outcome=>{
              message.textContent=outcome?.status==='applied'?'已应用，最长一小时；停止或后台重启后失效。':outcome?.status==='expired'?'结果已过期，请重新测试。':outcome?.status==='recovery-required'?'应用失败，请停止试用并检查代理设置。':'未能应用，请重新测试并检查试用状态。';
              refresh();
            });});row.append(apply,message);
          }
          return row;
        });
        compareResult.replaceChildren(description,...rows);
        if(result.results.some(r=>!r.manualRule && ['proxy','direct'].includes(r.recommendation))){
          compareResult.append(make('p','请在 5 分钟内点击应用。应用后影响该域名所有请求（包括 POST，可能影响 InPrivate），最长一小时；直连可能暴露真实网络地址。停止试用或后台重启后失效。浏览器配置不保证实际出口。'));
        }
      }else compareResult.textContent=({cancelled:'测试已取消，已尝试恢复智能配置。', 'invalid-targets':'地址无效：请填 1 至 3 个不同的 HTTPS 地址，不含查询、片段、凭据或端口。', 'not-ready':'请先开启智能试用并等待配置更新完成。', 'recovery-required':'测试中断或恢复未确认，请立即停止试用并检查浏览器代理设置。'})[result?.status]??'测试未完成；已尝试恢复智能配置，请检查代理设置。';
      refresh();
    });
    refresh();
  });
  targets.addEventListener('input',()=>{resetEvaluationResult();if(resultShown && !comparePending){resultShown=false;compareResult.textContent='地址已更改，请重新对比。';}});
  cancelButton.addEventListener('click',()=>{if(cancelPending || !manualOwner || !comparePending)return;cancelPending=true;cancelButton.disabled=true;compareResult.textContent='正在取消并尝试恢复配置。';send({type:'SMART_BETA_COMPARE_CANCEL',owner:manualOwner},()=>{});});
  reapply.addEventListener('click',()=>{if(busy || lastStatus!=='recovery-required')return;busy=true;reapply.disabled=true;reapplyFailure='';
    send({type:'SMART_BETA_REAPPLY_NORMAL',consent:true},result=>{busy=false;
      const success=['applied','unchanged'].includes(result?.status);
      notice=success?'已重新应用已保存的普通代理；请确认可用后再开启试用。':'';
      reapplyFailure=success?'':'未能重新应用普通代理，请检查控制权及已保存设置。';refresh();});});
  stop.addEventListener('click',()=>{if(busy)return;notice='';busy=true;stop.disabled=true;send({type:'SMART_BETA_STOP'},result=>{busy=false;display(result);});});
  clearLearning.addEventListener('click',()=>{if(busy)return;busy=true;clearLearning.disabled=true;send({type:'SMART_BETA_CLEAR_LEARNING'},result=>{busy=false;notice=result?.status==='cleared'?'已清除本机学习数据。':'未能清除，请先停止试用并检查存储。';state.textContent=notice;refresh();});});
  revoke.addEventListener('click',()=>{if(busy)return;notice='';busy=true;revoke.disabled=true;try{api.permissions.remove({permissions:['webRequest'],origins:['<all_urls>']},removed=>{const error=api.runtime.lastError;busy=false;state.textContent=notice=error || removed!==true?'撤销权限失败，请在扩展管理页检查。':'已撤销观察权限。';revoke.disabled=false;});}catch{busy=false;state.textContent=notice='撤销权限失败，请在扩展管理页检查。';}});
  refresh();
}
