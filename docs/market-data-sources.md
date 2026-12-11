# Dati di riferimento gratuiti

- Il worker Paper continua a usare **Alpaca IEX** per candele e quotazioni. Nessun fallback SIP, Yahoo, Twelve Data, SEC o CME per autorizzare ordini.
- Nel briefing, Twelve Data indica l’età del timestamp, non una misura della latenza. FRED distingue la data dell’osservazione dall’ora di pubblicazione. CME collega ai calendari per GC, MGC, CL, MCL e BZ: la pagina non identifica da sola il contratto attivo. Non si aggiunge alcuna sottoscrizione CME.
- I depositi recenti SEC EDGAR sono riportati separatamente se esiste una cache fresca già raccolta. Senza configurazione della raccolta, resta il link all’archivio ufficiale. Non vengono inviati contatti o aggiunte credenziali automaticamente.
- Il confronto SIP storico è **solo ricerca**. Per confrontarlo con IEX, richiedere su entrambi lo stesso strumento, intervallo di 15 minuti, finestra di seduta conclusa e rettifica; leggere tutte le pagine, allineare per timestamp e confrontare copertura e volume separatamente. Non sostituire le barre mancanti nel worker con SIP differito né mescolare storico e volume corrente di feed diversi. Un campione storico non misura quando le barre sono diventate visibili in tempo reale.

Riferimenti: [Alpaca market data](https://docs.alpaca.markets/us/docs/about-market-data-api) · [SEC EDGAR](https://www.sec.gov/search-filings) · [FRED DGS10](https://fred.stlouisfed.org/series/DGS10).
