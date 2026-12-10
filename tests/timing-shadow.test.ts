import {expect, test} from "bun:test";
import {compareTiming, type TimingTape} from "../src/timing-shadow";
import {dateOffset,nyInstant} from "../src/time";

const stamp=(time:number)=>new Date(time).toISOString();
function fixture(): TimingTape {
  const date="2026-12-10",open="09:30",close="16:00",start=+nyInstant(date,open);
  const daily=Array.from({length:25},(_,i)=>{
    const ts=+nyInstant(dateOffset(date,i-25),"00:00");
    return {t:stamp(ts),availableAt:stamp(ts+86_400_000),o:99,c:99,h:100,l:98,v:20_000};
  });
  const bars=Array.from({length:26},(_,j)=>{
    const ts=start+j*900_000;
    return {t:stamp(ts),availableAt:stamp(ts+930_000),o:j>10?101:99.1,c:j>=10?101:99,
      h:j===0?100:j>=10?101.3:99.7,l:j>10?100.5:98.8,v:j===10?3000:1000};
  });
  const t=Date.parse(bars[10].availableAt);
  return {symbol:"SPY",source:"Alpaca IEX",daily,sessions:[{date,open,close,bars,quotes:[
    {at:stamp(t-1000),bid:100.90,ask:100.95}, {at:stamp(t),bid:100.90,ask:100.95},
    {at:stamp(t+30_000),bid:100.50,ask:100.55},{at:stamp(t+60_000),bid:105.50,ask:105.55}
  ]}]};
}

test("same rules: closure event catches a signal outside the fixed slots; quotes strictly after availability",()=>{
  const tape=fixture(), result=compareTiming(tape);
  expect(result.mode).toBe("offline-shadow-no-orders");
  for(const a of result.comparisons) {
    expect(a.fixed.sessions[0].checkTimes).toEqual(["2026-12-10T15:02:00.000Z","2026-12-10T17:30:00.000Z","2026-12-10T20:32:00.000Z"]);
    expect(a.fixed.closed).toBe(0);
    expect(a.onClosedBar.closed).toBe(1);
    expect(a.onClosedBar.netR).toBeGreaterThan(0);
    expect(a.onClosedBar.trades[0].enteredAt).toBe(tape.sessions[0].quotes![2].at);
  }
  expect(compareTiming(tape,{bps:0}).comparisons[0].onClosedBar.netR!).toBeGreaterThan(result.comparisons[0].onClosedBar.netR!);
  expect(compareTiming(tape,{reviewMs:5*60_000}).comparisons[0].onClosedBar.sessions[0].reviewBlocked).toBe(1);
});

test("modelled outcomes unavailable without forward bid/ask; use only explicitly visible candles",()=>{
  const tape=fixture(), session=tape.sessions[0];
  delete session.quotes;
  session.fixedChecks=[stamp(Date.parse(session.bars[10].availableAt)-1)];
  const result=compareTiming(tape).comparisons[0];
  expect(result.fixed.signals).toBe(0);
  expect(result.onClosedBar.signals).toBe(1);
  expect(result.onClosedBar.unmodelled).toBe(1);
  expect(result.onClosedBar.netR).toBeNull();
  expect(result.onClosedBar.maximumDrawdownR).toBeNull();
  expect(result.onClosedBar.winRate).toBeNull();
  session.bars[10].availableAt=session.bars[10].t;
  expect(()=>compareTiming(tape)).toThrow(/prima della chiusura/);
});

test("US early close and different DST offsets use production calendar logic",()=>{
  const make=(date:string,close:string)=>({date,open:"09:30",close,bars:[]});
  const result=compareTiming({symbol:"SPY",source:"Alpaca IEX",daily:[],
    sessions:[make("2026-03-16","16:00"),make("2026-11-27","13:00")]});
  expect(result.comparisons[0].fixed.sessions[0].checkTimes).toEqual(["2026-03-16T14:02:00.000Z","2026-03-16T17:30:00.000Z","2026-03-16T19:32:00.000Z"]);
  expect(result.comparisons[0].fixed.sessions[1].checkTimes).toEqual(["2026-11-27T15:02:00.000Z","2026-11-27T17:30:00.000Z"]);
});

test("partial session suppresses future checks and quote outcomes",()=>{
  const tape=fixture(),session=tape.sessions[0];
  session.through=session.bars[10].availableAt;
  const r=compareTiming(tape).comparisons[0];
  expect(r.fixed.sessions[0].checks).toBe(1);
  expect(r.onClosedBar.signals).toBe(1);
  expect(r.onClosedBar.closed).toBe(0);
  expect(r.onClosedBar.unmodelled).toBe(1);
});

test("warm-up and extended hours provide context but never trigger checks",()=>{
  const tape=fixture(),session=tape.sessions[0];
  const open=+nyInstant(session.date,session.open);
  tape.extended=Array.from({length:14},(_,i)=>{
    const at=open-(14-i)*900_000;
    return {t:stamp(at),availableAt:stamp(at+900_001),o:99,c:99,h:100,l:98,v:10_000};
  });
  const result=compareTiming(tape).comparisons[0];
  expect(result.onClosedBar.sessions[0].checks).toBe(25);
  expect(result.onClosedBar.filters.rvol_low).toBeGreaterThan(0);
  expect(result.onClosedBar.signals).toBe(0);
  tape.extended.push(session.bars[0]);
  expect(()=>compareTiming(tape)).toThrow(/sovrapposta/);
});

