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
  const end=lines.indexOf("OPERAZIONI");
  const knownSummary=end>=0 && lines[end+1]==="Nessun ordine inviato: briefing informativo.";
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

const decimal = new Intl.NumberFormat("it-IT", { maximumFractionDigits: 20 });
const numberText = (value: string) => Number.isFinite(Number(value)) ? decimal.format(Number(value)) : value;
const sourceUrl = /^https:\/\/[^\s]+$/u;
const urlOrTime = /https:\/\/[^\s]+|\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)\b/g;
const dates = (line: string) => line.replace(urlOrTime, value => {
  if (value.startsWith("https://")) return value;
  const time = Date.parse(value);
  return Number.isFinite(time) ? italian.format(time) + " Roma" : value;
});

function leadWithSection(lines: string[], title: string) {
  // Only arrange the known report shape: a date line, one blank, then this heading.
  if (lines[1] !== "" || lines[2] !== title) return lines;
  const end = lines.indexOf("", 3);
  if (end < 0) return lines;
  return [title, ...lines.slice(3, end), "", lines[0], ...lines.slice(end)];
}

function orderMobile(lines: string[]) {
  if (!lines[1]?.startsWith("Stato: ")) return lines;
  const quantities = lines[2]?.match(/^Quantità richiesta: ([\d.]+)\. Quantità eseguita: ([\d.]+)\.$/);
  const rest = quantities ? [`Quantità richiesta: ${numberText(quantities[1])}. Quantità eseguita: ${numberText(quantities[2])}.`, ...lines.slice(3)] : lines.slice(2);
  return [lines[1], lines[0], "", ...rest.flatMap(line =>
    /^(Motivo dell’ordine|ID): /.test(line) ? ["", line] : [line])];
}

function knownStrategyField(value: string) {
  const match = value.match(/^(ingresso|stop|target 2R|quantità|perdita teorica|RVOL) ([+-]?[\d.]+)( USD)?$/);
  if (!match) return value.startsWith("candela ") ? "Candela: " + value.slice(8) : value === "Alpaca IEX" ? "Fonte: Alpaca IEX" : value;
  const [, label, valueText, suffix] = match;
  const name = label === "RVOL" ? "Volume relativo" : label[0].toUpperCase()+label.slice(1);
  return `${name}: ${numberText(valueText)}${suffix ?? ""}`;
}

function detachLastSource(line: string) {
  const m = line.match(/^(.*?) +((?:https:\/\/)[^\s]+)$/u);
  return m && sourceUrl.test(m[2]) ? [m[1], "", m[2]] : [line];
}

function strategyMobile(lines: string[]) {
  // Only the two producer templates for a complete Paper plan use these fields.
  return lines.flatMap(line => {
    const plan = line.match(/^(.*?)(?: · |: |\. )(orb|resistance) · Alpaca IEX · candela (.+)$/u);
    if (plan) {
      const [, outcome, strategy, rest] = plan;
      const fields = ("Alpaca IEX · candela "+rest).split(" · ").map(knownStrategyField);
      return [outcome, `Strategia: ${strategy === "orb" ? "ORB" : "Resistenza"}`, "", ...fields];
    }
    const review = line.match(/^((?:Respinto|Approvato) dal revisore): ([^·]+) · (.+)$/u);
    if (review) return [`${review[1]}: ${review[2].trim()}`, "", "Motivo: " + review[3]];
    return detachLastSource(line);
  });
}

function newsMobile(lines: string[]) {
  return lines.flatMap(line => {
    // The verified-news producer places its sole HTTPS link before outcome metadata.
    const news = line.match(/^(.*?) — ([^\r\n]+?), (\d{4}-\d\d-\d\dT[^, ]+), (https:\/\/\S+) · (.+)$/u);
    if (news && sourceUrl.test(news[4])) {
      const [, analysis, provider, published, link, status] = news;
      return [analysis, "", status, `Pubblicato: ${published}`, `Fonte: ${provider}`, link];
    }
    if (line.startsWith("Possibile impatto: ") || line.startsWith("Fonte: ")) return ["", line];
    return detachLastSource(line);
  });
}

function watchMobile(lines: string[]) {
  if (lines[1] === "Aggiunto alla watchlist. Solo monitoraggio.")
    return [lines[1], lines[0], ...lines.slice(2).flatMap(line => [line.startsWith("Motivo finale: ") ? "" : undefined, line]
      .filter((item): item is string => item !== undefined))];
  return lines;
}

function readablyGrouped(lines: string[]) {
  // Split known dense paragraphs only at existing line boundaries, not within a reason or URL.
  return lines.flatMap(line =>
    /^(Possibile impatto:|Strumenti Paper da valutare:|Avviso informativo\.|↑ Possibile rialzo|↓ Possibile ribasso)/u.test(line)
      ? ["", line] : [line]);
}

export function mobileReport(kind: string | undefined, original: string) {
  let lines=original.split(/\r?\n/);
  switch (kind) {
    case "gold": lines=goldMobile(lines); break;
    case "ordine": lines=orderMobile(lines); break;
    case "strategia": lines=strategyMobile(lines); break;
    case "notizia":
    case "notizia-operativa": lines=readablyGrouped(newsMobile(lines)); break;
    case "watchlist": lines=watchMobile(lines); break;
    case "allarmi": lines=lines.flatMap(line => line.startsWith("⚠ ") ? ["", "• " + line.slice(2)] : [line]); break;
    case "resoconto": lines=leadWithSection(lines, "Esito della sveglia"); break;
    case "chiusura": lines=leadWithSection(lines, "Operazioni Paper della giornata"); break;
    case "scenario-grafici": lines=readablyGrouped(lines); break;
    case "mercato": lines=readablyGrouped(lines.flatMap(detachLastSource)); break;
  }
  return lines.map(line => dates(line).replaceAll("sessione 24/7 · sessione 24/7","sessione 24/7"))
    .join("\n").replace(/\n{3,}/g,"\n\n").trim();
}
