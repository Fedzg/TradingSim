# Diagnostica locale di TradingSim Paper sul KickPi

Il timer aggiorna `/run/tradingsim-diagnostics/telemetry.json` ogni 5 minuti. È un file locale
`root:kickpi` (0640) in una directory 0750, sostituito atomicamente. Non servono password salvate,
accesso al socket Docker, appartenenza al gruppo `docker` o regole sudo per chi legge il file.
L'exporter non gestisce ordini, non fa richieste Internet, non riavvia il worker, non scrive nel
suo volume e non espone nessuna porta. Può convivere con l'attuale monitor.

## Installazione con l'amministratore del KickPi

Usare un commit preciso, verificato e revisionato. Copiare prima i file da installare in
una directory controllata e non scrivibile da utenti senza privilegi, non avviare uno
script root direttamente da un checkout modificabile e non scaricare/eseguire URL come root.
Questi comandi presuppongono una shell amministrativa locale e che `SRC` punti alla
copia revisionata di questa directory.

```sh
getent group kickpi
install -d -o root -g root -m 0755 /usr/local/libexec
install -o root -g root -m 0755 "$SRC/export.py" /usr/local/libexec/tradingsim-diagnostics.py
install -o root -g root -m 0644 "$SRC/tradingsim-diagnostics.service" /etc/systemd/system/
install -o root -g root -m 0644 "$SRC/tradingsim-diagnostics.timer" /etc/systemd/system/
systemd-analyze verify /etc/systemd/system/tradingsim-diagnostics.{service,timer}
systemctl daemon-reload
systemctl enable --now tradingsim-diagnostics.timer
systemctl start tradingsim-diagnostics.service
```

Dalla sessione **non privilegiata**:

```sh
systemctl is-active tradingsim-diagnostics.timer
stat -c '%U:%G %a %s' /run/tradingsim-diagnostics/telemetry.json
python3 -m json.tool /run/tradingsim-diagnostics/telemetry.json
```

Il timer non avvia Docker quando è spento. Per sospendere l'exporter, l'amministratore
può disabilitare solo `tradingsim-diagnostics.timer` con `systemctl disable --now`.
Un eventuale ultimo file rimasto in `/run` è una fotografia storica, non uno stato live.
Dopo l'installazione l'automazione giornaliera dovrebbe verificare freschezza e schema prima
di considerarlo; quando è più vecchio di 15 minuti o `status` non è `ok`, non inferire assenza di errori.

## Schema 1

- `worker`: stato e health Docker, ora di avvio, riavvii, SHA da etichetta OCI e JSON effettivo
  dell'app. `revision_match: null` significa che manca almeno una fonte, non conferma né disallineamento.
- `wakes`: ultimo risultato salvato per ciascuna sveglia, ID orario interno distinto dall'orario pianificato a Roma.
  `started_at` e `finished_at` sono UTC e restano null quando la fonte non li registra. Le versioni
  precedenti non registravano sempre l'avvio e, per l'oro, l'orario pianificato nel file di health.
  Un timestamp di completamento non è convertito in un avvio. Il file `run.lock` è un indicatore,
  non la prova che un processo sia ancora attivo.
- `log_correlation: wake_time_window` indica un'unica registrazione del log tra avvio e fine.
  `slot_only` su worker vecchi collega solo l'ID: non certifica l'invocazione automatica.
  Nei casi ambigui (più riavvii manuali/automatici con la stessa chiave) non indovina.
  I filtri esportano titolo/strategia, stato, codice e, se presente e validato, valore e soglia.
  I dettagli precedenti al log strutturato restano `legacy_unknown`. Le motivazioni e gli errori in testo
  libero diventano categorie controllate; `other` significa categoria non riconosciuta e non esporta il testo.
- `providers`: contatori locali e stato di pausa riportato da ciascun budget locale; `not_paused`
  non prova che il fornitore sia raggiungibile. `news_cache` descrive solo stato e ultimo successo della cache.
- `orders`: al massimo 96 intenti locali negli ultimi 7 giorni più il giorno corrente. Una quantità
  eseguita arriva da un'osservazione broker già persistita e deve coincidere con intento, titolo e lato:
  non è un elenco completo di ordini del conto o di singole esecuzioni. Non esporta ID broker, ID account,
  saldi, credenziali, ordini esterni, richieste al modello, notizie, ambiente, indirizzi o testo grezzo.
  Il registro locale non contiene un ledger sufficiente per attribuire con certezza entrate/uscite, P&L,
  vittorie o perdite. I due campi di copertura riportano tale assenza, non zero. Anche il marcatore di
  bracket chiuso può significare zero esecuzioni, quindi non viene contato come operazione chiusa.

La configurazione riconosciuta è un solo container chiamato `tradingsim-worker-1` con etichette Compose
`tradingsim/worker`, un volume Docker locale Compose `tradingsim/state` senza mount speciali,
montato in `/var/lib/tradingsim` e con i record nella sottodirectory `state`. Il percorso del volume
è verificato sotto `/var/lib/docker/volumes`. L'unica eccezione è il volume locale già migrato `tradingsim_state_windows_02c55c1`,
    selezionato esclusivamente dallo stesso mount del worker: solo per quel nome sono
    ammesse etichette Compose mancanti (non etichette contraddittorie). Driver, percorso
    canonico e opzioni restano vincolati. Installazioni diverse non vengono lette per tentativi.
L'unità conserva il minimo accesso necessario per leggere i permessi del volume, limita tempi, memoria
e rete; il socket è accessibile **solo** al servizio fisso. Non esegue comandi dentro il container:
legge solo metadati Docker e la piccola risorsa app `/app/src/build-identity.json` come tar controllato
senza estrarla. Gli input non sono fidati (niente symlink, hard link, FIFO o record fuori limite).
La telemetria descrive quanto registrato dal worker e non attesta l'integrità di un worker compromesso.

## Verifica senza Docker privilegiato

```sh
python3 -I deploy/kickpi-diagnostics/test_export.py -v
systemd-analyze verify deploy/kickpi-diagnostics/tradingsim-diagnostics.{service,timer}
```

Le prove simulano Docker, il broker e i file del volume. La prova finale sul KickPi resta l'avvio
dell'unità da parte dell'amministratore, seguito dalla verifica in sola lettura del file.
