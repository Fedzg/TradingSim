# Confronto offline: orari fissi o arrivo della candela

**Solo ricerca.** Questo comando non usa credenziali, rete, stato del worker, Telegram o API di ordini. Non modifica Docker, scheduler e soglie. Copiare eventuali archivi autorizzati in una directory privata fuori dal repository.

```sh
bun test tests/timing-shadow.test.ts
bun src/timing-shadow.ts /percorso/privato/SPY.json 5 0
```

Gli ultimi argomenti sono il costo/slippage ipotetico in punti base **per lato** e la latenza comune di revisione in millisecondi. Eseguire confronti con più ritardi realistici. Il riferimento, se non si specificano gli orari osservati, è la funzione del calendario usata dal worker; controlli saltati per riavvio, provider o manutenzione non sono ricostruiti.

### Dati richiesti

- Un file per titolo dell'universo Paper, con `symbol`, `source: "Alpaca IEX"`, `daily` e `sessions`.
- Candele ordinate con `t` (inizio, UTC ISO con Z), `o`, `h`, `l`, `c`, `v`, `availableAt` (prima disponibilità effettiva). `daily` richiede almeno 20 candele pubblicate; includere anche sedute intraday precedenti per il volume relativo. Il codice non riempie i buchi con dati futuri.
- L'array facoltativo `extended` contiene le candele 15 minuti di contesto (pre/post-market o sedute di riscaldamento non elencate). Non genera controlli né eseguiti. Per replicare il volume relativo, includere lo stesso contesto IEX del worker: usa finestre di 5/75 giorni e massimo 48 barre per intervallo.
- Ogni seduta ha `date` (New York), `open` e `close` in ora di New York, `bars`, e opzionalmente `fixedChecks` (orari effettivi UTC), `through` (limite UTC per la seduta parziale), `quotes` (serie ordinata di `{at,bid,ask}`).
- Se manca il timestamp di prima disponibilità, usare ipotesi distinte, ad esempio chiusura + 0/30/120 secondi e dichiararlo nei risultati; OHLC salvati a posteriori possono includere revisioni e non dimostrano quali valori fossero visibili allora. Le fixture sono sintetiche e non dimostrano redditività.

### Come leggere il risultato

L'analisi usa gli stessi filtri ORB/Resistance, considerati **separatamente**. Mostra valutazioni, segnali distinti e motivi; non allenta le soglie. Con una serie bid/ask sufficientemente fitta, simula un limite eseguibile dopo la decisione, mentre il segnale non è scaduto, fino a un ingresso riempito per seduta/strategia. Usa spread osservato e costo per lato, stop o target 2R, o uscita a tempo. Non usa massimo/minimo della candela per inferire un riempimento avvenuto prima della decisione.

Senza quote adeguate, i segnali non sono trade: non attribuire loro P&L. `netR`, drawdown chiuso e win rate sono null quando non ci sono trade chiusi. `R` è il rischio iniziale per trade; questi non sono rendimenti in dollari né risultati del conto Paper. La simulazione non replica capitale condiviso, limiti di portafoglio, revisore, snapshot delle notizie, commissioni separate, latenza reale d'esecuzione o liquidità in coda. Usare più sedute e dati fuori campione prima di proporre modifiche; più segnali non sono prova di più vincite.

