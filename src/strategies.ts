import { universe, type Intent, type MarketSession, type Snapshot } from "./broker";
import { relativeVolume,rsi14 } from "./indicators";
import type { Series } from "./market";
import { newYork,nyInstant } from "./time";
import {terminal} from "./risk";
export type Bar=Series["intervals"][string][number];
export const strategies=["orb","resistance"] as const;
export type Strategy=typeof strategies[number];
export type Plan={strategy:Strategy;symbol:string;bar:string;expires:number;exitAt:number;entry:number;stop:number;targets:number[];source:string;level:number;rvol:number};
export const modes=["analysis-only","approval-required","paper-auto"] as const;
export function executionMode(){
  const mode=process.env.TRADINGSIM_EXECUTION_MODE;
  if(mode===undefined || mode==="") return "legacy";
  if(!modes.some(x=>x===mode)) throw Error("Modalità di esecuzione non valida");
  return mode;
}
export function allowedStrategies(){
  return strategies.filter(s=>(process.env.TRADINGSIM_STRATEGIES??"").split(",").map(v=>v.trim()).includes(s));
}
const quarter=900000;
export function validBar(b:Bar){
  return Number.isFinite(Date.parse(b.t)) && [b.o,b.c,b.l,b.h].every(n=>Number.isFinite(n)&&n>0) &&
    b.h>=Math.max(b.o,b.c) && b.l<=Math.min(b.o,b.c);
}
export function setups(bars:Bar[]){
  if(bars.length<22 || bars.some(b=>!validBar(b))) return [];
  const last=bars.at(-1)!, prev=bars.at(-2)!, past=bars.slice(-21,-1);
  const avg=past.reduce((s,b)=>s+b.c,0)/20;
  const rsi=rsi14(bars.map(b=>b.c))!;
  const out:string[]=[];
  if(last.c>Math.max(...past.map(b=>b.h))) out.push("breakout-20");
  if(prev.c<=avg && last.c>avg) out.push("recupero-SMA20");
  if(rsi<30) out.push("RSI-oversold");
  if(rsi14(bars.slice(0,-1).map(b=>b.c))!<30 && last.c>prev.h) out.push("oversold-bounce");
  if(last.o>prev.h || last.o<prev.l) out.push("gap");
  const flag=past.slice(-4);
  if(flag[0].c>past.at(-8)!.c*1.05 && flag.slice(1).every((b,i)=>b.h<=flag[i].h && b.l>past.at(-8)!.c) && last.c>flag[0].h) out.push("bull-flag");
  return out;
}
export type EntryFilter = { code: string; reason: string; actual?: number|string; required?: number|string };
export function entryPlan(series:Series,session:MarketSession,now:Date,allowed:readonly Strategy[], research=false,
    reason?:(text:string, filter:EntryFilter)=>void):Plan|undefined{
  const blocked=(code:string, text:string, actual?:number|string, required?:number|string):undefined => {
    reason?.(text,{code,reason:text,actual,required});
    return undefined;
  };
  if(newYork(now).date!==session.date) return blocked("session_date","Data della seduta diversa",newYork(now).date,session.date);
  if(!research && !universe.some(s=>s===series.symbol)) return blocked("universe","Titolo fuori dall’universo Paper");
  if(!research && series.source!=="Alpaca IEX") return blocked("feed_source","Fonte non valida per gli ingressi",series.source,"Alpaca IEX");
  if(series.error) return blocked("feed_error","Serie prezzi non verificabile");
  if(series.intervalErrors?.["15Min"]) return blocked("feed_15m","Feed 15 min non verificabile");
  if(series.intervalErrors?.["1Day"]) return blocked("feed_daily","Feed giornaliero non verificabile");
  const open=+nyInstant(session.date,session.open), close=+nyInstant(session.date,session.close);
  if(!(open+2*quarter<=+now)) return blocked("entry_early","Finestra non ancora aperta",undefined,"30 min dopo l’apertura USA");
  if(!(+now<close-quarter)) return blocked("entry_late","Finestra di ingresso finita",undefined,"prima degli ultimi 15 min USA");
  const completed=(bars:Bar[],duration:number)=>bars.filter(b=>Date.parse(b.t)+duration<=+now);
  const all=completed(series.intervals["15Min"]??[],quarter);
  const daily=completed(series.intervals["1Day"]??[],86400000).filter(b=>newYork(new Date(b.t)).date<session.date);
  for (const [label,bars] of [["15 min",all],["giornaliere",daily]] as const) {
    for (const [i,b] of bars.entries()) {
      if(!validBar(b)) return blocked("invalid_bar","Candela non valida",label);
      if(i>0 && Date.parse(b.t)<=Date.parse(bars[i-1].t))
        return blocked("bar_order","Candele fuori ordine o duplicate",label);
    }
  }
  const today=all.filter(b=>Date.parse(b.t)>=open);
  if(today.length<2) return blocked("intraday_count","Candele chiuse di seduta insufficienti",today.length,">= 2");
  const gap = today.findIndex((b,i)=>Date.parse(b.t)!==open+i*quarter);
  if(gap>=0) return blocked("intraday_gap","Serie 15 min discontinua dall’apertura",gap+1,"sequenza di candele senza buchi");
  if(daily.length<20) return blocked("daily_count","Storico giornaliero insufficiente",daily.length,">= 20");
  const dailyAge = +now-Date.parse(daily.at(-1)!.t);
  if(dailyAge>5*86400000) return blocked("daily_old","Storico giornaliero datato",dailyAge/86400000,"<= 5 giorni");
  const last=today.at(-1)!, prev=today.at(-2)!, at=Date.parse(last.t)+quarter;
  let volumeIssue: {kind:"history"|"latest"; count:number}|undefined;
  const rvol=relativeVolume(all,(kind,count)=>{volumeIssue={kind,count};});
  const age = (+now-at)/60_000;
  if(+now-at>5*60000) return blocked("candle_old","Ultima candela chiusa troppo datata",age,"<= 5 min");
  if(rvol===null) {
    if(volumeIssue?.kind==="history") return blocked("rvol_history","Volume relativo: storico di volumi validi insufficiente",volumeIssue.count,">= 10");
    return blocked("rvol_latest","Volume relativo: volume dell’ultima candela mancante o non valido",undefined,"volume corrente positivo");
  }
  if(rvol<1.5) return blocked("rvol_low","Volume relativo sotto soglia",rvol,">= 1,5×");
  if(last.c*(last.v??0)<100000) return blocked("turnover_low","Controvalore della candela sotto soglia", last.c*(last.v??0),">= 100.000 USD");
  if(last.c<1) return blocked("price_low","Prezzo sotto soglia",last.c,">= 1 USD");
  const atr=daily.slice(-14).reduce((sum,b,i)=>{const prior=daily[daily.length-15+i].c;
    return sum+Math.max(b.h-b.l,Math.abs(b.h-prior),Math.abs(b.l-prior));},0)/14;
  if(!(atr>0)) return blocked("atr_invalid","Volatilità ATR non positiva",atr,"> 0");
  if(!(atr/last.c<=0.08)) return blocked("atr_high","Volatilità ATR/prezzo troppo alta",100*atr/last.c,"<= 8%");
  for(const strategy of allowed){
    const level=strategy==="orb"?today[0].h:Math.max(...daily.slice(-20).map(b=>b.h));
    if(prev.c>level) {blocked("already_above","La candela precedente era già sopra il livello",prev.c,`<= ${level}`);continue;}
    if(last.c<=level) {blocked("breakout_under","Chiusura non sopra il livello",last.c,`> ${level}`);continue;}
    if(last.c<=last.o) {blocked("body_not_bullish","La candela non ha chiuso sopra la sua apertura",last.c,`> ${last.o}`);continue;}
    if(last.o>prev.c*1.02) {blocked("opening_gap","Gap di apertura della candela troppo ampio",100*(last.o/prev.c-1),"<= 2%");continue;}
    const entry=Math.ceil(last.c*100)/100;
    const support=strategy==="orb"?today[0].l:prev.l;
    const stop=Math.floor(Math.max(entry*.97,entry-atr,support-.01)*100)/100;
    const distance=entry-stop;
    if(distance<entry*.002) {blocked("stop_too_close","Stop troppo vicino",100*distance/entry,">= 0,2%");continue;}
    if(distance>entry*.031) {blocked("stop_too_far","Stop troppo lontano",100*distance/entry,"<= 3,1%");continue;}
    return {symbol:series.symbol,strategy,level,entry,stop,targets:[1,2,3].map(r=>Math.round((entry+r*distance)*100)/100),
      rvol,bar:last.t,exitAt:close-quarter,expires:Math.min(at+5*60000,close-quarter),source:series.source};
  }
}
export function capacity(p:Plan,s:Snapshot,intents:Intent[],now:Date):number{
  const equity=Number(s.account.equity), prior=Number(s.account.last_equity);
  const clock=Date.parse(s.clock.timestamp);
  if(!(s.clock.is_open && !s.account.trading_blocked && Math.abs(+now-clock)<=60000 && now.getTime()<=p.expires &&
    prior>0 && equity>prior*.99 && p.entry>p.stop && p.stop>0 && p.targets[1]-p.entry>=1.999*(p.entry-p.stop))) return 0;
  if(s.positions.filter(x=>Number(x.qty)>0).length>=5) return 0;
  if(s.positions.some(x=>x.symbol===p.symbol || Number(x.qty)<0)) return 0;
  const day=newYork(now).date;
  if (intents.some(i=>i.plan && i.plan.symbol===p.symbol && i.plan.bar===p.bar)) return 0;
  const journal=intents.filter(i=>i.order.side==="buy" && newYork(new Date(i.attemptedAt)).date===day);
  const recent=s.orders.filter(o=>o.side==="buy" && (!o.submitted_at || newYork(new Date(o.submitted_at)).date===day));
  if(new Set([...journal.map(i=>i.id),...recent.map(o=>o.client_order_id)]).size>=3) return 0;
  if(journal.some(i=>!i.plan || i.submissionRejection) || recent.some(o=>!journal.some(i=>i.id===o.client_order_id))) return 0;
  const pending=s.orders.filter(o=>o.side==="buy"&&!terminal.has(o.status));
  if(pending.some(o=>o.symbol===p.symbol || !(Number(o.limit_price)>0))) return 0;
  const reserved=pending.reduce((sum,o)=>sum+Math.max(0,Number(o.qty)-Number(o.filled_qty))*Number(o.limit_price),0);
  const exposure=s.positions.reduce((sum,x)=>sum+Math.abs(Number(x.market_value)),0)+reserved;
  const loss=p.entry-p.stop+p.entry*.002;
  const used=journal.reduce((sum,i)=>sum+i.order.qty*(i.plan!.entry-i.plan!.stop+i.plan!.entry*.002),0);
  const budget=Math.min(equity*.0025,prior*.01-Math.max(0,prior-equity)-used);
  const qty=Math.floor(Math.min(budget/loss,(equity*.2-exposure)/p.entry,(Number(s.account.cash)-reserved)/p.entry,Number(s.account.buying_power)/p.entry));
  return Number.isSafeInteger(qty)?Math.max(0,qty):0;
}
