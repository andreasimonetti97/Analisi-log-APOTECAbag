/**
 * APOTECAbag Diagnostics & Root-Cause Correlation Engine
 * Tailored for Loccioni.ApotecaBag (Aulos framework) logs + generic text logs.
 * Recognizes INFO-level machine alarms, DiagnosticMessage::OnFired alarms (Robot,
 * Emergency Stop, Printer, Stations), hardware/Modbus/driver faults, .NET exceptions,
 * filters benign lifecycle WARN/INFO noise, groups repetitive loops & multi-container
 * errors, correlates cascading secondary effects, and generates clear Italian reports.
 */
(function (global) {
  'use strict';

  // Routine INFO messages that must never be flagged as anomalies
  const BENIGN_INFO_PATTERNS = [
    /^LivePartsHistory Deleted \d+ row/i,
    /^Traces Deleted \d+ row/i,
    /^LogLiveParts Deleted \d+ row/i,
    /^Device:\s*\d+;\s*request:/i,
    /^[A-Z]$/,
    /^UVLampClean\s+Condition\s+1:/i,
    /^Alarm restored\./i,
    /^Wait instance mutex with time out/i,
    /^Station '[^']+' changed its state from/i,
    /^[^|]+\|\s*Stop required due to/i,
    /^AUDIT:/i,
    /Aborted\.\s*Exiting from state$/i
  ];

  // Routine APOTECAbag lifecycle/dev messages logged at WARN level that are NOT real errors
  function isBenignLifecycleWarn(entry, firstLine) {
    const src = entry.source || '';
    const mth = entry.method || '';
    if (src === 'Logger' && (mth === 'LogFolder' || mth === 'GlobalMinimumLevel')) return true;
    if (src === 'RoslynScriptExecutor' && mth === 'ClearCache') return true;
    if (src === 'EnumEditorMapper' && mth === '.ctor') return true;
    if (src === 'BootCatalog' && (mth === 'TryDestroy' || mth === 'Destroy')) return true;
    if (src === 'WorkingLotService' && /No lot is running/i.test(firstLine)) return true;
    return false;
  }

  function canonicalAlarmSignature(alarmId, alarmMsg) {
    if (/stopped\+by\+software|stopped by software/i.test(alarmId + ' ' + alarmMsg)) {
      return 'STATION_STOP_BY_SOFTWARE';
    }
    if (alarmId.includes('ALARM+ROBOT+IN+ERROR')) {
      return `ALARM_CANON|${alarmId}|${(alarmMsg || '').trim().toLowerCase()}`;
    }
    return `ALARM_CANON|${alarmId}`;
  }

  // Known task / module translations for clear Italian descriptions
  const TASK_LABELS = {
    clean: 'pulizia / sanificazione',
    uvlampclean: 'sanificazione con lampada UV',
    skippablestorezoneclean: 'pulizia zona stoccaggio (StoreZoneClean)',
    resetcarriers: 'reset carrier / navette',
    resetting: 'reset generale macchina',
    alarm: 'gestione allarme',
    switchon: 'accensione',
    switchoff: 'spegnimento',
    shaking: 'agitazione (shaker)',
    loading: 'caricamento',
    unloading: 'scaricamento',
    compounding: 'allestimento / preparazione',
    dosing: 'dosaggio',
    weighing: 'pesatura',
    homing: 'azzeramento assi (homing)',
    calibration: 'calibrazione',
    initialization: 'inizializzazione'
  };

  function humanTaskName(raw) {
    if (!raw) return 'operazione di macchina';
    const last = raw.split('.').pop();
    const key = last.toLowerCase().replace(/[^a-z]/g, '');
    return TASK_LABELS[key] || raw;
  }

  function formatDurationIT(ms) {
    if (!ms || ms < 1000) return 'istantaneo (<1s)';
    const totalSec = Math.round(ms / 1000);
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const parts = [];
    if (days > 0) parts.push(`${days}g`);
    if (hours > 0) parts.push(`${hours}h`);
    if (mins > 0) parts.push(`${mins}m`);
    if (days === 0 && hours === 0 && secs > 0) parts.push(`${secs}s`);
    return parts.join(' ') || '<1s';
  }

  function formatCadenceIT(count, spanMs) {
    if (count <= 1 || !spanMs || spanMs <= 0) return 'evento singolo';
    const avgSec = spanMs / 1000 / (count - 1);
    if (avgSec < 1) return `~${Math.round(1000 / Math.max(avgSec * 1000, 1))} volte/sec`;
    if (avgSec < 90) return `circa ogni ${Math.round(avgSec)}s`;
    if (avgSec < 3600) return `circa ogni ${Math.round(avgSec / 60)} min`;
    return `circa ogni ${(avgSec / 3600).toFixed(1)}h`;
  }

  function truncate(str, max) {
    if (!str) return '';
    return str.length > max ? str.slice(0, max - 1) + '…' : str;
  }

  function normalizeMessageSignature(text) {
    return (text || '')
      .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '<TS>')
      .replace(/\b0x[0-9a-f]+\b/gi, '<HEX>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
      .replace(/\b\d+(?:\.\d+)?\b/g, '<N>')
      .trim()
      .slice(0, 120);
  }

  /**
   * Explain an APOTECAbag alarm code/description in clear, direct Italian.
   */
  function explainAlarmDetail(component, alarmCode, alarmDesc, taskType, taskCode) {
    const lowerDesc = (alarmDesc || '').toLowerCase();
    const lowerCode = (alarmCode || '').toLowerCase();
    const taskLabel = humanTaskName(taskType || taskCode);

    let title = `Allarme ${component}${taskType ? ` — Task ${taskType} interrotto` : ''}`;
    let whatHappened = '';
    let checks = [];

    if (lowerDesc.includes('not able to turn on') || lowerCode.includes('switchon')) {
      title = `Mancata accensione ${component} (blocco ${taskLabel})`;
      whatHappened =
        `La macchina ha tentato di eseguire il ciclo di ${taskLabel} (${taskCode || component}), ma il componente/utenza ${component} non è riuscito ad accendersi ("${alarmDesc}"). ` +
        `Non ricevendo conferma di accensione, l'automazione ha abortito immediatamente il task generando l'allarme ${alarmCode}.`;
      checks = [
        `Verificare lo stato fisico e l'alimentazione del dispositivo/utenza siglata ${component} nello schema elettrico APOTECAbag (es. lampada UV, relè, fusibile o sezionatore).`,
        `Controllare che eventuali interblocchi di sicurezza (sportelli, carter, pulsante di consenso UV o emergenza) non stiano impedendo il comando di accensione.`,
        `Verificare il sensore/feedback di ritorno che conferma al PLC l'avvenuta accensione di ${component}.`
      ];
    } else if (lowerDesc.includes('not able to turn off') || lowerCode.includes('switchoff')) {
      title = `Mancato spegnimento ${component} (blocco ${taskLabel})`;
      whatHappened =
        `Durante il ciclo di ${taskLabel} (${taskCode || component}), il dispositivo ${component} non ha confermato lo spegnimento ("${alarmDesc}"), costringendo il sistema ad abortire il task.`;
      checks = [
        `Verificare il relè o contattore associato a ${component} (possibile contatto incollato o feedback bloccato).`,
        `Controllare lo stato del segnale di ingresso sul PLC relativo a ${component}.`
      ];
    } else if (lowerDesc.includes('stop button pressed') || lowerCode.includes('stop+button+pressed')) {
      title = 'Pulsante di arresto / emergenza premuto (STOP BUTTON)';
      whatHappened =
        `È stato premuto il pulsante fisico di STOP / arresto macchina ("${alarmDesc}"). L'automazione ha immediatamente interrotto le movimentazioni in corso e messo in arresto di sicurezza le stazioni.`;
      checks = [
        `Verificare se la pressione del pulsante STOP è stata volontaria (intervento operatore) o accidentale.`,
        `Ripristinare il pulsante di arresto/emergenza, verificare l'area di lavoro (sportelli e robot) ed eseguire la procedura di reset macchina.`
      ];
    } else if (lowerDesc.includes('autohome failed')) {
      title = 'Allarme Robot: azzeramento automatico fallito (AutoHome failed)';
      whatHappened =
        `Il robot ha segnalato un errore durante la procedura di azzeramento automatico ("${alarmDesc}"). Il braccio robotico non è riuscito a tornare nella posizione di Home prevista.`;
      checks = [
        `Controllare visivamente che nella camera di lavoro non ci siano ostacoli, flaconi/sacche caduti o interferenze lungo la traiettoria del robot.`,
        `Verificare lo stato del controller robot (eventuali collisioni, assi non abilitati o emergenza attiva) e ripetere il reset/homing.`
      ];
    } else if (lowerDesc.includes('gripper state error')) {
      title = 'Allarme Robot: errore stato pinza (Gripper State Error)';
      whatHappened =
        `Il robot ha rilevato uno stato anomalo della pinza di presa ("${alarmDesc}"): la pinza non risulta nella posizione aperta/chiusa attesa o non ha agganciato correttamente il pezzo.`;
      checks = [
        `Verificare che sulla pinza del robot non sia rimasto incastrato un flacone, una sacca o un cappuccio.`,
        `Controllare pressione aria / sensori di finecorsa apertura-chiusura del gripper e cablaggio sul polso robot.`
      ];
    } else if (lowerDesc.includes('not ready to move after resetting')) {
      title = 'Robot non pronto al movimento dopo il reset';
      whatHappened =
        `Dopo il comando di reset errore (RobotResetError), il robot non è tornato pronto a muoversi ("${alarmDesc}"). Finché il controller robot resta bloccato, anche i cicli di reset carrier falliscono.`;
      checks = [
        `Verificare sul controller del robot se è rimasto un allarme hardware attivo (es. motori spenti, emergenza/sicurezze aperte, errore gripper o collisione).`,
        `Controllare eventuali errori precedenti nel log (es. AutoHome failed, Gripper State Error o STOP BUTTON PRESSED).`
      ];
    } else if (lowerDesc.includes('not ready to end mission')) {
      title = 'Robot non pronto a concludere la missione';
      whatHappened =
        `Durante l'esecuzione di una missione robot (RobotExecuteMission), il robot non ha confermato il completamento entro lo stato atteso ("${alarmDesc}"), bloccando il ciclo di lavoro o il reset carrier.`;
      checks = [
        `Verificare se il robot si è fermato a metà traiettoria per un allarme, una collisione, un errore pinza o una pressione del pulsante STOP.`,
        `Controllare lo stato della stazione di destinazione e il segnale di handshake tra PLC e controller robot.`
      ];
    } else if (lowerDesc.includes('not ready to execute mission')) {
      title = 'Robot non pronto ad avviare la missione';
      whatHappened =
        `Il software ha richiesto al robot di avviare una nuova missione (RobotExecuteMission), ma il robot non era in stato pronto ("${alarmDesc}").`;
      checks = [
        `Verificare che il robot abbia completato il reset/homing e che non siano presenti allarmi attivi sul controller o sugli sportelli di sicurezza.`,
        `Controllare se era rimasta appesa una missione precedente non conclusa.`
      ];
    } else if (lowerDesc.includes('motor error') || lowerCode.includes('motor+error')) {
      const target = /printer/i.test(component) ? `motore rotazione stampante (${component})` : `motore ${component}`;
      title = `Errore motore su ${target}`;
      whatHappened =
        `L'azionamento del ${target} ha segnalato un errore motore ("${alarmDesc}"), impedendo la corretta rotazione/movimentazione del gruppo.`;
      checks = [
        `Controllare eventuali inceppamenti meccanici del gruppo ${component} (es. etichette incastrate, rotazione bloccata).`,
        `Verificare stato LED del drive motore, alimentazione e cavi nel quadro elettrico.`
      ];
    } else if (/(timeout|time out|not reached|position|axis|move|home)/i.test(lowerDesc + ' ' + lowerCode)) {
      title = `Errore movimento / timeout ${component}`;
      whatHappened =
        `Il ciclo di ${taskLabel} (${taskCode || component}) è stato interrotto perché ${component} non ha completato l'operazione nei tempi o nella posizione attesa ("${alarmDesc}").`;
      checks = [
        `Controllare eventuali ostruzioni meccaniche, inceppamenti o finecorsa sul gruppo ${component}.`,
        `Verificare azionamento motore, encoder e stato dei sensori.`
      ];
    } else if (/(pressure|vacuum|air|flow|filter|hepa|airflow)/i.test(lowerDesc + ' ' + lowerCode)) {
      title = `Allarme pressione / flusso aria su ${component}`;
      whatHappened =
        `Il ciclo di ${taskLabel} è stato bloccato da un'anomalia di pressione, vuoto o flusso aria rilevata su ${component} ("${alarmDesc}").`;
      checks = [
        `Verificare la linea aria compressa/vuoto, i filtri e la chiusura corretta degli sportelli della camera di lavoro.`,
        `Controllare il pressostato o trasduttore ${component}.`
      ];
    } else if (/(door|hatch|safety|interlock|emergency|estop|e-stop)/i.test(lowerDesc + ' ' + lowerCode)) {
      title = `Allarme sicurezza / sportello (${component})`;
      whatHappened =
        `L'operazione è stata fermata perché è intervenuto un controllo di sicurezza o uno sportello/interblocco risulta aperto su ${component} ("${alarmDesc}").`;
      checks = [
        `Verificare che tutti gli sportelli, i carter e i pulsanti di emergenza siano correttamente chiusi e ripristinati.`,
        `Controllare il microinterruttore/sensore di sicurezza ${component}.`
      ];
    } else {
      whatHappened =
        `Il sistema ha generato l'allarme "${alarmDesc}" sul modulo ${component} (codice: ${alarmCode}).`;
      checks = [
        `Individuare il componente ${component} sullo schema elettrico/meccanico di APOTECAbag e verificarne lo stato.`,
        `Controllare lo storico allarmi sull'interfaccia operatore (HMI) e le righe immediatamente precedenti nel log.`
      ];
    }

    return { title, whatHappened, checks };
  }

  /**
   * Classify a single parsed log entry. Returns null if the entry is routine/normal.
   */
  function classifyEntry(entry) {
    const msg = entry.message || '';
    const firstLine = msg.split('\n')[0].trim();
    const level = entry.level;
    const src = entry.source || '';
    const mth = entry.method || '';

    // Skip DEBUG / TRACE and audit trail / normal state-exit messages
    if (level === 'DEBUG' || level === 'TRACE') return null;
    if (src === 'AuditTrailService') return null;
    if (/Aborted\.\s*Exiting from state$/i.test(firstLine)) return null;

    // 0. Filter known benign APOTECAbag lifecycle WARNs
    if (level === 'WARN' && isBenignLifecycleWarn(entry, firstLine)) return null;

    // 1. DiagnosticMessage::OnFired (Structured Aulos Alarms & StationStopAlarms!)
    if (src === 'DiagnosticMessage' && mth === 'OnFired') {
      // 1a. StationStopAlarm (8 stations stopped simultaneously by software — group together!)
      const sm = firstLine.match(/^StationStopAlarm fired\.\s*ID = ([^\s]+)\s+Source = ([^\s]+)\s+Message = (.+?)\s+FireTime =/i);
      if (sm) {
        return {
          signature: 'STATION_STOP_BY_SOFTWARE',
          severity: 'warning',
          category: 'Arresto Stazioni',
          role: 'consequence',
          component: 'Stazioni macchina',
          code: 'StationStopAlarm',
          title: 'Stazioni macchina fermate dal software',
          whatHappened:
            `Le stazioni di processo (BagDoser, VialDoser, Caroselli, Shaker, Scarico sacche/rifiuti) sono state arrestate dal software ("stopped by software") in seguito a uno STOP o allarme di sistema.`,
          checks: [
            `Verificare l'allarme principale scattato nello stesso istante (es. STOP BUTTON PRESSED, errore Robot o allarme macchina): questo arresto è una reazione di protezione automatica.`
          ],
          shortLabel: 'Arresto automatico stazioni da software',
          extraDetail: sm[2]
        };
      }

      // 1b. Standard Alarm fired
      const am = firstLine.match(/^Alarm fired\.\s*ID = ([^\s]+)\s+Source = ([^\s]+)\s+Message = (.+?)\s+FireTime =/i);
      if (am) {
        const alarmId = am[1].trim();
        const alarmSrc = am[2].trim();
        const alarmMsg = am[3].trim();

        // Cascading wrapper: "Due to alarm: ..." on Bench.Resetting or Bench.Tasks.ResetCarriers
        if (/^Due to alarm:/i.test(alarmMsg)) {
          const taskLabel = humanTaskName(alarmSrc);
          const inner = alarmMsg.replace(/^Due to alarm:\s*/i, '').trim();
          return {
            signature: `CASCADE_BENCH_ALARM|${alarmSrc}|${inner.split(':')[0]}`,
            severity: 'warning',
            category: 'Blocco Procedura',
            role: 'consequence',
            component: alarmSrc,
            code: alarmId,
            title: `Procedura ${taskLabel} bloccata da allarme`,
            whatHappened: `La procedura di ${taskLabel} (${alarmSrc}) non ha potuto completarsi a causa dell'allarme: "${truncate(inner, 200)}".`,
            checks: [
              `Risolvere prima l'allarme originario indicato nel messaggio, poi ripetere la procedura di ${taskLabel}.`
            ],
            shortLabel: `${alarmSrc} bloccato: ${truncate(inner, 90)}`
          };
        }

        // Bench.Alarm: A task didn't stop in the specific maximum time / Time out elapsed
        if (alarmSrc === 'Bench.Alarm') {
          const isMaxTime = /didn't stop in the specific maximum time/i.test(alarmMsg);
          return {
            signature: `BENCH_ALARM|${normalizeMessageSignature(alarmMsg)}`,
            severity: 'warning',
            category: 'Timeout Arresto Task',
            role: 'consequence',
            component: 'Bench.Alarm',
            code: alarmId,
            title: isMaxTime
              ? 'Allarme: un task non si è fermato entro il tempo massimo'
              : 'Allarme Bench.Alarm: timeout scaduto',
            whatHappened: `La gestione allarmi (${alarmSrc}) ha segnalato "${alarmMsg}" perché un task operativo non ha completato l'arresto nei tempi previsti.`,
            checks: [
              `Controllare gli eventi immediatamente precedenti (es. UVLampClean fermo in attesa o pulsante STOP) per identificare quale task è rimasto bloccato.`
            ],
            shortLabel: `Bench.Alarm: ${alarmMsg}`
          };
        }

        // Primary machine alarm (Robot, STOP BUTTON, PrinterRotationDrive, 21TA11, etc.)
        const component = alarmSrc.split('.')[0] || alarmId.split('.')[0];
        const explained = explainAlarmDetail(component, alarmId, alarmMsg, null, alarmSrc);
        return {
          signature: canonicalAlarmSignature(alarmId, alarmMsg),
          severity: 'critical',
          category: /^Robot/i.test(component) ? 'Allarme Robot' : 'Allarme Macchina',
          role: 'root',
          component,
          code: alarmId,
          title: explained.title,
          whatHappened: explained.whatHappened,
          checks: explained.checks,
          shortLabel: `${component}: ${alarmMsg}`
        };
      }
    }

    // 2. APOTECAbag Task Aborted Due to Alarm (logged as INFO in WaitForCooperativeTasks!)
    let m = firstLine.match(
      /^Task of type ([^\s]+) and code ([^\s]+) Aborted\.\s*Due to alarm:\s*([^:]+):\s*(.+)$/i
    );
    if (m) {
      const taskType = m[1];
      const taskCode = m[2];
      const alarmCode = m[3].trim();
      const alarmDesc = m[4].trim();
      if (/stopped\+by\+software|stopped by software/i.test(alarmCode + ' ' + alarmDesc)) {
        return {
          signature: 'STATION_STOP_BY_SOFTWARE',
          severity: 'warning',
          category: 'Arresto Stazioni',
          role: 'consequence',
          component: 'Stazioni macchina',
          code: 'StationStopAlarm',
          title: 'Stazioni macchina fermate dal software',
          whatHappened:
            `Le stazioni di processo sono state arrestate dal software ("stopped by software") in seguito a uno STOP o allarme di sistema.`,
          checks: [
            `Verificare l'allarme principale scattato nello stesso istante.`
          ],
          shortLabel: 'Arresto automatico stazioni da software',
          extraDetail: alarmCode.split('.')[0]
        };
      }
      const component = alarmCode.split('.')[0] || taskCode;
      const explained = explainAlarmDetail(component, alarmCode, alarmDesc, taskType, taskCode);
      return {
        signature: canonicalAlarmSignature(alarmCode, alarmDesc),
        severity: 'critical',
        category: /^Robot/i.test(component) ? 'Allarme Robot' : 'Allarme Macchina',
        role: 'root',
        component,
        code: alarmCode,
        title: explained.title,
        whatHappened: explained.whatHappened,
        checks: explained.checks,
        shortLabel: `${component}: ${alarmDesc}`
      };
    }

    // 3. Hardware resource Modbus/Device failure (ResourcesService::StatusChanged ERROR)
    m = firstLine.match(
      /^Hardware resource ([^\s]+) has changed its status in Failure\.\s*Last failure code:\s*(\d+)\.\s*Last failure message:\s*'([^']*)'/i
    );
    if (m) {
      const resName = m[1];
      const code = m[2];
      const failMsg = m[3];
      return {
        signature: `HW_RESOURCE_FAILURE|${resName}|${failMsg}`,
        severity: 'critical',
        category: 'Guasto Hardware / Modbus',
        role: 'root',
        component: resName,
        code: `${resName} (code ${code})`,
        title: `Risorsa hardware ${resName} in errore (Failure)`,
        whatHappened: `Il canale hardware/comunicazione verso ${resName} è passato in stato di Failure con messaggio "${failMsg}" (codice ${code}). Il software non riesce più a comunicare con il dispositivo su questo bus (es. linea seriale/Modbus).`,
        checks: [
          `Verificare se l'errore coincide con una chiusura/riavvio del software (in chiusura le risorse di trasporto vengono disconnesse).`,
          `Se compare durante il normale lavoro, controllare cavo seriale/RS485/Modbus, convertitore USB-serial e alimentazione di ${resName}.`
        ],
        shortLabel: `${resName} Failure: ${failMsg}`
      };
    }

    // 4. APOTECAbag Hardware / Shaker Driver Fault (logged as INFO in Shaking::.ctor!)
    m = firstLine.match(/^(Shaker\s*\d+|.+?)\s+driver\s+fault$/i);
    if (m) {
      const unit = m[1].trim();
      const isShaker = /^shaker/i.test(unit);
      return {
        signature: `DRIVER_FAULT|${unit.toLowerCase()}`,
        severity: 'critical',
        category: 'Guasto Hardware / Driver',
        role: 'root',
        component: unit,
        code: `${src}::${mth}`,
        title: isShaker ? `Guasto driver agitatore (${unit})` : `Guasto driver hardware (${unit})`,
        whatHappened: isShaker
          ? `Il driver elettronico che comanda l'agitatore ${unit} è in stato di FAULT (errore azionamento). Ogni volta che il software tenta di inizializzare il modulo di agitazione (${src}), rileva il blocco del driver.`
          : `Il driver del componente hardware ${unit} segnala uno stato di FAULT nel modulo ${src}, impedendo il normale azionamento del dispositivo.`,
        checks: isShaker
          ? [
              `Controllare il LED di stato / codice errore direttamente sul driver dell'agitatore ${unit} nel quadro elettrico.`,
              `Verificare alimentazione 24V/potenza, fusibili e che le sicurezze macchina (E-Stop / sportelli) non stiano togliendo potenza agli azionamenti.`,
              `Verificare che il meccanismo di ${unit} non sia bloccato meccanicamente o in sovraccarico e provare un reset del driver (o riavvio macchina).`
            ]
          : [
              `Verificare alimentazione, cablaggio e stato LED del driver di ${unit}.`,
              `Controllare eventuali blocchi meccanici o interventi dei circuiti di sicurezza.`
            ],
        shortLabel: `${unit} driver fault`
      };
    }

    // 5. Previous instance already running / Bootstrap duplicate launch (collapse 4 repeated ERROR lines into 1!)
    if (
      /A previous instance of this application is running/i.test(msg) ||
      (src === 'Catalog' && mth === 'TryBuild' && /StartUpCatalog/.test(firstLine))
    ) {
      const isWrapper = src === 'Catalog' && /Error building plug-in/i.test(firstLine);
      return {
        signature: 'BOOTSTRAP_PREVIOUS_INSTANCE',
        severity: 'warning',
        category: 'Avvio Applicazione',
        role: isWrapper ? 'consequence' : 'root',
        component: 'Loccioni.ApotecaBag',
        code: 'PreviousInstance',
        title: 'Doppio avvio bloccato: APOTECAbag era già in esecuzione',
        whatHappened:
          `È stato tentato l'avvio di una seconda istanza di APOTECAbag mentre il programma era già aperto (o si stava ancora chiudendo). Dopo 5 secondi di attesa sul mutex di istanza, il secondo avvio si è chiuso automaticamente.`,
        checks: [
          `Attendere qualche secondo che la chiusura del software completi prima di riaprirlo, oppure verificare in Gestione Attività (Task Manager) che non sia rimasto appeso un processo Loccioni.ApotecaBag.exe.`
        ],
        shortLabel: 'Istanza APOTECAbag già in esecuzione (avvio duplicato)'
      };
    }

    // 6. Access denied on Global Mutex (different Windows user!)
    if (/UnauthorizedAccessException:.*Global\\.*ApotecaBag/i.test(msg) || /TypeInitializationException.*PreviousInstance/i.test(msg)) {
      return {
        signature: 'BOOTSTRAP_MUTEX_ACCESS_DENIED',
        severity: 'critical',
        category: 'Permessi Windows / Avvio',
        role: 'root',
        component: 'PreviousInstance',
        code: 'UnauthorizedAccessException',
        title: 'Avvio bloccato: accesso negato al mutex di sistema (utente Windows)',
        whatHappened:
          `All'avvio di APOTECAbag Windows ha negato l'accesso al mutex globale dell'applicazione (UnauthorizedAccessException). Succede tipicamente quando il programma viene lanciato con un utente Windows diverso (es. farmacista vs Administrator) mentre un'altra istanza o sessione Windows detiene il blocco.`,
        checks: [
          `Verificare in Gestione Attività (mostrando i processi di tutti gli utenti) che non ci sia già un processo Loccioni.ApotecaBag attivo sotto un altro utente Windows.`,
          `Avviare sempre l'applicazione con lo stesso utente Windows previsto o riavviare la sessione/PC se il mutex globale resta bloccato.`
        ],
        shortLabel: 'Accesso negato al mutex globale (conflitto utente Windows)'
      };
    }

    // 7. UI Unhandled Exception (UIFactory::ShowMessageBox)
    if (src === 'UIFactory' && mth === 'ShowMessageBox') {
      const excM = msg.match(/Exception\s+([A-Za-z0-9_.]+Exception):\s*([^\n]+)/);
      return {
        signature: 'UI_UNHANDLED_EXCEPTION',
        severity: 'critical',
        category: 'Eccezione Interfaccia (UI)',
        role: 'root',
        component: 'Interfaccia Operatore',
        code: excM ? excM[1].split('.').pop() : 'UIFactory',
        title: 'Errore non gestito sull’interfaccia grafica (popup operatore)',
        whatHappened: excM
          ? `L'interfaccia grafica di APOTECAbag ha catturato un'eccezione imprevista (${excM[1].split('.').pop()}: "${excM[2].trim()}") mostrando un messaggio di errore all'operatore.`
          : `L'interfaccia grafica di APOTECAbag ha catturato un errore imprevisto (dettagli e stack trace nella riga successiva).`,
        checks: [
          `Controllare l'operazione che stava compiendo l'operatore subito prima (vedi righe precedenti nel Log Completo).`,
          `Inviare lo stack trace al supporto software Loccioni se il popup si ripresenta sulla stessa schermata.`
        ],
        shortLabel: excM ? `UI crash: ${excM[1].split('.').pop()}` : 'Errore non gestito UI'
      };
    }

    // 8. CooperativeTask internal exception & forced stop
    m = firstLine.match(/^Task ([^\s]+) aborting by internal exception\.\s*(.+)$/i);
    if (m) {
      const taskName = m[1];
      const exc = m[2].trim();
      const taskLabel = humanTaskName(taskName);
      return {
        signature: `TASK_INTERNAL_EXC|${taskName}|${normalizeMessageSignature(exc)}`,
        severity: 'critical',
        category: 'Eccezione Software Task',
        role: 'root',
        component: taskName,
        code: exc.split(':')[0].split('.').pop() || taskName,
        title: `Crash interno durante il task ${taskLabel}`,
        whatHappened: `Il task di automazione ${taskName} (${taskLabel}) si è interrotto bruscamente a causa di un'eccezione software interna: "${truncate(exc, 220)}".`,
        checks: [
          `Ispezionare le righe di log subito precedenti per verificare quale dato o stato della macchina ha causato l'eccezione.`,
          `Ripetere il ciclo dopo un reset; se ricorrente, segnalare lo stack trace all'assistenza software.`
        ],
        shortLabel: `${taskName}: ${truncate(exc, 80)}`
      };
    }

    m = firstLine.match(/^Task ([^\s]+) is stopped without termination/i);
    if (m) {
      const taskName = m[1];
      return {
        signature: `TASK_FORCED_STOP|${taskName}`,
        severity: 'warning',
        category: 'Arresto Forzato Task',
        role: 'consequence',
        component: taskName,
        code: taskName,
        title: `Task ${humanTaskName(taskName)} fermato forzatamente`,
        whatHappened: `La macchina a stati del task ${taskName} è stata forzata allo stato di arresto senza completare la procedura di terminazione normale (tipicamente in seguito a un'eccezione interna).`,
        checks: [`Verificare l'eccezione o l'allarme immediatamente precedente sullo stesso task.`],
        shortLabel: `${taskName} forzato in stop`
      };
    }

    // 9. Operator Login Failed (WrongPassword / UserUnkown)
    if (
      (src === 'LoginPopup' && mth === 'SubmitLogin' && /(WrongPassword|UserUnkown|UserUnknown)/i.test(msg)) ||
      (mth === 'UseAulosExceptionHandler' && /(WrongPassword|UserUnkown|UserUnknown)/i.test(firstLine))
    ) {
      const isWrongPwd = /WrongPassword/i.test(msg);
      const isServerSide = mth === 'UseAulosExceptionHandler';
      return {
        signature: isWrongPwd ? 'AUTH_WRONG_PASSWORD' : 'AUTH_UNKNOWN_USER',
        severity: 'warning',
        category: 'Accesso Operatore',
        role: isServerSide ? 'consequence' : 'root',
        component: 'Login',
        code: isWrongPwd ? 'WrongPassword' : 'UserUnknown',
        title: isWrongPwd ? 'Accesso operatore fallito: password errata' : 'Accesso operatore fallito: utente sconosciuto',
        whatHappened: isWrongPwd
          ? `Un operatore ha inserito una password errata nella schermata di login di APOTECAbag.`
          : `È stato tentato l'accesso con uno username non riconosciuto dal sistema di sicurezza.`,
        checks: [
          `Verificare le credenziali operatore e che il tasto Bloc Maiusc (Caps Lock) non fosse attivo.`
        ],
        shortLabel: isWrongPwd ? 'Login fallito (password errata)' : 'Login fallito (utente sconosciuto)'
      };
    }

    // 10. WebSocket internal security connection closed unexpectedly (code 1006)
    if (src === 'WebSocketClient' && mth === 'Ws_OnClose') {
      return {
        signature: 'WS_INTERNAL_CLOSE_1006',
        severity: 'warning',
        category: 'Comunicazione Interna',
        role: 'root',
        component: 'WebSocketClient',
        code: 'WS 1006',
        title: 'Disconnessione WebSocket servizio sicurezza locale (localhost:9000)',
        whatHappened: `La connessione WebSocket interna verso il servizio locale di sicurezza (ws://localhost:9000) si è chiusa in modo anomalo (codice 1006). Questo accade spesso durante la chiusura/riavvio dell'applicazione o se il microservizio locale si arresta.`,
        checks: [
          `Se accade subito dopo una richiesta di chiusura software ("Software closure requested"), è un effetto collaterale innocuo dello spegnimento.`,
          `Se invece accade durante il lavoro normale, verificare che il servizio web locale sulla porta 9000 non sia andato in crash.`
        ],
        shortLabel: 'Chiusura anomala WebSocket localhost:9000 (code 1006)'
      };
    }

    // 11. ContentTape UI container message collision (group all 20+ containerIds into ONE!)
    if (src === 'ContentTape' && mth === 'Configure' && /More than one message for containerId:/i.test(firstLine)) {
      const cm = firstLine.match(/containerId:\s*([^\s.]+(?:\.[^\s.]+)*)/i);
      return {
        signature: 'UI_CONTENTTAPE_DUPLICATE_CONTAINER',
        severity: 'warning',
        category: 'Anomalia Interfaccia (UI)',
        role: 'root',
        component: 'ContentTape',
        code: 'ContentTape.Configure',
        title: 'Conflitto configurazione messaggi UI (più di 1 messaggio per pannello)',
        whatHappened: `Durante il caricamento o aggiornamento dei pannelli operatore (ContentTape), il software ha rilevato più di un messaggio assegnato allo stesso contenitore UI ("Max 1 per container"). È un'anomalia minore dell'interfaccia che non blocca la meccanica della macchina.`,
        checks: [
          `Non richiede interventi hardware: se i messaggi sull'interfaccia risultano sovrapposti o mancanti, riavviare l'interfaccia APOTECAbag.`
        ],
        shortLabel: 'Conflitto messaggi duplicati nei pannelli UI',
        extraDetail: cm ? cm[1] : ''
      };
    }

    if (src === 'ContentTape' && /Operator message doesn't exist/i.test(msg)) {
      return {
        signature: 'UI_OPERATOR_MESSAGE_MISSING',
        severity: 'warning',
        category: 'Anomalia Interfaccia (UI)',
        role: 'root',
        component: 'ContentTape',
        code: 'OperatorMessage',
        title: 'Messaggio operatore già rimosso durante aggiornamento UI',
        whatHappened: `L'interfaccia ha provato a leggere i dettagli di un messaggio operatore che era appena stato chiuso o rimosso ("Operator message doesn't exist"). È una race condition minore dell'UI.`,
        checks: [`Nessun impatto meccanico; ignorabile salvo blocchi visivi dei popup operatore.`],
        shortLabel: 'Messaggio operatore non più esistente'
      };
    }

    // 12. ServiceBroker::RemoveAll user doesn't exist (group across usernames!)
    if (src === 'ServiceBroker' && mth === 'RemoveAll' && /User with this username/i.test(msg)) {
      const um = msg.match(/username\s+'([^']+)'/i);
      return {
        signature: 'SERVICEBROKER_USER_NOT_FOUND',
        severity: 'warning',
        category: 'Sessione / Utenti',
        role: 'root',
        component: 'ServiceBroker',
        code: 'ServiceBroker.RemoveAll',
        title: 'Errore chiusura sessione utente (utente non trovato nel DB locale)',
        whatHappened: `Alla chiusura/logout dell'applicazione (ServiceBroker::RemoveAll), il software ha tentato di aggiornare/rimuovere lo stato di un utente (${um ? `'${um[1]}'` : 'operatore'}) che non esiste nella tabella locale ("doesn't exist. Do you mean insert?").`,
        checks: [
          `Avviene in genere in chiusura sessione con utenti amministrativi/di servizio: non blocca la produzione, ma va segnalato se impedisce il salvataggio delle preferenze utente.`
        ],
        shortLabel: 'Utente non trovato in ServiceBroker::RemoveAll',
        extraDetail: um ? um[1] : ''
      };
    }

    // 13. APOTECAbag Task Stop Timeout (Final::StopTasks WARN)
    m = firstLine.match(
      /^Task '([^']+)' of type ([^\s]+) doesn't stop in time\.(?:\s*It reports that its wait state is '([^']+)')?/i
    );
    if (m) {
      const taskCode = m[1];
      const fullType = m[2];
      const shortType = fullType.split('.').pop();
      const waitState = m[3] || '';
      const isUvButton = /uv lamp button/i.test(waitState);

      return {
        signature: `STOP_TIMEOUT|${taskCode}|${waitState}`,
        severity: 'warning',
        category: 'Timeout Arresto Task',
        role: 'consequence',
        component: shortType,
        code: taskCode,
        title: `Task ${shortType} non si arresta in tempo`,
        whatHappened: waitState
          ? `Durante la procedura di arresto/chiusura, il task ${taskCode} (${shortType}) non si è fermato entro il timeout previsto perché è rimasto in attesa della condizione: "${waitState}"` +
            (isUvButton ? ' (attesa pressione del pulsante fisico della lampada UV).' : '.')
          : `Il task ${taskCode} (${shortType}) non ha risposto al comando di arresto entro il tempo limite.`,
        checks: isUvButton
          ? [
              `Verificare se la macchina attendeva un intervento operatore (pressione del pulsante lampada UV) o se il ciclo di pulizia UV non è stato completato.`,
              `Se compare insieme a un allarme di accensione (es. 21TA11), risolvere prima l'allarme principale: questo warning è l'effetto a cascata dell'interruzione del ciclo.`
            ]
          : [
              `Controllare se il task ${shortType} è bloccato in attesa di un segnale di sensore o conferma operatore.`,
              `Verificare eventuali allarmi scattati nello stesso istante che hanno forzato lo stop del ciclo.`
            ],
        shortLabel: `${shortType} bloccato in attesa (${waitState || 'timeout stop'})`
      };
    }

    // 14. APOTECAbag Task Aborted (Timeout / other reason without explicit "Due to alarm:")
    m = firstLine.match(/^Task of type ([^\s]+) and code ([^\s]+) Aborted\.\s*(.*)$/i);
    if (m) {
      const taskType = m[1];
      const taskCode = m[2];
      const reason = (m[3] || '').trim();
      if (/stopped by software/i.test(reason)) {
        return {
          signature: 'STATION_STOP_BY_SOFTWARE',
          severity: 'warning',
          category: 'Arresto Stazioni',
          role: 'consequence',
          component: 'Stazioni macchina',
          code: 'StationStopAlarm',
          title: 'Stazioni macchina fermate dal software',
          whatHappened: `Le stazioni di processo sono state arrestate dal software ("stopped by software") in seguito a uno STOP o allarme di sistema.`,
          checks: [`Verificare l'allarme principale scattato nello stesso istante.`],
          shortLabel: 'Arresto automatico stazioni da software',
          extraDetail: taskCode.split('.')[0]
        };
      }
      if (/^Motor Error$/i.test(reason)) {
        return {
          signature: canonicalAlarmSignature('PrinterRotationDrive.Motor+Error', 'Motor Error'),
          severity: 'critical',
          category: 'Allarme Macchina',
          role: 'root',
          component: 'PrinterRotationDrive',
          code: 'PrinterRotationDrive.Motor+Error',
          title: 'Errore motore su motore rotazione stampante (PrinterRotationDrive)',
          whatHappened: `L'azionamento del motore di rotazione stampante ha segnalato un errore motore ("Motor Error"), causando l'interruzione della stazione ${taskCode.split('.')[0]}.`,
          checks: [
            `Controllare eventuali inceppamenti meccanici del gruppo stampante/rotazione.`,
            `Verificare stato LED del drive motore, alimentazione e cavi nel quadro elettrico.`
          ],
          shortLabel: 'PrinterRotationDrive: Motor Error'
        };
      }
      if (/^STOP BUTTON PRESSED$/i.test(reason)) {
        return {
          signature: canonicalAlarmSignature('Bench.STOP+BUTTON+PRESSED', 'STOP BUTTON PRESSED'),
          severity: 'critical',
          category: 'Allarme Macchina',
          role: 'root',
          component: 'Bench',
          code: 'Bench.STOP+BUTTON+PRESSED',
          title: 'Pulsante di arresto / emergenza premuto (STOP BUTTON)',
          whatHappened: `È stato premuto il pulsante fisico di STOP / arresto macchina ("STOP BUTTON PRESSED"), interrompendo il ciclo automatico.`,
          checks: [
            `Verificare se la pressione del pulsante STOP è stata volontaria (intervento operatore) o accidentale.`,
            `Ripristinare il pulsante di arresto/emergenza ed eseguire il reset macchina.`
          ],
          shortLabel: 'Bench: STOP BUTTON PRESSED'
        };
      }
      if (/^Stop$/i.test(reason) && /Clean/i.test(taskType + taskCode)) {
        return {
          signature: 'CLEAN_STEPS_STOPPED_BY_OPERATOR',
          severity: 'warning',
          category: 'Procedura Pulizia',
          role: 'root',
          component: 'Clean',
          code: 'Bench.Tasks.*Clean',
          title: 'Fasi della procedura di pulizia interrotte/saltate (Stop)',
          whatHappened: `Alcune fasi della procedura guidata di pulizia sono state fermate o saltate ("Aborted. Stop"), tipicamente per comando operatore o skip durante la pulizia manuale.`,
          checks: [
            `Verificare se l'operatore ha saltato volontariamente le singole fasi di pulizia (es. pulizia monitor/sportelli/zone) prima di arrivare al ciclo UV.`
          ],
          shortLabel: 'Fasi pulizia saltate/fermate',
          extraDetail: taskType
        };
      }
      const isAlarmTask = taskType.toLowerCase() === 'alarm';
      const isTimeout = /time\s*out/i.test(reason);

      return {
        signature: `TASK_ABORT|${taskCode}|${reason.toLowerCase()}`,
        severity: isAlarmTask ? 'warning' : 'critical',
        category: 'Abort / Timeout Task',
        role: isAlarmTask || isTimeout ? 'consequence' : 'root',
        component: taskCode,
        code: taskCode,
        title: isAlarmTask
          ? `Timeout procedura di gestione allarme (${taskCode})`
          : `Task ${taskType} (${taskCode}) interrotto`,
        whatHappened: isAlarmTask
          ? `Il task di gestione allarme (${taskCode}) è andato in timeout ed è stato abortito ("${reason || 'Time out elapsed'}"), tipicamente perché la condizione di allarme o il blocco precedente non è stato risolto in tempo.`
          : `Il task ${taskType} (${taskCode}) è stato interrotto in modo anomalo: "${reason || 'motivo non specificato'}".`,
        checks: [
          `Verificare l'allarme o l'evento critico immediatamente precedente sullo stesso thread (${entry.thread}).`,
          `Controllare che non ci siano task bloccati o in attesa di conferma operatore sull'interfaccia.`
        ],
        shortLabel: `${taskCode} Aborted (${reason || 'timeout'})`
      };
    }

    // 15. Standalone "Time out elapsed"
    if (/^time\s*out\s+elapsed$/i.test(firstLine)) {
      return {
        signature: `TIMEOUT_ELAPSED|${src}|${mth}`,
        severity: 'warning',
        category: 'Timeout Operativo',
        role: 'consequence',
        component: src || 'StateMachine',
        code: `${src}::${mth}`,
        title: `Timeout scaduto in ${src}`,
        whatHappened: `La macchina a stati (${src} → ${mth}) ha superato il tempo massimo di attesa ("Time out elapsed") senza ricevere il completamento del task cooperativo.`,
        checks: [
          `Verificare quale task cooperativo era in esecuzione nello stesso istante (controlla gli eventi correlati o le righe precedenti nel log).`
        ],
        shortLabel: `Timeout macchina a stati (${src})`
      };
    }

    // 16. Explicit FATAL or ERROR lines (catch-all)
    if (level === 'FATAL' || level === 'ERROR') {
      return classifyErrorOrException(entry, firstLine, msg, false);
    }

    // 17. Explicit WARN lines (catch-all)
    if (level === 'WARN') {
      const normalized = normalizeMessageSignature(firstLine);
      return {
        signature: `WARN|${src}|${mth}|${normalized}`,
        severity: 'warning',
        category: 'Avviso / Warning',
        role: 'root',
        component: src || 'Sistema',
        code: mth && mth !== '-' ? `${src}::${mth}` : src,
        title: `Avviso in ${src || 'sistema'}${mth && mth !== '-' ? ` (${mth})` : ''}`,
        whatHappened: `Il modulo ${src || 'applicativo'} ha registrato un avviso: "${truncate(firstLine, 220)}". Non blocca sempre l'intero sistema ma indica un'anomalia o una condizione degradata da verificare.`,
        checks: [
          `Ispezionare il contesto del log intorno a questo avviso per capire se precede un errore critico o un rallentamento.`
        ],
        shortLabel: truncate(firstLine, 90)
      };
    }

    // 18. Catch hidden anomalies logged as INFO (skip known routine patterns)
    for (let i = 0; i < BENIGN_INFO_PATTERNS.length; i++) {
      if (BENIGN_INFO_PATTERNS[i].test(firstLine)) return null;
    }

    if (
      /\b(alarm:|fault|exception|aborted|failed|failure|crash|crashed|emergency\s*stop|e-stop|interlock|disconnected|unreachable|not\s+responding|unable\s+to|cannot\s+connect|fatal|critical|error\s*:|err\s*:)\b/i.test(
        firstLine
      ) &&
      !/\b(no\s+alarm|alarm\s+cleared|alarm\s+reset|alarm\s+restored|0\s+error|without\s+error)\b/i.test(firstLine)
    ) {
      return classifyErrorOrException(entry, firstLine, msg, true);
    }

    return null;
  }

  function classifyErrorOrException(entry, firstLine, fullMsg, fromInfo) {
    const src = entry.source || 'Sistema';
    const mth = entry.method || '';
    const combined = `${src} ${mth} ${fullMsg}`;
    const isFatal = entry.level === 'FATAL';

    const excMatch = fullMsg.match(/\b([A-Za-z0-9_.]+(?:Exception|Error|Fault))\b(?::\s*([^\n]+))?/);
    const excName = excMatch ? excMatch[1].split('.').pop() : null;
    const excDetail = excMatch && excMatch[2] ? excMatch[2].trim() : firstLine;

    let category = isFatal ? 'Errore Fatale' : fromInfo ? 'Anomalia Operativa' : 'Errore Applicativo';
    let title = excName
      ? `${excName} in ${src}`
      : `${isFatal ? 'Errore fatale' : 'Errore'} in ${src}${mth && mth !== '-' ? ` (${mth})` : ''}`;
    let whatHappened = '';
    let checks = [];

    if (/SqlException|SQLite|PostgreSQL|MySql|database|deadlock|connection pool|EF Core/i.test(combined)) {
      category = 'Errore Database';
      title = `Errore di connessione o query database (${src})`;
      whatHappened = `Il modulo ${src} non è riuscito a leggere o scrivere sul database: "${truncate(excDetail, 220)}". Questo può bloccare il salvataggio dei lotti, delle preparazioni o dello storico.`;
      checks = [
        `Verificare che il servizio SQL Server / database sia avviato e raggiungibile in rete.`,
        `Controllare spazio su disco del server database e integrità della connessione.`
      ];
    } else if (/OutOfMemory/i.test(combined)) {
      category = 'Memoria Esaurita';
      title = `Esaurimento memoria RAM (OutOfMemory) in ${src}`;
      whatHappened = `Il processo applicativo ha esaurito la memoria disponibile ("${truncate(excDetail, 200)}"). Su processi a 32-bit (x86) questo accade vicino al limite di 2 GB o in caso di memory leak prolungato.`;
      checks = [
        `Verificare l'utilizzo RAM del processo e pianificare un riavvio controllato dell'applicazione.`,
        `Segnalare al supporto software la presenza di un possibile accumulo di memoria durante sessioni lunghe.`
      ];
    } else if (/SocketException|HttpRequestException|SerialPort|Modbus|OPC|PLC|COM\d+|timeout|unreachable|disconnected|refused/i.test(combined)) {
      category = 'Errore Comunicazione';
      title = `Errore comunicazione dispositivo / rete (${src})`;
      whatHappened = `Si è verificato un problema di comunicazione (timeout, caduta connessione o dispositivo non raggiungibile) nel modulo ${src}: "${truncate(excDetail, 220)}".`;
      checks = [
        `Verificare i cavi di rete/seriali, lo switch di macchina e l'alimentazione del dispositivo o PLC collegato.`,
        `Controllare che l'indirizzo IP o la porta COM configurata corrisponda al dispositivo attivo.`
      ];
    } else if (/IOException|UnauthorizedAccess|FileNotFound|DirectoryNotFound|disk full|sharing violation/i.test(combined)) {
      category = 'Errore File / Disco';
      title = `Errore accesso file o disco (${src})`;
      whatHappened = `Il software non è riuscito ad accedere a un file o percorso di sistema (${src}): "${truncate(excDetail, 220)}".`;
      checks = [
        `Verificare lo spazio libero su disco e i permessi dell'utente Windows in uso.`,
        `Controllare se un file di configurazione/report è bloccato da un altro programma o antivirus.`
      ];
    } else if (/NullReference|ArgumentNull|ArgumentOutOfRange|InvalidOperation|IndexOutOfRange|KeyNotFound|FormatException/i.test(combined)) {
      category = 'Eccezione Software';
      title = `Eccezione software ${excName || ''} in ${src}`.trim();
      whatHappened = `Si è verificato un errore interno nel codice del modulo ${src}${mth && mth !== '-' ? ` (metodo ${mth})` : ''}: "${truncate(excDetail, 220)}". In genere deriva da un dato inatteso, uno stato non previsto o un bug software.`;
      checks = [
        `Controllare le righe di log immediatamente precedenti per capire quale operazione ha innescato l'eccezione.`,
        `Inviare l'estratto con stack trace al supporto tecnico software.`
      ];
    } else {
      whatHappened = `Il modulo ${src}${mth && mth !== '-' ? ` (metodo ${mth})` : ''} ha segnalato un'anomalia: "${truncate(excDetail, 240)}".`;
      checks = [
        `Verificare le righe di contesto subito prima e dopo l'evento nel Log Completo.`,
        `Controllare se il problema si ripete in modo ciclico o coincide con un'operazione specifica dell'operatore.`
      ];
    }

    const sigBase = excName ? `${excName}|${normalizeMessageSignature(excDetail)}` : normalizeMessageSignature(firstLine);
    return {
      signature: `ERR|${entry.level}|${src}|${mth}|${sigBase}`,
      severity: isFatal ? 'fatal' : 'critical',
      category,
      role: 'root',
      component: src,
      code: excName || (mth && mth !== '-' ? `${src}::${mth}` : src),
      title,
      whatHappened,
      checks,
      shortLabel: truncate(firstLine, 95)
    };
  }

  /**
   * Analyze one or more parsed files into a unified diagnostic report.
   */
  function analyzeLogs(parsedFiles) {
    const allEntries = [];
    for (let f = 0; f < parsedFiles.length; f++) {
      const pf = parsedFiles[f];
      for (let i = 0; i < pf.entries.length; i++) {
        const e = pf.entries[i];
        e.globalIndex = allEntries.length;
        allEntries.push(e);
      }
    }

    allEntries.sort((a, b) => {
      if (a.utcMs === null && b.utcMs === null) return a.globalIndex - b.globalIndex;
      if (a.utcMs === null) return 1;
      if (b.utcMs === null) return -1;
      if (a.utcMs !== b.utcMs) return a.utcMs - b.utcMs;
      return a.globalIndex - b.globalIndex;
    });
    for (let i = 0; i < allEntries.length; i++) {
      allEntries[i].globalIndex = i;
    }

    const incidentMap = new Map();
    const anomalyOccurrences = [];
    const routineCounts = new Map();
    let appStartupsCount = 0;

    for (let i = 0; i < allEntries.length; i++) {
      const entry = allEntries[i];
      if (entry.source === 'Logger' && entry.method === 'LogFolder') {
        appStartupsCount++;
      }

      const info = classifyEntry(entry);
      if (!info) {
        const rKey = `${entry.source}::${entry.method}`;
        routineCounts.set(rKey, (routineCounts.get(rKey) || 0) + 1);
        continue;
      }

      entry.isAnomaly = true;
      entry.anomalySeverity = info.severity;
      entry.anomalySignature = info.signature;

      let inc = incidentMap.get(info.signature);
      if (!inc) {
        inc = {
          id: 'inc-' + (incidentMap.size + 1),
          signature: info.signature,
          severity: info.severity,
          category: info.category,
          role: info.role,
          component: info.component,
          code: info.code,
          title: info.title,
          whatHappened: info.whatHappened,
          checks: info.checks,
          shortLabel: info.shortLabel,
          count: 0,
          files: new Set(),
          threads: new Set(),
          sources: new Set(),
          extraDetails: new Set(),
          firstEntry: entry,
          lastEntry: entry,
          sampleEntries: [],
          hourlyLocal: new Map(),
          hourlyUtc: new Map(),
          episodes: [],
          correlatedChildren: [],
          parentId: null
        };
        incidentMap.set(info.signature, inc);
      } else {
        // Upgrade explanation if a more detailed paired row (e.g. NullReferenceException after ShowMessageBox header) arrives
        if (info.role === 'root' && inc.role === 'consequence') {
          inc.role = 'root';
        }
        if (
          info.signature === 'UI_UNHANDLED_EXCEPTION' &&
          entry.message.includes('Exception ') &&
          !inc.whatHappened.includes('Exception')
        ) {
          inc.whatHappened = info.whatHappened;
          inc.code = info.code;
        }
      }

      // Deduplicate immediately-adjacent duplicate echoes of the exact same event (within 500ms)
      // across OnFired + multiple WaitForCooperativeTasks / multi-line bootstrap/UI exceptions
      const isDuplicateBurst =
        (info.signature.startsWith('ALARM_CANON|') ||
          info.signature === 'BOOTSTRAP_PREVIOUS_INSTANCE' ||
          info.signature === 'BOOTSTRAP_MUTEX_ACCESS_DENIED' ||
          info.signature === 'UI_UNHANDLED_EXCEPTION' ||
          info.signature === 'AUTH_WRONG_PASSWORD' ||
          info.signature === 'AUTH_UNKNOWN_USER' ||
          info.signature === 'STATION_STOP_BY_SOFTWARE') &&
        inc.count > 0 &&
        entry.utcMs !== null &&
        inc.lastEntry.utcMs !== null &&
        Math.abs(entry.utcMs - inc.lastEntry.utcMs) <= 500;

      if (info.extraDetail) inc.extraDetails.add(info.extraDetail);
      inc.files.add(entry.fileName);
      if (entry.thread && entry.thread !== '-') inc.threads.add(entry.thread);
      if (entry.source) inc.sources.add(entry.source);
      inc.lastEntry = entry;

      if (!isDuplicateBurst) {
        inc.count++;
        if (inc.sampleEntries.length < 5) {
          inc.sampleEntries.push(entry);
        }

        if (entry.localMs !== null) {
          const lc = global.ApotecaParser.formatClockFromMs(entry.localMs);
          const hKey = `${lc.date} ${lc.time.slice(0, 2)}`;
          inc.hourlyLocal.set(hKey, (inc.hourlyLocal.get(hKey) || 0) + 1);
        }
        if (entry.utcMs !== null) {
          const uc = global.ApotecaParser.formatClockFromMs(entry.utcMs);
          const uKey = `${uc.date} ${uc.time.slice(0, 2)}`;
          inc.hourlyUtc.set(uKey, (inc.hourlyUtc.get(uKey) || 0) + 1);
        }

        const lastEp = inc.episodes[inc.episodes.length - 1];
        if (
          !lastEp ||
          entry.utcMs === null ||
          lastEp.endUtcMs === null ||
          entry.utcMs - lastEp.endUtcMs > 10 * 60 * 1000
        ) {
          inc.episodes.push({
            startEntry: entry,
            endEntry: entry,
            startUtcMs: entry.utcMs,
            endUtcMs: entry.utcMs,
            startLocalMs: entry.localMs,
            endLocalMs: entry.localMs,
            count: 1
          });
        } else {
          lastEp.endEntry = entry;
          lastEp.endUtcMs = entry.utcMs;
          lastEp.endLocalMs = entry.localMs;
          lastEp.count++;
        }
      }

      anomalyOccurrences.push({ entry, inc });
    }

    const allIncidents = Array.from(incidentMap.values());

    // Enrich grouped extra details (e.g., affected usernames, stations, UI containers)
    for (const inc of allIncidents) {
      if (inc.extraDetails.size > 0) {
        const list = Array.from(inc.extraDetails);
        if (inc.signature === 'SERVICEBROKER_USER_NOT_FOUND') {
          inc.whatHappened = `Alla chiusura/logout dell'applicazione (ServiceBroker::RemoveAll), il software ha tentato di rimuovere utenti non presenti nel database locale: ${list.map((u) => `'${u}'`).join(', ')}.`;
        } else if (inc.signature === 'UI_CONTENTTAPE_DUPLICATE_CONTAINER') {
          inc.whatHappened += ` Contenitori interessati (${list.length}): ${list.slice(0, 5).join(', ')}${list.length > 5 ? ` e altri ${list.length - 5}` : ''}.`;
        } else if (inc.signature === 'STATION_STOP_BY_SOFTWARE') {
          inc.whatHappened = `Stazioni arrestate automaticamente dal software (${list.length}): ${list.join(', ')}. È una reazione di protezione causata da uno STOP o allarme di sistema.`;
        } else if (inc.signature === 'CLEAN_STEPS_STOPPED_BY_OPERATOR') {
          inc.whatHappened = `Sono state fermate o saltate ${list.length} fasi della procedura di pulizia ("Aborted. Stop"): ${list.join(', ')}.`;
        }
      }

      inc.filesList = Array.from(inc.files);
      inc.threadsList = Array.from(inc.threads);
      inc.sourcesList = Array.from(inc.sources);
      inc.spanMs =
        inc.firstEntry.utcMs !== null && inc.lastEntry.utcMs !== null
          ? Math.max(0, inc.lastEntry.utcMs - inc.firstEntry.utcMs)
          : 0;

      let activeSpanMs = 0;
      let activeSteps = 0;
      for (const ep of inc.episodes) {
        if (ep.startUtcMs !== null && ep.endUtcMs !== null && ep.count > 1) {
          activeSpanMs += Math.max(0, ep.endUtcMs - ep.startUtcMs);
          activeSteps += ep.count - 1;
        }
      }
      inc.activeSpanMs = activeSpanMs > 0 ? activeSpanMs : inc.spanMs;
      inc.durationLabel = formatDurationIT(inc.activeSpanMs);
      inc.cadenceLabel =
        activeSteps > 0
          ? formatCadenceIT(activeSteps + 1, activeSpanMs)
          : formatCadenceIT(inc.count, inc.spanMs);
      inc.isLoop = inc.count >= 10 && inc.activeSpanMs >= 30000;

      if (
        inc.sampleEntries.length > 0 &&
        inc.sampleEntries[inc.sampleEntries.length - 1] !== inc.lastEntry
      ) {
        inc.sampleEntries.push(inc.lastEntry);
      }

      if (inc.isLoop) {
        const epNote =
          inc.episodes.length > 1
            ? ` distribuito su ${inc.episodes.length} episodi/sessioni`
            : '';
        inc.loopNote = `Il problema si è ripetuto in loop ${inc.count.toLocaleString('it-IT')} volte (${inc.cadenceLabel}) per ${inc.durationLabel} di blocco effettivo${epNote}.`;
      } else if (inc.count > 1) {
        const epNote =
          inc.episodes.length > 1 ? ` in ${inc.episodes.length} episodi distinti` : '';
        inc.loopNote = `Verificatosi ${inc.count.toLocaleString('it-IT')} volte${epNote}.`;
      } else {
        inc.loopNote = '';
      }
    }

    // Root-cause correlation: attach 'consequence' incidents that closely co-occur
    // with a 'root' incident (either by explicit "Due to alarm:" reference or same thread/timestamp).
    const rootIncidents = allIncidents.filter((i) => i.role === 'root');
    const consequenceIncidents = allIncidents.filter((i) => i.role === 'consequence');

    for (const cons of consequenceIncidents) {
      let bestParent = null;
      let bestScore = 0;

      for (const root of rootIncidents) {
        if (root.id === cons.id) continue;

        // Direct explicit reference: e.g. Bench.Resetting "Due to alarm: <root.code>"
        if (
          cons.signature.startsWith('CASCADE_BENCH_ALARM|') &&
          root.code &&
          cons.firstEntry.message.includes(root.code)
        ) {
          // For Robot.ALARM+ROBOT+IN+ERROR, also ensure inner message matches
          if (root.code.includes('ALARM+ROBOT+IN+ERROR')) {
            const rootMsgPart = root.shortLabel.split(': ').slice(1).join(': ');
            if (rootMsgPart && !cons.firstEntry.message.includes(rootMsgPart)) continue;
          }
          bestParent = root;
          bestScore = 999;
          break;
        }

        // Forced stop on exact same task as internal exception
        if (
          cons.signature.startsWith('TASK_FORCED_STOP|') &&
          root.signature.startsWith('TASK_INTERNAL_EXC|') &&
          cons.component === root.component
        ) {
          bestParent = root;
          bestScore = 950;
          break;
        }

        // Temporal + thread co-occurrence (e.g. 21TA11 -> Time out elapsed / UVLampClean / Bench.Alarm)
        const sharedThread =
          cons.threads.size === 0 ||
          root.threads.size === 0 ||
          cons.threadsList.some((t) => root.threads.has(t));
        if (!sharedThread) continue;

        const firstDiff = Math.abs((cons.firstEntry.utcMs || 0) - (root.firstEntry.utcMs || 0));
        const lastDiff = Math.abs((cons.lastEntry.utcMs || 0) - (root.lastEntry.utcMs || 0));
        const countRatio = Math.min(cons.count, root.count) / Math.max(cons.count, root.count);

        if (firstDiff <= 6500 && lastDiff <= 10000 && countRatio >= 0.75) {
          const score = countRatio * 100 - firstDiff / 1000;
          if (score > bestScore) {
            bestScore = score;
            bestParent = root;
          }
        }
      }

      if (bestParent) {
        cons.parentId = bestParent.id;
        bestParent.correlatedChildren.push(cons);
      }
    }

    const severityRank = { fatal: 0, critical: 1, warning: 2 };
    const sortIncidents = (a, b) => {
      const sr = (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9);
      if (sr !== 0) return sr;
      return b.count - a.count;
    };

    allIncidents.sort(sortIncidents);
    const primaryIncidents = allIncidents.filter((i) => !i.parentId);
    for (const p of primaryIncidents) {
      p.correlatedChildren.sort((a, b) => (a.firstEntry.lineNo || 0) - (b.firstEntry.lineNo || 0));
    }

    // Unified hourly histogram
    const hourlyLocalTotals = new Map();
    const hourlyUtcTotals = new Map();
    for (const inc of allIncidents) {
      for (const [k, v] of inc.hourlyLocal.entries()) {
        const cur = hourlyLocalTotals.get(k) || { total: 0, critical: 0, warning: 0 };
        cur.total += v;
        if (inc.severity === 'fatal' || inc.severity === 'critical') cur.critical += v;
        else cur.warning += v;
        hourlyLocalTotals.set(k, cur);
      }
      for (const [k, v] of inc.hourlyUtc.entries()) {
        const cur = hourlyUtcTotals.get(k) || { total: 0, critical: 0, warning: 0 };
        cur.total += v;
        if (inc.severity === 'fatal' || inc.severity === 'critical') cur.critical += v;
        else cur.warning += v;
        hourlyUtcTotals.set(k, cur);
      }
    }

    // Condensed timeline of episodes
    const timelineEpisodes = [];
    for (const inc of primaryIncidents) {
      for (const ep of inc.episodes) {
        timelineEpisodes.push({
          incident: inc,
          startEntry: ep.startEntry,
          endEntry: ep.endEntry,
          startUtcMs: ep.startUtcMs,
          endUtcMs: ep.endUtcMs,
          startLocalMs: ep.startLocalMs,
          endLocalMs: ep.endLocalMs,
          count: ep.count,
          durationMs:
            ep.startUtcMs !== null && ep.endUtcMs !== null ? ep.endUtcMs - ep.startUtcMs : 0
        });
      }
    }
    timelineEpisodes.sort((a, b) => (a.startUtcMs || 0) - (b.startUtcMs || 0));

    const firstDated = allEntries.find((e) => e.localMs !== null) || null;
    const lastDated = [...allEntries].reverse().find((e) => e.localMs !== null) || null;

    const routineSummary = Array.from(routineCounts.entries())
      .map(([key, count]) => {
        const [source, method] = key.split('::');
        return { source, method, count };
      })
      .sort((a, b) => b.count - a.count);

    const executiveSummary = buildExecutiveSummary(
      parsedFiles,
      primaryIncidents,
      allIncidents,
      allEntries,
      firstDated,
      lastDated,
      appStartupsCount
    );

    const totalLines = parsedFiles.reduce((acc, f) => acc + f.totalLines, 0);
    const totalCriticalEvents = allIncidents
      .filter((i) => i.severity === 'fatal' || i.severity === 'critical')
      .reduce((acc, i) => acc + i.count, 0);
    const totalWarningEvents = allIncidents
      .filter((i) => i.severity === 'warning')
      .reduce((acc, i) => acc + i.count, 0);

    return {
      files: parsedFiles,
      entries: allEntries,
      allIncidents,
      primaryIncidents,
      timelineEpisodes,
      hourlyLocalTotals,
      hourlyUtcTotals,
      routineSummary,
      executiveSummary,
      stats: {
        fileCount: parsedFiles.length,
        totalLines,
        totalEntries: allEntries.length,
        primaryIncidentCount: primaryIncidents.length,
        allIncidentCount: allIncidents.length,
        totalAnomalies: anomalyOccurrences.length,
        totalCriticalEvents,
        totalWarningEvents,
        appStartupsCount,
        firstLocalMs: firstDated ? firstDated.localMs : null,
        lastLocalMs: lastDated ? lastDated.localMs : null,
        firstUtcMs: firstDated ? firstDated.utcMs : null,
        lastUtcMs: lastDated ? lastDated.utcMs : null
      }
    };
  }

  function buildExecutiveSummary(
    parsedFiles,
    primaryIncidents,
    allIncidents,
    allEntries,
    firstDated,
    lastDated,
    appStartupsCount
  ) {
    const fileLabel =
      parsedFiles.length === 1
        ? `Nel file ${parsedFiles[0].fileName}`
        : `Nei ${parsedFiles.length} file analizzati`;

    let periodText = '';
    if (firstDated && lastDated) {
      const f = global.ApotecaParser.formatClockFromMs(firstDated.localMs);
      const l = global.ApotecaParser.formatClockFromMs(lastDated.localMs);
      const span = formatDurationIT(lastDated.utcMs - firstDated.utcMs);
      if (f.date === l.date) {
        periodText = ` del ${f.dateIT} (dalle ${f.timeShort} alle ${l.timeShort} ora locale, copertura ${span})`;
      } else {
        periodText = ` dal ${f.dateIT} ${f.timeShort} al ${l.dateIT} ${l.timeShort} (copertura ${span})`;
      }
    }

    if (primaryIncidents.length === 0) {
      return {
        status: 'healthy',
        headline: 'Nessun errore o allarme rilevato nei log caricati.',
        body: `${fileLabel}${periodText} sono state analizzate ${allEntries.length.toLocaleString('it-IT')} voci senza rilevare allarmi macchina, guasti driver, eccezioni o anomalie operative.`
      };
    }

    const criticalCount = primaryIncidents.filter(
      (i) => i.severity === 'fatal' || i.severity === 'critical'
    ).length;
    const loopIncidents = primaryIncidents.filter((i) => i.isLoop);

    const topDescriptions = primaryIncidents.slice(0, 3).map((inc) => {
      const cascadeTxt =
        inc.correlatedChildren.length > 0
          ? ` (+${inc.correlatedChildren.length} effetti a cascata)`
          : '';
      const countPart =
        inc.count > 1
          ? `${inc.count.toLocaleString('it-IT')}× (${inc.cadenceLabel})`
          : '1×';
      return `${inc.title} — ${countPart}${cascadeTxt}`;
    });

    const headline =
      criticalCount > 0
        ? `Rilevati ${criticalCount} ${criticalCount === 1 ? 'problema critico principale' : 'problemi critici principali'}` +
          (loopIncidents.length > 0 ? ' con blocco ripetitivo in loop.' : '.')
        : `Rilevati ${primaryIncidents.length} avvisi / anomalie operative.`;

    let body = `${fileLabel}${periodText} sono state analizzate ${allEntries.length.toLocaleString('it-IT')} voci di log e isolate ${primaryIncidents.length} cause principali`;
    if (allIncidents.length > primaryIncidents.length) {
      body += ` (raggruppando ${allIncidents.length - primaryIncidents.length} effetti a cascata)`;
    }
    const extraCount = primaryIncidents.length - topDescriptions.length;
    body += `: ${topDescriptions.join('; ')}${extraCount > 0 ? ` e ${extraCount === 1 ? '1 altra anomalia' : `altre ${extraCount} anomalie`}` : ''}.`;

    if (appStartupsCount > 2) {
      body += ` Nel periodo risultano anche ${appStartupsCount} avvii/riavvii del processo APOTECAbag.`;
    } else if (loopIncidents.length > 0) {
      body += ` Nota: il software ha continuato a girare in background tentando ripetutamente di ripristinare il ciclo senza successo.`;
    }

    return {
      status: criticalCount > 0 ? 'critical' : 'warning',
      headline,
      body
    };
  }

  global.ApotecaDiagnostics = {
    analyzeLogs,
    formatDurationIT,
    formatCadenceIT
  };
})(window);
