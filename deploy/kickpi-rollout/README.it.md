# Aggiornamento locale KickPi (Paper)

Questo strumento è per l'installazione ARM64 esistente con progetto Compose
`tradingsim` e servizio `worker`. Non concede accesso permanente a Docker
né accesso remoto amministrativo. Eseguirlo dalla console del KickPi,
con `sudo` locale, dopo avere revisionato lo script e i due SHA completi.
Non comunicare la password di sudo. Lo script non la legge.

## Preflight e applicazione

1. Da una copia Git separata, verificare che la revisione autorizzata sia
   quella testata e produrre `git archive REVISIONE_COMPLETA src > release.tar`.
   Confrontare `sha256sum release.tar` con il manifest calcolato dall'albero
   pubblicato e revisionato. Non tarballare un checkout con modifiche locali.
2. Rilevare l'immagine in uso, senza stampare configurazione o segreti:
   `sudo docker inspect -f '{{.Image}}' tradingsim-worker-1`. Confrontarla
   con il digest della versione già verificata. Non accettare un digest
   diverso senza diagnosticarlo.
3. Per la sola verifica, senza invocare Docker build o ricreare il servizio:

   ```sh
   sudo /usr/bin/python3 -I deploy/kickpi-rollout/rollout.py \
     --archive release.tar --archive-sha256 SHA256_RELEASE \
     --revision SHA_GIT_COMPLETO --base-image sha256:SHA256_BASE
   ```

4. Solo con esito positivo, eseguire lo stesso comando aggiungendo `--apply`.
   In settimana, evitare la seduta USA con un margine prima e dopo (nel
   fuso di New York, dalle 09:10 alle 16:20) e le sveglie. Non usare durante
   recuperi o controlli manuali del worker. La sessione valida presuppone che
   orologio e fuso siano corretti.

L'helper pretende un solo worker Paper sano, verifica il modello Compose,
il digest, il riferimento di rollback e l'albero sorgente; l'unico cambio
ammesso nel modello è l'immagine. Riutilizza l'immagine locale verificata,
con `--pull=false` e rete disattivata per i passi di build; la verifica
isolata del footer non monta segreti o volumi e non invoca lo scheduler.
Verifica sia il commit OCI sia il commit stampato nel resoconto.

Prima di ricreare il worker salva l'override precedente in
`/etc/tradingsim-kickpi/compose.entry-times.rollback-REVISIONE.yaml`
(il suffisso è il prefisso SHA della candidata).
Se la ricreazione o la verifica fallisce, tenta di rimettere l'override e
l'immagine precedenti sugli **stessi** volumi. Non esegue ripristini di
snapshot, non lancia sveglie di prova e non pubblica messaggi di prova.
Se il rollback non è verificato, assiste un amministratore sul posto:
nessun altro tentativo automatico.

Il monitor in sola lettura ha un'installazione distinta; non concedere al
monitor accesso al socket Docker, a sudo o alle credenziali Paper/Telegram.
Il confronto a candela chiusa non va abilitato nel worker operativo.

## Test mirati

`python3 -m unittest discover -s deploy/kickpi-rollout -v`

I test simulano Docker e verificano blocco nelle fasce protette, patch
atomica, percorsi tar, identità, preflight, applicazione e rollback. Il vero
health check operativo e la disponibilità locale dell'immagine richiedono
il preflight sul KickPi con sudo.

## Sequenza per attivare anche la diagnostica locale

Preparare separatamente i file dalla revisione **esatta** dell'exporter in
`deploy/kickpi-diagnostics/` e verificare SHA256 di script, unità e
archivio sorgente. Per l'installazione coordinata:

1. Eseguire il preflight sopra senza `--apply`. Se fallisce, non modificare
   servizi o file amministrativi per aggirarlo.
2. Installare i soli file espressamente documentati dall'exporter, come
   root e con i file di configurazione non scrivibili dal gruppo.
   Prima di installare, rifiutare file preesistenti di origine o
   contenuto diversi. Ricaricare systemd ed eseguire il servizio una volta.
3. Controllare che `/run/tradingsim-diagnostics/telemetry.json` sia un file
   regolare recente in proprietà `root:kickpi` e modo `0640`, che lo
   schema sia quello previsto e lo stato sia `ok`. Non stampare il file
   per il collaudo. Se questo non riesce, lasciare il worker invariato.
   Abilitare il timer, senza disattivare il monitor preesistente.
4. Eseguire il rollout con `--apply`. Dopo la verifica del container,
   aggiornare la telemetria e confrontare lo SHA dell'app con l'etichetta OCI.
   Questo è un collaudo in sola lettura, non una sveglia di trading.

Il confronto offline delle strategie rimane indipendente dalla sequenza
di attivazione. I risultati della simulazione non sono eseguiti del broker.
