# Analisi Log APOTECAbag

Applicazione web statica (**100% locale nel browser**) per analizzare file di log **Loccioni APOTECAbag** e (opzionalmente) incrociarli in locale con gli **schemi elettrici PDF EPLAN** della macchina.

## Funzionalità principali

- **Sezione dedicata *Fail di Dosaggio***:
  - Estrae scarti e fallimenti di dosaggio (`Part::SetOutcome` con `rejected: True` / `outcomeCode`, `CheckInjection::Evaluate`), lotto, farmaco, sacca sorgente/finale, volume target, peso misurato vs fascia di tolleranza (riconoscendo sovradosaggio e sottodosaggio) e contesto scatenante immediatamente precedente.
  - Mostra le statistiche di produzione (dosaggi OK, fail/scarti, tasso di successo, lotti rilevati).
- **Sezione dedicata *Fail Tecnici* con soluzione proposta in italiano**:
  - Rileva allarmi macchina (`DiagnosticMessage::OnFired`, `Due to alarm:`), allarmi Robot (`AutoHome failed`, `Gripper State Error`, `NOT READY`), guasti driver (`Shaker1/2`), `Modbus`, `STOP BUTTON`, errori stampante ed eccezioni `.NET`, filtrando automaticamente il rumore benigno di avvio/chiusura.
  - Compatta i loop ripetitivi per episodio/giorno, correla gli effetti a cascata e propone una **soluzione operativa in italiano** per ogni guasto tecnico.
- **Lettore locale Schema Elettrico PDF (EPLAN)**:
  - Trascina qualsiasi revisione di schema elettrico `.pdf` direttamente nella pagina insieme ai `.log`: l'indicizzazione avviene **100% nel browser tramite PDF.js** (nessun PDF o dato tecnico viene mai inviato online).
  - Incrocia automaticamente le sigle e i sottosistemi con Distinta Base (BOM) e fogli elettrici, con anteprima zoomabile del foglio PDF direttamente dentro la pagina.
- **Timeline cronologica, Log completo ed Esportazione**:
  - Switch istantaneo **Ora Locale / UTC**, esploratore log paginato, esportazione **Markdown (`.md`)**, **CSV (`.csv`)**, stampa PDF e approfondimento AI opzionale.

## Privacy

Tutti i file `.log` e `.pdf` caricati restano esclusivamente nella memoria del browser dell'utente e non vengono mai trasmessi a server esterni.
