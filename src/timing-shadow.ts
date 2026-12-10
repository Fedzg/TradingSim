import {entryPlan, validBar, type Bar, type Plan, type Strategy} from "./strategies";
import {nyInstant, rome, validDate, wakeTimes} from "./time";
import {universe, type MarketSession} from "./broker";

const quarter = 900_000;
type Visible = Bar & {availableAt: string};
type Quote = {at: string; bid: number; ask: number};
type Session = MarketSession & {bars: Visible[]; quotes?: Quote[]; fixedChecks?: string[]; through?: string};
export type TimingTape = {symbol: string; source: "Alpaca IEX"; daily: Visible[]; extended?: Visible[]; sessions: Session[]};
type Mode = "fixed"|"onClosedBar";
const iso = (ms: number) => new Date(ms).toISOString();
function stamp(value: string) {
  const ms = Date.parse(value);
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) || !validDate(value.slice(0,10)) || !Number.isFinite(ms))
    throw Error("Timestamp UTC non valido");
  return ms;
}
function barRows(rows: Visible[], duration: number) {
  if (!Array.isArray(rows) || rows.some((b,i) => !validBar(b) ||
      (i>0 && stamp(b.t)<=stamp(rows[i-1].t)) || stamp(b.availableAt)<stamp(b.t)+duration))
    throw Error("Candela duplicata, fuori ordine o disponibile prima della chiusura");
}
function marketBounds(s: Session) {
  if (!validDate(s.date) || ![s.open,s.close].every(t=>/^([01]\d|2[0-3]):[0-5]\d$/.test(t)))
    throw Error("Seduta non valida");
  const open=+nyInstant(s.date,s.open), close=+nyInstant(s.date,s.close);
  if (open>=close || (close-open)%quarter!==0) throw Error("Durata seduta non valida");
  return {open,close};
}
function fixedChecks(s: Session, open: number, close: number) {
  if (s.fixedChecks) return s.fixedChecks.map(stamp);
  const due=new Set(wakeTimes(new Date(open),s).filter(x=>x.slot!=="09:00"&&x.slot!=="12:30").map(x=>x.time));
  const result=[];
  // Use UTC instants to match production's Rome schedule, including NY/EU DST mismatch.
  for(let at=open;at<close;at+=60_000) if(due.has(rome(new Date(at)).time)) result.push(at);
  return result;
}
function visibleTimes(s: Session,open: number,close: number) {
  // A late earlier candle can repair a hole, but an intraday bar emits at most one arrival event.
  return [...new Set(s.bars.map(b=>stamp(b.availableAt)).filter(at=>at>=open&&at<close))].sort((a,b)=>a-b);
}
function simulate(plan: Plan, quotes: Quote[], placed: number,bps: number) {
  const slip=bps/10000;
  // Strictly after evaluation: no fill at the decision timestamp or from a bar's earlier high/low.
  const entry=quotes.find(q=>stamp(q.at)>placed && stamp(q.at)<=plan.expires && q.ask*(1+slip)<=plan.entry);
  if(!entry) return {state:"unfilled" as const};
  const fill=entry.ask*(1+slip);
  for(const q of quotes) {
    if(stamp(q.at)<=stamp(entry.at)) continue;
    const time=stamp(q.at)>=plan.exitAt;
    const stop=q.bid<=plan.stop;
    const target=q.bid*(1-slip)>=plan.targets[1];
    if(!time && !stop && !target) continue;
    const exit=Math.min(q.bid*(1-slip),target&&!time&&!stop?plan.targets[1]:Infinity);
    return {state:"closed" as const, closedAt:q.at, enteredAt:entry.at,
      exit:stop?"stop":time?"time":"target", netR:(exit-fill)/(plan.entry-plan.stop)};
  }
  return {state:"open" as const, enteredAt:entry.at};
}
export function compareTiming(tape: TimingTape,{bps=5,reviewMs=0}:{bps?:number;reviewMs?:number}={}) {
  if (!Number.isFinite(bps)||bps<0||bps>100 || !Number.isSafeInteger(reviewMs)||reviewMs<0||reviewMs>600_000)
    throw Error("Costi o latenza non validi");
  if (!universe.some(s=>s===tape.symbol)||tape.source!=="Alpaca IEX" || !Array.isArray(tape.sessions)||tape.sessions.length<1)
    throw Error("Serve un titolo Paper e un archivio Alpaca IEX");
  barRows(tape.daily,86_400_000);
  for(const [i,s] of tape.sessions.entries()) {
    const {open,close}=marketBounds(s);
    if(i>0&&s.date<=tape.sessions[i-1].date) throw Error("Sedute duplicate o fuori ordine");
    barRows(s.bars,quarter);
    if (s.bars.some(b=>stamp(b.t)<open || stamp(b.t)+quarter>close || (stamp(b.t)-open)%quarter!==0))
      throw Error("Candela non allineata alla seduta");
    if (s.quotes && (!Array.isArray(s.quotes)||s.quotes.some((q,i)=>stamp(q.at)<open||stamp(q.at)>=close||
        (i>0&&stamp(q.at)<=stamp(s.quotes![i-1].at))||!Number.isFinite(q.bid)||!Number.isFinite(q.ask)||q.bid<=0||q.ask<q.bid)))
      throw Error("Quote non valide, duplicate o fuori seduta");
    if(s.fixedChecks && (!Array.isArray(s.fixedChecks) || s.fixedChecks.some((at,i)=>stamp(at)<open||stamp(at)>=close||
        (i>0&&stamp(at)<=stamp(s.fixedChecks![i-1]))))) throw Error("Orari osservati non validi");
  }
  const extended=tape.extended??[];
  barRows(extended,quarter);
  const bounds=tape.sessions.map(marketBounds);
  if(extended.some(b=>bounds.some(({open,close})=>stamp(b.t)>=open&&stamp(b.t)<close)))
    throw Error("Candela di contesto sovrapposta a una seduta analizzata");
  const history=[...tape.sessions.flatMap(s=>s.bars),...extended].sort((a,b)=>stamp(a.t)-stamp(b.t));
  const strategies: Strategy[]=["orb","resistance"];
  const evalAt=(s: Session,at: number,strategy: Strategy,onFilter?:(code:string)=>void)=>{
    const bars=history.filter(b=>stamp(b.availableAt)<=at&&stamp(b.t)+quarter<=at&&stamp(b.t)>=at-5*86_400_000).slice(-48);
    const daily=tape.daily.filter(b=>stamp(b.availableAt)<=at&&stamp(b.t)>=at-75*86_400_000).slice(-48);
    return entryPlan({symbol:tape.symbol,source:tape.source,updated:iso(at),intervals:{"1Day":daily,"15Min":bars}},
      s,new Date(at),[strategy],false,(_,filter)=>onFilter?.(filter.code));
  };
  function arm(strategy: Strategy,mode: Mode) {
    const filters: Record<string,number>={};
    const trades: {date:string;closedAt:string;enteredAt:string;exit:string;netR:number}[]=[];
    const sessions=tape.sessions.map(s=>{
      const {open,close}=marketBounds(s);
      const through=s.through?stamp(s.through):close;
      const times=(mode==="fixed"?fixedChecks(s,open,close):visibleTimes(s,open,close)).filter(at=>at<=through);
      const quotes=s.quotes?.filter(q=>stamp(q.at)<=through);
      let signals=0, reviewBlocked=0, unfilled=0, unmodelled=0, openAtEnd=0, busyUntil=0, filled=false;
      const seen=new Set<string>();
      for(const at of times) {
        const plan=evalAt(s,at,strategy,code=>filters[code]=(filters[code]??0)+1);
        if(!plan||seen.has(plan.bar)) continue;
        seen.add(plan.bar);
        signals++;
        if(filled||at<=busyUntil) continue; // Same model on both arms: one filled entry/session/strategy.
        const placed=at+reviewMs;
        if(placed>through){unmodelled++;continue;}
        const reviewed=placed<=plan.expires&&evalAt(s,placed,strategy);
        if(!reviewed || reviewed.bar!==plan.bar) {reviewBlocked++;continue;}
        if(!quotes?.length) {unmodelled++;continue;}
        const result=simulate(reviewed,quotes,placed,bps);
        busyUntil=reviewed.expires;
        if(result.state==="unfilled"){if(through>=reviewed.expires) unfilled++;else unmodelled++;continue;}
        filled=true;
        if(result.state==="open"){openAtEnd++;continue;}
        trades.push({date:s.date,...result});
      }
      return {date:s.date,through:iso(through),checkTimes:times.map(iso),checks:times.length,signals,reviewBlocked,unfilled,unmodelled,openAtEnd};
    });
    let pnl=0,peak=0,drawdown=0;
    for(const t of trades) {pnl+=t.netR;peak=Math.max(peak,pnl);drawdown=Math.max(drawdown,peak-pnl);}
    return {mode,filters,sessions,checks:sessions.reduce((s,x)=>s+x.checks,0),
      signals:sessions.reduce((s,x)=>s+x.signals,0),closed:trades.length,
      unmodelled:sessions.reduce((s,x)=>s+x.unmodelled,0),openAtEnd:sessions.reduce((s,x)=>s+x.openAtEnd,0),
      wins:trades.filter(t=>t.netR>0).length,
      losses:trades.filter(t=>t.netR<0).length,flat:trades.filter(t=>t.netR===0).length,
      winRate:trades.length?trades.filter(t=>t.netR>0).length/trades.length:null,
      netR:trades.length?pnl:null,maximumDrawdownR:trades.length?drawdown:null,trades};
  }
  return {mode:"offline-shadow-no-orders",symbol:tape.symbol,source:tape.source,bpsPerSide:bps,reviewMs,
    calculation:"Per titolo e strategia separati, rischio unitario e massimo un ingresso eseguito per seduta; risultato ipotetico in R, non P&L Alpaca.",
    limitations:"Non replica capitale, concorrenza tra simboli, revisore, notizie, commissioni separate, guasti o eseguiti reali; le quote sono campioni, non garanzia di esecuzione. Il drawdown riguarda solo trade chiusi.",
    comparisons:strategies.map(strategy=>({strategy,fixed:arm(strategy,"fixed"),onClosedBar:arm(strategy,"onClosedBar")}))};
}

if(import.meta.main) {
  const [, , path, bps, reviewMs]=process.argv;
  if(!path) throw Error("Uso: bun src/timing-shadow.ts ARCHIVIO.json [costo-bps-per-lato] [latenza-revisione-ms]");
  console.log(JSON.stringify(compareTiming(await Bun.file(path).json(),{bps:bps===undefined?5:Number(bps),reviewMs:reviewMs===undefined?0:Number(reviewMs)}),null,2));
}

