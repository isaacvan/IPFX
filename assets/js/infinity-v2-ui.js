/* Desktop Infinity version controls (v2 and v3). All live thresholds come from the server's saved rules. */
(() => {
 'use strict';
 const $=id=>document.getElementById(id);
 const account=()=>typeof engineState==='undefined'?null:engineState?.account;
 // v3 (December 2026 rules) is a member of the v2 family: same panel, its own rules and wording.
 const fam=a=>a?.rules_version==='infinity_v2'||a?.rules_version==='infinity_v3',v3=a=>a?.rules_version==='infinity_v3';
 const verName=a=>v3(a)?'Infinity v3':'Infinity v2';
 const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 let status=null,lastQuote=null,requestId=null,busy=false,lastAccountKey='';const widths=new Map();
 const minLot=(requestedSymbol)=>{const a=account();if(!fam(a))return .01;
  const symbol=String(requestedSymbol || (typeof activeSym==='string'?activeSym:'')).replace(/^[^:]+:/,'');
  return Number(a.v2_pricing_profiles?.find(x=>x.symbol===symbol)?.min_lot||.01);};
 const fmt=(n,d=2)=>Number(n||0).toFixed(d);
 // Overall consistency score: every counted trade in this Infinity v2 run, across stages (server: run_score / run_n).
 const overall=p=>({n:Number(p?.run_n??p?.n??0),score:Number(p?.run_score??p?.combined_score??p?.score??0)});
 // A v3 Stage 3 opened from 10 Dec 2026 has no lifetime score (Terms 2.8): its stage score is shown in the requirements instead.
 const needed=r=>r&&('lifetime_score' in r)&&r.lifetime_score===null&&r.stage_score!=null?null:r?.lifetime_score??r?.combined_score??r?.stage_score??null;
 const needTxt=v=>Number.isInteger(Number(v))?Number(v).toFixed(1):String(v);
 const seenScore=new Map();
 function overallHtml(p,a){const o=overall(p),need=needed(p?.rules),label=v3(a)?'Lifetime consistency score':'Overall consistency score';
  if(p?.scoring_pending&&!o.n)return '<span class="iv2-ov-k">'+label+'</span><span class="iv2-ov-v">updating…</span>';
  const ok=need!=null&&o.score>=need;
  return '<span class="iv2-ov-k">'+label+'</span><span class="iv2-ov-v '+(ok?'ok':'')+'">'+(o.n?fmt(o.score):'—')+'</span>'+
   '<span class="iv2-ov-s">'+o.n+' counted trade'+(o.n===1?'':'s')+(v3(a)?' in your Stage 2–3 record':' this run')+(need!=null?' · Stage '+a.stage+' needs '+needTxt(need):'')+(p?.scoring_pending?' · updating…':'')+'</span>';}
 function scoreToast(now,prev,a){let t=$('iv2ScoreToast');
  if(!t){t=document.createElement('div');t.id='iv2ScoreToast';t.setAttribute('role','status');t.setAttribute('aria-live','polite');document.body.appendChild(t);}
  const d=now.score-prev.score,need=needed(a.infinity_v2?.rules),arrow=d>0.005?'▲':d<-0.005?'▼':'■';
  t.innerHTML='<div class="iv2-t-h">Counted trade complete<button type="button" aria-label="Close">×</button></div>'+
   '<div class="iv2-t-v">'+fmt(now.score)+' <span class="'+(d>0.005?'up':d<-0.005?'down':'')+'">'+arrow+' '+(d>=0?'+':'')+fmt(d)+'</span></div>'+
   '<div class="iv2-t-s">'+(v3(a)?'Lifetime':'Overall')+' consistency score · '+now.n+' counted trades'+(need!=null?' · Stage '+a.stage+' needs '+needTxt(need):'')+'</div>';
  t.querySelector('button').onclick=()=>t.classList.remove('show');t.classList.add('show');clearTimeout(t._h);t._h=setTimeout(()=>t.classList.remove('show'),9000);}
 // After every refresh: when the run's counted trades go up (a counted trade closed and was scored), announce the new score.
 let rescoreTimer=null;
 function watchScore(){const a=account(),p=a?.infinity_v2;if(!fam(a)||!p)return;if(v3(a)&&needed(p.rules)==null)return; // v3 Stage 1 has no score
  // The score is recomputed within ~10 s of a close; fetch state again shortly instead of waiting for the next routine poll.
  if(p.scoring_pending){if(!rescoreTimer&&typeof engineCall==='function')rescoreTimer=setTimeout(()=>{rescoreTimer=null;engineCall({action:'state'}).catch(()=>{});},12000);return;}
  const now=overall(p),prev=seenScore.get(a.id);seenScore.set(a.id,now);if(prev&&now.n>prev.n)scoreToast(now,prev,a);}
 async function call(body){const token=await freshToken();if(!token)throw Error('Sign in again.');
  const response=await fetch(ENGINE_URL,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)});
  const result=await response.json();if(!response.ok||result.ok===false)throw Error(result.error||'Request failed.');return result;}
 // The status only decides the v1 -> v2 switch button, so only a live v1 run asks, at most every 10 minutes and never from a hidden tab.
 let statusAt=0,statusFor='';
 async function refreshStatus(force){if(typeof hasSession!=='function'||!hasSession())return;
  const a=account();if(!(a?.rules_version==='infinity_v1'&&a.status==='active'&&!a.is_demo))return;
  if(force!==true&&(document.hidden||(statusFor===a.id&&Date.now()-statusAt<600000)))return;
  statusFor=a.id;statusAt=Date.now();
  try{status=(await call({action:'infinity_status'})).infinity;updateControls();}catch{statusAt=0;}}
 function updateControls(){const a=account(),badge=$('iv2Badge'),button=$('iv2Switch');if(!badge||!button)return;
  badge.hidden=a?.challenge_type!=='infinity'||a.is_demo;badge.textContent=v3(a)?'Infinity v3':a?.rules_version==='infinity_v2'?'Infinity v2':'Infinity v1';
  button.hidden=!(status?.v2_enabled&&a?.rules_version==='infinity_v1'&&a.status==='active'&&!a.is_demo);
 }
 async function switchRun(){if(busy)return;const a=account();if(!a)return;
  if(engineState.open_trades?.length||engineState.pending_orders?.length){engineMsg('Close open positions and cancel pending orders before switching.');return;}
  const d=$('iv2SwitchDialog');d.querySelector('[data-terms]').checked=false;d.querySelector('[data-accept]').disabled=true;d.querySelector('[data-error]').textContent='';d.showModal();
 }
 async function confirmSwitch(){if(busy||!$('iv2SwitchDialog').querySelector('[data-terms]').checked)return;
  const a=account();requestId??=crypto.randomUUID();busy=true;
  try{await call({action:'switch_infinity_v2',account_id:a.id,rules_version:'infinity_v2',accept_terms:true,terms_version:status.v2_terms_version,request_id:requestId});
   $('iv2SwitchDialog').close();await engineCall({action:'state'});requestId=null;updateControls();
  }catch(e){$('iv2SwitchDialog').querySelector('[data-error]').textContent=e.message;}finally{busy=false;}
 }
 // Daily-loss and drawdown meters for v2 (same markup as the v1 panel). The floors come from the engine's limits and match v2's
 // enforcement: daily floor = the closed balance at 00:00 UTC minus the allowance, drawdown floor trails the closed balance.
 function metersHtml(a){const L=a.limits||{};if(L.max_dd_floor==null||L.daily_floor==null||a.equity==null)return '';
  const eq=Number(a.equity),money=v=>'$'+Math.abs(Number(v)).toLocaleString('en-GB',{minimumFractionDigits:2,maximumFractionDigits:2});
  const bar=(lbl,room,total,sub)=>{const pct=Math.max(0,Math.min(100,room/Math.max(total,1)*100)),col=room<=total*.25?'#ef4444':room<=total*.5?'#f59e0b':'#2563eb';
   return '<div class="ch-bar"><div class="ch-bar-top"><span class="ch-bar-lbl">'+lbl+'</span><span class="ch-bar-val" style="color:'+col+'">'+money(Math.max(0,room))+' left</span></div>'+
    '<div class="ch-track"><div class="ch-fill" style="width:'+pct.toFixed(1)+'%;background:'+col+'"></div></div><div class="ch-bar-sub">'+sub+'</div></div>';};
  return bar('Daily loss room',eq-Number(L.daily_floor),Number(L.daily_loss_allowance_usd),'Resets 00:00 UTC · measured from your closed balance · floor '+money(L.daily_floor))+
   bar('Drawdown room',eq-Number(L.max_dd_floor),Number(L.drawdown_allowance_usd),((a.drawdown_mode||a.infinity_v2?.rules?.drawdown_mode)==='static'?'Fixed: the floor never moves':'Trails your closed balance')+' · floor '+money(L.max_dd_floor));
 }
 // "How Infinity v2 works": short, numbers come from the account's saved rules so they are always the live ones.
 function guideHtml(a){const r=a.infinity_v2?.rules||{},start=Number(a.starting_balance||r.starting_balance||0),stage=Number(a.stage||1);
  if(v3(a)&&stage<=3)return guideV3(a,r,start,stage);
  const money=v=>'$'+Number(v).toLocaleString('en-GB',{maximumFractionDigits:2}),pc=v=>Number(v)+'%',of=(pct)=>money(start*Number(pct)/100);
  const need=[];
  if(r.target_pct)need.push('Profit target <b>'+pc(r.target_pct)+' ('+of(r.target_pct)+')</b> of counted profit');
  if(r.min_counted_trades)need.push('At least <b>'+r.min_counted_trades+' counted trades</b> in this stage');
  const sc=[r.stage_score!=null?'<b>'+needTxt(r.stage_score)+'</b> this stage':null,r.combined_score!=null?'<b>'+needTxt(r.combined_score)+'</b> overall':null].filter(Boolean).join(' and ');
  if(sc)need.push('Consistency score '+sc);
  if(r.best_day_share!=null)need.push('No single day over <b>'+pc(r.best_day_share*100)+'</b> of your profit');
  if(stage===2)need.push('A verified identity to move up to Stage 3');
  const li=t=>'<li>'+t+'</li>',mins=Number(r.min_hold_seconds||300)/60,pause=Number(r.stop_pause_seconds||600)/60,gap=r.group_gap_minutes||15;
  const risk=of(r.risk_pct||0);
  return '<div class="rs-sub">The goal</div><ul class="rs-rules">'+li('Pass each stage by showing <b>steady results, not luck</b>. You move up the moment <b>every</b> requirement below is met at once, with no open trades. There are no minimum days.')+
   need.map(li).join('')+'</ul>'+
   '<div class="rs-sub" style="margin-top:12px">How you are scored</div><ul class="rs-rules">'+
   li('A <b>counted trade</b> is one trade, or several on the same instrument and direction within <b>'+gap+' minutes</b> of each other. They count once and share one risk limit.')+
   li('Its result is <b>R</b>: profit or loss divided by the risk at your opening stop. Risk '+risk+' and make '+money(Number(String(risk).replace('$','').replace(',',''))*2)+' = <b>+2R</b>; get stopped out = <b>-1R</b>.')+
   li('Your <b>consistency score</b> rises when wins steadily outweigh losses. Your overall score updates live and after every counted trade.')+'</ul>'+
   '<div class="rs-sub" style="margin-top:12px">Before you place a trade</div><ul class="rs-rules">'+
   li('Set a <b>stop loss within '+(r.stop_deadline_seconds||30)+' seconds</b>, at least <b>'+(r.stop_spread_multiple||8)+'× the spread</b> away. Move it wherever you like, as long as the trade keeps one and the risk stays inside your limit. '+(r.sl_strikes_max||3)+' missing stops end the run.')+
   li('Risk at most <b>'+pc(r.risk_pct||0)+' ('+risk+')</b> per counted trade, and at most <b>'+(r.total_risk_multiple||3)+'×</b> that across all open trades.')+
   li('Profit counts only on trades held <b>'+mins+' minutes</b> or more (a timer shows on each position). Losses always count.')+
   li('After a stop-out, that instrument <b>pauses for '+pause+' minutes</b>.')+'</ul>'+
   '<div class="rs-sub" style="margin-top:12px">Limits that end a run</div><ul class="rs-rules">'+
   li('<b>Daily loss '+pc(r.daily_loss_pct||0)+' ('+of(r.daily_loss_pct||0)+')</b>, measured from your closed balance at 00:00 UTC.')+
   li('<b>Max drawdown '+pc(r.max_drawdown_pct||0)+' ('+of(r.max_drawdown_pct||0)+')</b>, trailing your closed balance.')+
   li('<b>No daily profit cap.</b> Overnight and weekend holding are allowed, but prices can gap past a stop.')+'</ul>';
 }
 // "How Infinity v3 works". Stage 1 is one step with no stop or risk limit; Stages 2-3 prove the edge.
 function guideV3(a,r,start,stage){
  const money=v=>'$'+Number(v).toLocaleString('en-GB',{maximumFractionDigits:2}),pc=v=>Number(v)+'%',of=(pct)=>money(start*Number(pct)/100),li=t=>'<li>'+t+'</li>';
  const ends=li('<b>Daily loss '+pc(r.daily_loss_pct||0)+' ('+of(r.daily_loss_pct||0)+')</b>, measured from your closed balance at 00:00 UTC. Open trades count.')+
   li('<b>Max drawdown '+pc(r.max_drawdown_pct||0)+' ('+of(r.max_drawdown_pct||0)+')</b>, fixed: the floor stays at '+money(start*(1-Number(r.max_drawdown_pct||0)/100))+' and never moves.');
  // Stage 1, and from 10 Dec 2026 (Terms 2.8) a one-step Stage 2: the same simple rules.
  if(stage===1||r.one_step){
   const capUsd=r.daily_profit_cap_pct!=null?of(r.daily_profit_cap_pct):null,days=r.daily_profit_cap_pct?Math.ceil(Number(r.target_pct)/Number(r.daily_profit_cap_pct)):null;
   const lots=r.max_lots_per_order,gold=r.max_lots_per_order_symbols?.XAUUSD,lev=r.leverage||{};
   return '<div class="rs-sub">The goal</div><ul class="rs-rules">'+
    li(r.min_trading_days?'Stage '+stage+' is <b>one step</b>: reach the target over at least <b>'+r.min_trading_days+' winning days</b> without breaking a loss limit, then close every trade. No minimum trades or score.':'Stage '+stage+' is <b>one step</b>: reach the target without breaking a loss limit, then close every trade. No minimum trades, days or score.')+
    (r.min_trading_days?li('A <b>winning day</b> is a UTC day (by closing time) with at least <b>'+of(r.min_day_profit_pct||0)+'</b> ('+pc(r.min_day_profit_pct||0)+') closed profit. You need <b>'+r.min_trading_days+'</b> of them.'):'')+
    li('Profit target <b>'+pc(r.target_pct)+' ('+of(r.target_pct)+')</b> of closed profit.')+
    (capUsd?li('Only <b>'+capUsd+' of profit per day</b> (00:00 to 00:00 UTC, by closing time) counts toward the target, so passing takes at least <b>'+days+' winning days</b>. Losing days count in full.'):'')+
    (stage>1&&r.top3_share!=null?li('Your <b>3 best trades</b> can make at most <b>'+pc(r.top3_share*100)+'</b> of your profit, so a few lucky trades cannot pass on their own.'):'')+
    (stage===2?li('A <b>verified identity</b> to move up to Stage 3.'):'')+'</ul>'+
    '<div class="rs-sub" style="margin-top:12px">How you trade</div><ul class="rs-rules">'+
    li('<b>No stop loss needed</b> and <b>no per-trade risk limit</b>. Size is up to you inside the limits below.')+
    (lots?li('At most <b>'+lots+' lots per order</b>'+(gold?' ('+gold+' on gold)':'')+', <b>'+(r.max_open_and_pending||100)+'</b> open positions and pending orders together, and <b>'+Number(r.max_positions_per_day||2000).toLocaleString('en-GB')+'</b> positions and order requests a day.'):'')+
    li('Leverage <b>1:'+(lev.forex||30)+'</b> on forex, <b>1:'+(lev.metal||15)+'</b> on metals and indices, <b>1:'+(lev.crypto||1)+'</b> on crypto. Margin is usually the real size limit.')+
    (r.no_weekend_holding?li('<b>No weekend holding.</b> Open trades close at <b>Friday 20:45 UTC</b> and new orders open again at Sunday 21:00 UTC.'):'')+'</ul>'+
    '<div class="rs-sub" style="margin-top:12px">Limits that end a run</div><ul class="rs-rules">'+ends+
    (stage===1?li('You can start one new Stage 1 each calendar month.'):'')+'</ul>';
  }
  const need=[],risk=of(r.risk_pct||0),mins=Number(r.min_hold_seconds||300)/60,pause=Number(r.stop_pause_seconds||600)/60,gap=r.group_gap_minutes||15,nb=r.news_blackout_minutes||5;
  need.push('Profit target <b>'+pc(r.target_pct)+' ('+of(r.target_pct)+')</b> of counted profit');
  if(r.min_counted_trades)need.push('At least <b>'+r.min_counted_trades+' counted trades</b> over at least <b>'+(r.min_trading_days||0)+' trading days</b> in this stage');
  if(r.stage_score!=null)need.push('Consistency score <b>'+needTxt(r.stage_score)+'</b> this stage'+(r.lifetime_score!=null?', and <b>'+needTxt(r.lifetime_score)+'</b> across all your Stage 2 and 3 trading, earlier runs included':''));
  if(r.best_day_share!=null)need.push('No single day over <b>'+pc(r.best_day_share*100)+'</b> of your counted profit, and your <b>3 biggest wins</b> at most <b>'+pc(r.top3_share*100)+'</b> of it');
  if(stage===2)need.push('A verified identity to move up to Stage 3');
  return '<div class="rs-sub">The goal</div><ul class="rs-rules">'+li('Show <b>steady results, not luck</b>. You move up the moment <b>every</b> requirement below is met at once, with no open trades.')+need.map(li).join('')+'</ul>'+
   '<div class="rs-sub" style="margin-top:12px">How you are scored</div><ul class="rs-rules">'+
   li('A <b>counted trade</b> is one trade, or several on the same instrument and direction within <b>'+gap+' minutes</b>. They count once and share one risk limit.')+
   li('Its result is <b>R</b>: profit or loss divided by the risk at your opening stop, capped at ±'+(r.score_r_cap||5)+'R.')+
   li('Your <b>consistency score</b> is worked out <b>per trading day</b>: steady winning days raise it; one big day does not.')+
   li('Crypto and JPN225 trades add no counted profit, but their losses count.')+'</ul>'+
   '<div class="rs-sub" style="margin-top:12px">Before you place a trade</div><ul class="rs-rules">'+
   li('Set a <b>stop loss within '+(r.stop_deadline_seconds||30)+' seconds</b>, at least <b>'+(r.stop_spread_multiple||8)+'× the spread</b> away. Move it wherever you like, as long as the trade keeps one.')+
   li('Risk at most <b>'+pc(r.risk_pct||0)+' ('+risk+')</b> per counted trade and <b>'+(r.total_risk_multiple||3)+'×</b> that across open trades. Once you have '+(r.size_jump_min_history||5)+' trades, a new trade can risk at most <b>'+(r.size_jump_multiple||1.5)+'×</b> your usual risk.')+
   li('Profit counts only on trades held <b>'+mins+' minutes</b> or more. Losses always count.')+
   li('Pauses: <b>'+pause+' minutes</b> on an instrument after a stop-out, <b>'+Number(r.cooldown_after_loss_seconds||900)/60+' minutes</b> after any losing trade, and the <b>rest of the day</b> after '+(r.daily_pause_losses||3)+' losing trades or a '+pc(r.daily_pause_pct||2)+' loss.')+
   li('No new orders and no stop or target edits from <b>'+nb+' minutes before to '+nb+' minutes after high-impact news</b> for the instrument’s currencies. No new orders from <b>'+(r.rollover_blackout?.[0]||'21:55')+' to '+(r.rollover_blackout?.[1]||'22:15')+' UTC</b>.')+'</ul>'+
   '<div class="rs-sub" style="margin-top:12px">Limits that end a run</div><ul class="rs-rules">'+ends+'</ul>';
 }
 function openGuide(){const a=account();if(!fam(a))return;
  let d=$('iv2GuideDialog');
  if(!d){d=document.createElement('dialog');d.id='iv2GuideDialog';d.className='rs-dlg';d.setAttribute('aria-labelledby','iv2GuideTitle');
   d.addEventListener('click',e=>{if(e.target.closest('[data-g="close"]'))d.close();});document.body.appendChild(d);}
  d.innerHTML='<div class="rs-hd"><div class="rs-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg></div>'+
   '<div class="rs-tt"><h2 id="iv2GuideTitle">How '+verName(a)+' works</h2><p>Stage '+(a.stage||1)+' · everything you need to trade this account.</p></div><button class="rs-x" type="button" aria-label="Close" data-g="close">&times;</button></div>'+
   '<div class="rs-bd">'+guideHtml(a)+'</div><div class="rs-ft"><button type="button" class="rs-btn pri" data-g="close">Got it</button></div>';
  if(!d.open)d.showModal();
 }
 function render(){updateControls();const a=account();if(!fam(a)){const ov=$('iv2Overall');if(ov)ov.hidden=true;return false;}
  const p=a.infinity_v2,r=p?.rules;if(!r)return false;
  const title=$('ch-title');if(!title)return false;
  title.textContent=verName(a)+' · Stage '+a.stage;
  const st=Number(a.stage),simple=v3(a)&&(st===1||r.one_step===true);
  $('ch-sub').textContent=!v3(a)?'Pass on your results. No minimum days, sessions or waiting period.':simple?(r.min_trading_days?'One step: reach the target over at least '+r.min_trading_days+' winning days, inside the loss limits.':'One step: reach the target inside the loss limits. No minimum trades, days or score.'):st<=3?'Pass on steady results over at least '+(r.min_trading_days||0)+' trading days.':'Your Stage 4 account.';
  let ov=$('iv2Overall');if(!ov){ov=document.createElement('div');ov.id='iv2Overall';$('ch-sub').insertAdjacentElement('afterend',ov);}
  ov.hidden=false;ov.innerHTML=(v3(a)&&needed(r)==null?'':overallHtml(p,a))+'<button type="button" id="iv2GuideBtn" class="iv2-guide">How '+verName(a)+' works →</button>';
  const gb=$('iv2GuideBtn');if(gb)gb.onclick=openGuide;try{if(typeof renderStageChecklist==='function')renderStageChecklist();}catch(_){}
  $('ch-verdict').textContent=p.integrity_hold?'Review required':p.eligible?'Requirements met':'In progress';
  $('ch-bars').innerHTML=metersHtml(a);$('ch-restart').hidden=true;
  $('ch-reqs-rule').textContent='Meet all requirements at the same time, with no open positions or pending orders.';
  const lines=[];
  if(p.scoring_pending)lines.push([false,"Updating the score; advancement waits for the next scoring check."]);
  if(r.target_pct)lines.push([p.counted_profit>=p.target,'Counted profit $'+fmt(p.counted_profit)+' / $'+fmt(p.target)+(r.daily_profit_cap_pct!=null?' (up to $'+fmt(Number(a.starting_balance)*r.daily_profit_cap_pct/100,0)+' a day counts)':'')]);
  if(r.min_counted_trades)lines.push([p.n>=r.min_counted_trades,p.n+' / '+r.min_counted_trades+' counted trades this stage']);
  if(r.min_trading_days)lines.push([p.days>=r.min_trading_days,(p.days||0)+' / '+r.min_trading_days+(simple&&r.min_day_profit_pct?' winning days (at least $'+fmt(Number(a.starting_balance)*r.min_day_profit_pct/100,0)+' closed profit each)':' trading days')]);
  if(r.stage_score!=null)lines.push([p.score>=r.stage_score,'Stage score'+(v3(a)?' (per trading day) ':' ')+fmt(p.score,3)+' / '+r.stage_score]);
  if(r.lifetime_score!=null)lines.push([p.lifetime_score>=r.lifetime_score,'Lifetime score '+fmt(p.lifetime_score,3)+' / '+r.lifetime_score]);
  if(r.combined_score!=null)lines.push([p.combined_score>=r.combined_score,'Combined score '+fmt(p.combined_score,3)+' / '+r.combined_score]);
  if(r.best_day_share!=null)lines.push([p.best_day_share!=null&&p.best_day_share<=r.best_day_share,'Best-day share '+(p.best_day_share==null?'—':fmt(p.best_day_share*100,1)+'%')+' / maximum '+fmt(r.best_day_share*100,0)+'%']);
  if(r.top3_share!=null)lines.push([p.top3_share!=null&&p.top3_share<=r.top3_share,(simple?'Best 3 trades ':'Top 3 wins ')+(p.top3_share==null?'—':fmt(p.top3_share*100,1)+'%')+(simple?' of closed profit':' of counted profit')+' / maximum '+fmt(r.top3_share*100,0)+'%']);
  lines.push([!engineState.open_trades?.length&&!engineState.pending_orders?.length,'Flat: no open positions or pending orders']);
  if(p.integrity_hold)lines.push([false,'Account review required before advancement or payout']);
  if(p.identity_required)lines.push([false,'Verify your identity to move to Stage 3. Your account keeps trading meanwhile.']);
  $('ch-reqs').innerHTML=lines.map(([ok,text])=>'<div class="ch-req"><div class="ch-req-ic '+(ok?'done':'')+'">'+(ok?'✓':'○')+'</div><div class="ch-req-txt">'+esc(text)+'</div></div>').join('');
  $('ch-note').textContent=simple?'Profit above '+r.daily_profit_cap_pct+'% of the starting balance in one UTC day (by closing time) does not count toward the target; losses always count. No stop loss or per-trade risk limit is needed.'+(r.no_weekend_holding?' Open trades close at Friday 20:45 UTC; no weekend holding.':''):
   'Same-instrument, same-direction entries overlap or join within '+r.group_gap_minutes+' minutes as one counted trade. Score uses opening-stop risk, capped at ±'+r.score_r_cap+'R. Winning trades held under '+r.min_hold_seconds/60+' minutes do not count toward targets or payouts; losses always count.'+(v3(a)?' Crypto and JPN225 profit does not count.':'');
  return true;
 }
 function tick(){updateControls();const a=account(),hint=$('iv2Ticket');if(!hint)return;hint.hidden=!fam(a);if(hint.hidden)return;
  const pause=lastQuote?.pause_until?Math.max(0,Math.ceil((Date.parse(lastQuote.pause_until)-Date.now())/1000)):0;
  const rows=engineState.open_trades||[],hold=Number(a.infinity_v2?.rules?.min_hold_seconds||0);
  const timers=!hold?[]:rows.map(t=>{const left=Math.max(0,Math.ceil(hold-(Date.now()-Date.parse(t.opened_at))/1000));return t.symbol+': '+(left?left+'s until profit counts':'hold met');});
  hint.textContent=(lastQuote?.min_stop_distance!=null?'Minimum stop distance: '+Number(lastQuote.min_stop_distance).toPrecision(4)+'. ':'')+(pause?'This instrument resumes in '+pause+'s. ':'')+timers.join(' · ');
  const R=a.infinity_v2?.rules||{},om=$('omHint');if(om&&typeof omMode!=='undefined'&&omMode==='modify')om.textContent=R.stop_required===false?'Move or remove your stop freely. A stop you keep must be at least one spread away.':'Move your stop either way. It cannot be removed, and the risk must stay inside your limit. Minimum distance is '+(R.stop_spread_multiple||8)+' current spreads.';
 }
 function styles(){if($('iv2ScoreCss'))return;const c=document.createElement('style');c.id='iv2ScoreCss';c.textContent=
  '#iv2Overall[hidden]{display:none}#iv2Overall{display:flex;flex-wrap:wrap;align-items:baseline;gap:.35rem .6rem;margin:.55rem 0 .2rem;padding:.55rem .7rem;border:1px solid rgba(37,99,235,.45);border-radius:10px;background:rgba(37,99,235,.10)}'+
  '.iv2-ov-k{font-size:11px;font-weight:600;color:var(--muted,#9ca3af);letter-spacing:.02em}.iv2-ov-v{font-size:20px;font-weight:800;color:#93c5fd;font-variant-numeric:tabular-nums}.iv2-ov-v.ok{color:#34d399}'+
  '.iv2-ov-s{flex-basis:100%;font-size:11px;color:var(--muted,#9ca3af)}'+
  '#iv2ScoreToast{position:fixed;top:96px;left:18px;z-index:9999;min-width:260px;max-width:340px;padding:.7rem .85rem;border:1px solid rgba(37,99,235,.55);border-radius:12px;background:#111317;color:#e5e7eb;box-shadow:0 12px 30px rgba(0,0,0,.45);opacity:0;transform:translateY(-8px);pointer-events:none;transition:opacity .2s,transform .2s}'+
  '#iv2ScoreToast.show{opacity:1;transform:none;pointer-events:auto}.iv2-t-h{display:flex;justify-content:space-between;font-size:11px;font-weight:700;color:#93c5fd;text-transform:uppercase;letter-spacing:.04em}'+
  '.iv2-t-h button{background:none;border:0;color:inherit;font-size:16px;line-height:1;cursor:pointer}.iv2-t-v{font-size:24px;font-weight:800;margin:.15rem 0;font-variant-numeric:tabular-nums}'+
  '.iv2-t-v .up{color:#34d399;font-size:14px}.iv2-t-v .down{color:#f87171;font-size:14px}.iv2-t-s{font-size:12px;color:#9ca3af}'+
  '.iv2-guide{flex-basis:100%;text-align:left;background:none;border:0;padding:2px 0 0;color:#60a5fa;font:700 11.5px var(--font-ui);cursor:pointer}.iv2-guide:hover{text-decoration:underline}'+
  'body.light .iv2-guide{color:#1d4ed8}'+
  'body.light #iv2Overall{background:rgba(37,99,235,.07)}body.light .iv2-ov-v{color:#1d4ed8}body.light .iv2-ov-v.ok{color:#047857}body.light #iv2ScoreToast{background:#fff;color:#111827}body.light .iv2-t-h{color:#1d4ed8}';
  document.head.appendChild(c);}
 function mount(){styles();const mode=document.querySelector('.acct-mode');if(!mode)return;
  const badge=document.createElement('span');badge.id='iv2Badge';badge.hidden=true;badge.style.cssText='font-size:11px;padding:3px 7px;color:#60a5fa';mode.insertAdjacentElement('afterend',badge);
  const button=document.createElement('button');button.id='iv2Switch';button.type='button';button.className='tb-restart';button.hidden=true;button.textContent='Switch to Infinity v2';button.onclick=switchRun;badge.insertAdjacentElement('afterend',button);
  const d=document.createElement('dialog');d.id='iv2SwitchDialog';d.className='rs-dlg';d.innerHTML='<div class="rs-hd"><h2>Switch to Infinity v2</h2><button type="button" class="rs-x" data-close aria-label="Close">×</button></div><div class="rs-bd"><p>This is permanent. Your current balance, loss floors, stage, strikes and held Stage 2 profit carry over. This stage’s v2 trade count and score start from switching.</p><p>Review the current <a href="/infinity-v2.html" target="_blank" rel="noopener">Infinity v2 rules</a> and published Terms before accepting.</p><label><input type="checkbox" data-terms> I accept the Infinity v2 rules and updated Terms.</label><p data-error role="alert"></p></div><div class="rs-ft"><button type="button" class="rs-btn" data-close>Cancel</button><button type="button" class="rs-btn pri" data-accept disabled>Agree and switch</button></div>';
  d.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>d.close());d.querySelector('[data-terms]').onchange=e=>{d.querySelector('[data-accept]').disabled=!e.target.checked;};d.querySelector('[data-accept]').onclick=confirmSwitch;document.body.appendChild(d);
  const hint=document.createElement('div');hint.id='iv2Ticket';hint.hidden=true;hint.className='ch-reqs-rule';/* its own full-width line under the Sell / lot size / Buy row (it used to land inside the lot-size stepper and was squashed) */const row=$('ord-lots')?.closest('.op-trade-row');if(row){hint.style.margin='.55rem 0 .2rem';row.insertAdjacentElement('afterend',hint);}
  window.addEventListener('ipfx-state',()=>{const a=account(),key=a?.id+':'+a?.rules_version;if(key!==lastAccountKey){lastAccountKey=key;refreshStatus();}updateControls();watchScore();});
  refreshStatus();setInterval(()=>{tick();},1000);setInterval(refreshStatus,60000);
 }
 window.ipfxInfinityV2={render,openGuide,minLot,refresh:()=>refreshStatus(true),pause:()=>lastQuote?.pause_until?Math.max(0,Math.ceil((Date.parse(lastQuote.pause_until)-Date.now())/1000)):0,price:p=>{const width=fam(account())?widths.get(p.s):null;if(!width)return p;const mid=Number.isFinite(p.m)?p.m:(p.a+p.b)/2;return {...p,b:mid-width/2,a:mid+width/2,sp:width};},quote:q=>{lastQuote=q;if(q?.symbol&&Number.isFinite(q.spread))widths.set(q.symbol,q.spread);tick();}};
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount);else mount();
})();
