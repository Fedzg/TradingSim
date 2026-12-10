import {shortReport} from "./report-text";
const italian=new Intl.DateTimeFormat("it-IT",{timeZone:"Europe/Rome",dateStyle:"short",timeStyle:"short"});
const goldLine = /^([\w% /-]+) · (Spot OTC|CFD broker|COMEX|NYMEX|Indice dollaro ICE|Rendimento %) · (.+)$/;
const goldSession: Record<string, string> = {
  "aperta secondo il feed": "seduta aperta (feed)",
  "chiusa secondo il feed": "seduta chiusa (feed)",
  "finestra di seduta; apertura non confermata": "apertura non confermata",
  "sessione non verificabile": "seduta non verificabile",
};

function goldMobile(lines: string[]) {
  // Keep the full report in the archive; compact only the Telegram presentation.
  const next=lines.indexOf("PROSSIMO CONTROLLO"), end=lines.indexOf("OPERAZIONI");
  const knownSummary=end>=0 && lines[end+1]==="Nessun ordine inviato: briefing informativo.";
  if(next>=0 && end>next) lines.splice(next,end-next);
  if(knownSummary) {
    const index=lines.indexOf("OPERAZIONI");
    lines.splice(index,2);
    lines.splice(1,0,"Solo informativo · nessun ordine previsto");
  }
  return lines.filter(line=>!/^Min\/max seduta|^Volume seduta|^Scenari |^\d+[mhd] · |^VWAP seduta/.test(line))
    .flatMap(line=>{
      const match=line.match(goldLine);
      if(!match) return [line];
      const [,name,venue,rest]=match;
      const fields=rest.split(" · ");
      if(fields.length===5 && /^\d{4}-\d\d-\d\dT/.test(fields[2])) {
        const [source,price,at,quality,session]=fields;
        return [`• ${name}: ${price.trim()}`, `  ${source} · ${venue} · ${at} · ${quality} · ${goldSession[session] ?? session}`];
      }
      return [`• ${name}: ${rest} (${venue})`];
    }).join("\n").trimEnd().split("\n");
}

export function mobileReport(kind:string,original:string){
  let lines=original.split("\n");
  if(kind==="gold") lines=goldMobile(lines);
  return lines.map(line=>(kind === "chiusura" ? line : shortReport(line,320))
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g,t=>italian.format(new Date(t))+" Roma")
    .replaceAll("sessione 24/7 · sessione 24/7","sessione 24/7")).join("\n");
}
