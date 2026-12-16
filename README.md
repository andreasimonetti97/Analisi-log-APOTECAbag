# Analisi Log APOTECAbag

Applicazione web statica (HTML/CSS/JS puri, **100% locale nel browser**) per analizzare file di log di **Loccioni APOTECAbag** (e log testuali generici), identificare errori, allarmi macchina, guasti hardware e loop ripetitivi, ricostruire data e ora locale e spiegare in italiano cosa è successo.

## Funzionalità principali

- **Parser nativo Loccioni APOTECAbag**:
  - Legge l'intestazione di sessione (`Proc`, `Assy`, `User identity`, `Local time`) e calcola automaticamente lo scarto tra `UTC Time` e ora locale, gestendo anche il cambio giorno alla mezzanotte e file multi-sessione.
  - Gestisce righe multilinea e fallback automatico per file di log generici (`.log`, `.txt`).
- **Rilevamento anomalie anche a livello `INFO`**:
  - Intercetta allarmi macchina (`Due to alarm: ...`), task abortiti, guasti driver hardware (es. `Shaker1/2 driver fault`), timeout di arresto task (`Final::StopTasks`), eccezioni `.NET` e livelli `WARN`/`ERROR`/`FATAL`.
- **Raggruppamento loop e correlazione cause → effetti**:
  - Compatta migliaia di righe ripetitive in incidenti leggibili con prima/ultima occorrenza, durata e cadenza.
  - Collega automaticamente gli effetti a cascata (timeout secondari, task rimasti in attesa) all'allarme scatenante sullo stesso thread.
- **Viste integrate**:
  - **Errori spiegati**: diagnosi in italiano, controlli consigliati e righe di contesto (`±2` righe).
  - **Timeline cronologica**: distribuzione oraria delle anomalie ed episodi accorpati.
  - **Log completo**: esploratore paginato per decine di migliaia di righe con ricerca, filtro livello e salto a numero di riga.
- **Esportazione & AI opzionale**:
  - Esporta in **Markdown (`.md`)**, **CSV (`.csv`)**, **Stampa/PDF**, copia prompt compatto per AI o approfondimento diretto tramite propria API key (Gemini / OpenAI).

## Utilizzo

Apri direttamente `index.html` nel browser (non richiede installazione né server), oppure avvia un server statico locale:

```bash
python3 -m http.server 8080
```

Tutti i file caricati vengono elaborati esclusivamente nella memoria del browser.
