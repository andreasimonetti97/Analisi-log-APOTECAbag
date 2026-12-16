/**
 * APOTECAbag Diagnostics Engine — Dosing Fails & Technical Fails
 * - Separates Dosing Fails (scarti, fuori tolleranza peso/volume, outcomeCode, lotto,
 *   farmaco, sacca/bulk bag, contesto scatenante) from Technical Fails (allarmi macchina,
 *   robot, driver, Modbus, UV, stampante, eccezioni software).
 * - Provides concrete Italian troubleshooting solutions for every technical failure,
 *   ready to be enriched in-browser with local EPLAN schematic PDF references.
 */
(function (global) {
  'use strict';

  // Routine INFO messages that must never be flagged as technical anomalies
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
    /Aborted\.\s*Exiting from state$/i,
    /^TotalBulkBagWeight:/i,
    /^rejected:\s*False/i,
    /^BAG DOSING:.*Rejected:\s*False/i,
    /^VIAL DOSING:.*Rejected:\s*False/i,
    /^Out Tolerance:/i
  ];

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

  // ===========================================================================
  // DOSING FAILS & PRODUCTION EXTRACTION
  // ===========================================================================

  function parseLotCatalogMessage(msg) {
    // Format: M188279#Vancomycin 750 mg in D5W 250 mL (42)#1000000220#Vancomycin Bulk Bag#7.5ml#302510301#D5W 250ml Viaflex BAG#20261130000000#N#42#|...
    if (!msg || !/^M\d+#/.test(msg)) return [];
    const chunks = msg.slice(1).split('|').filter(Boolean);
    const lots = [];
    for (const ch of chunks) {
      const p = ch.split('#');
      if (p.length >= 2 && /^\d+$/.test(p[0])) {
        lots.push({
          lotId: p[0],
          drugName: p[1] || '',
          sourceCode: p[2] || '',
          sourceName: p[3] || '',
          doseVolume: p[4] || '',
          finalBagCode: p[5] || '',
          finalBagName: p[6] || '',
          qty: p[9] || ''
        });
      }
    }
    return lots;
  }

  function explainDosingError(fail) {
    const code = fail.outcomeCode;
    const instr = (fail.instructionCode || '').toLowerCase();
    const measured = fail.measuredWeightMg;
    const lower = fail.toleranceLowerMg;
    const upper = fail.toleranceUpperMg;

    // 1. Quantitative tolerance failure (overdose / underdose)
    if (measured !== null && lower !== null && upper !== null) {
      if (measured > upper) {
        const diff = Math.round(measured - upper);
        return {
          errorType: 'Sovradosaggio (fuori tolleranza superiore)',
          explanation:
            `Il peso/volume dosato (${(measured / 1000).toFixed(3)} g / ${measured} mg) ha superato il limite massimo di tolleranza (${upper} mg, fascia consentita ${lower}–${upper} mg) di +${diff} mg. La preparazione è stata scartata per sicurezza.`,
          action:
            `Verificare taratura/stabilità della bilancia di dosaggio, eventuale gocciolamento o sifonamento della pompa peristaltica/tubo, e controllare che la sacca finale non abbia subito urti o trazioni durante l'iniezione.`
        };
      }
      if (measured < lower) {
        const diff = Math.round(lower - measured);
        return {
          errorType: 'Sottodosaggio (fuori tolleranza inferiore)',
          explanation:
            `Il peso/volume dosato (${(measured / 1000).toFixed(3)} g / ${measured} mg) è risultato inferiore al limite minimo di tolleranza (${lower} mg, fascia consentita ${lower}–${upper} mg) di -${diff} mg. La preparazione è stata scartata.`,
          action:
            `Verificare se la Bulk Bag o il flacone sorgente era quasi vuoto, se c'erano bolle d'aria nel tubo/priming, oppure se l'ago/spike è ostruito o mal forato.`
        };
      }
    }

    // 2. Known outcomeCode -744: Scrap after Error on Final Product
    if (code === -744 || instr.includes('scrap the preparation after error on final product')) {
      return {
        errorType: 'Scarto preparazione per errore sul prodotto finale (codice -744)',
        explanation:
          `La preparazione è stata scartata dal sistema ("${fail.instructionCode || 'Scrap the preparation after Error on Final Product'}", outcomeCode -744). Succede quando si verifica un blocco/allarme o un'interruzione anomala mentre la sacca finale è in lavorazione e il sistema non può più garantire la conformità del dosaggio.`,
        action:
          `Controllare l'allarme tecnico o l'intervento operatore immediatamente precedente (es. fermo robot, errore stampante, pulsante STOP o risposta al popup di ripristino) per individuare cosa ha interrotto la preparazione, quindi smaltire la sacca scartata e ripetere il dosaggio.`
      };
    }

    // 3. Instruction-specific dosing fails
    if (instr.includes('check_injection_bulkbag')) {
      return {
        errorType: `Errore verifica iniezione da Bulk Bag${code !== null ? ` (codice ${code})` : ''}`,
        explanation:
          `Il controllo gravimetrico sull'iniezione dalla sacca madre (Bulk Bag) ha dato esito negativo (rejected: True${code !== null ? `, outcomeCode: ${code}` : ''}). Il liquido trasferito non rientra nei parametri attesi.`,
        action:
          `Controllare residuo e integrità della Bulk Bag, assenza di aria nella linea peristaltica, corretto inserimento dello spike e stabilità della bilancia.`
      };
    }

    if (instr.includes('check_injection_solvent')) {
      return {
        errorType: `Errore verifica iniezione solvente${code !== null ? ` (codice ${code})` : ''}`,
        explanation:
          `Il controllo dell'iniezione solvente/diluente non è andato a buon fine (rejected: True${code !== null ? `, outcomeCode: ${code}` : ''}).`,
        action:
          `Verificare la sacca/linea del solvente, la pompa peristaltica del diluente e la lettura della bilancia.`
      };
    }

    if (instr.includes('check_injection_component') || instr.includes('vial')) {
      return {
        errorType: `Errore verifica dosaggio componente / flacone${code !== null ? ` (codice ${code})` : ''}`,
        explanation:
          `Il controllo del dosaggio del componente/farmaco ha marcato la preparazione come scartata (rejected: True${code !== null ? `, outcomeCode: ${code}` : ''}).`,
        action:
          `Controllare volume residuo nel flacone (vial), eventuale schiuma/bolle d'aria, ago/siringa e calibrazione bilancia.`
      };
    }

    // 4. Generic fallback dosing fail
    return {
      errorType: `Fail di dosaggio${code !== null ? ` (codice ${code})` : ''}`,
      explanation:
        `Il sistema ha registrato uno scarto o fallimento di dosaggio (${fail.instructionCode || fail.rawReason || 'esito negativo'}).`,
      action:
        `Verificare le righe del ciclo di iniezione nel Log Completo (pesi, tolleranze ed eventuali allarmi concomitanti) prima di riavviare il lotto.`
    };
  }

  function extractDosingReport(allEntries) {
    const dosingFails = [];
    const completedPreparations = [];
    const knownLots = new Map(); // lotId -> lot info
    let activeLot = null;

    // Rolling state of current dosing cycle
    let curCycle = null;
    const ensureCycle = (entry) => {
      if (!curCycle) {
        curCycle = {
          startEntry: entry,
          prepId: null,
          targetVolume: null,
          tolerancePct: null,
          subInjections: [],
          totalWeightG: null,
          measuredWeightMg: null,
          toleranceLowerMg: null,
          toleranceUpperMg: null,
          station: 'BagDoser'
        };
      }
      return curCycle;
    };

    // Track recent technical alarms & audit actions to link context to dosing fails
    const recentEvents = []; // { utcMs, kind, summary, lineNo }

    for (let i = 0; i < allEntries.length; i++) {
      const e = allEntries[i];
      const msg = e.message || '';
      const fl = msg.split('\n')[0].trim();
      const src = e.source || '';
      const mth = e.method || '';

      // 1. Track active lot catalog from RequestsEngine
      if (src === 'RequestsEngine' && /^M\d+#/.test(fl)) {
        const lots = parseLotCatalogMessage(fl);
        for (const lot of lots) {
          knownLots.set(lot.lotId, lot);
        }
        if (lots.length > 0 && !activeLot) {
          activeLot = lots[0];
        }
        continue;
      }

      // 2. Track active lot started via AuditTrailService
      if (src === 'AuditTrailService') {
        const lm = fl.match(/start Lot N\.@\s*(\d+)\s*\(([^)]+)\)/i);
        if (lm) {
          const lotId = lm[1];
          const drugName = lm[2].trim();
          const existing = knownLots.get(lotId) || { lotId, drugName };
          existing.drugName = existing.drugName || drugName;
          knownLots.set(lotId, existing);
          activeLot = existing;
        }
        if (/OPERATOR ANSWER:/i.test(fl)) {
          const am = fl.match(/MESSAGE:\s*(.+?)\s*#\d{14}/i);
          recentEvents.push({
            utcMs: e.utcMs,
            kind: 'operator',
            summary: am ? am[1].trim() : truncate(fl, 140),
            lineNo: e.lineNo
          });
          if (recentEvents.length > 30) recentEvents.shift();
        }
        continue;
      }

      // 3. Track recent machine alarms for context correlation
      if (src === 'DiagnosticMessage' && mth === 'OnFired' && !/^StationStopAlarm/i.test(fl)) {
        const am = fl.match(/Message = (.+?)\s+FireTime =/i);
        if (am) {
          recentEvents.push({
            utcMs: e.utcMs,
            kind: 'alarm',
            summary: am[1].trim(),
            lineNo: e.lineNo
          });
          if (recentEvents.length > 30) recentEvents.shift();
        }
      }

      // 4. Track Injection / Dosing cycle telemetry
      if (src === 'Injection' && mth === 'ExecutionOfInstruction') {
        const tm = fl.match(/^Tolerance:\s*([\d.]+)/i);
        if (tm) {
          const c = ensureCycle(e);
          c.tolerancePct = parseFloat(tm[1]);
        }
      } else if (src === 'Injection' && mth === 'InjectVolume') {
        let m = fl.match(/(BAG|VIAL) DOSING:\s*Preparation ID\s*(\d+)\s*\|\s*Final volume to inject:\s*([\d.]+)/i);
        if (m) {
          curCycle = {
            startEntry: e,
            station: m[1].toUpperCase() === 'VIAL' ? 'VialDoser' : 'BagDoser',
            prepId: m[2],
            targetVolume: parseFloat(m[3]),
            tolerancePct: curCycle?.tolerancePct ?? null,
            subInjections: [],
            totalWeightG: null,
            measuredWeightMg: null,
            toleranceLowerMg: null,
            toleranceUpperMg: null
          };
          continue;
        }
        m = fl.match(/(?:BAG|VIAL) DOSING:\s*Volume injected during injection\s*(\d+):\s*Preparation ID\s*(\d+)\s*\|\s*([\d.-]+)/i);
        if (m) {
          const c = ensureCycle(e);
          c.prepId = m[2];
          c.subInjections.push(parseFloat(m[3]));
          continue;
        }
        m = fl.match(/total weight:\s*([\d.]+)/i);
        if (m) {
          const c = ensureCycle(e);
          c.totalWeightG = parseFloat(m[1]);
          continue;
        }
      } else if (src === 'CheckInjection' && mth === 'ExecutionOfInstruction') {
        const m = fl.match(/Out Tolerance:\s*([\d.-]+)/i);
        if (m) {
          const c = ensureCycle(e);
          c.measuredWeightMg = parseFloat(m[1]);
        }
      } else if (src === 'CheckInjection' && mth === 'Evaluate') {
        let m = fl.match(/in tolerance upper:\s*([\d.-]+),\s*in tolerance lower\s*([\d.-]+)/i);
        if (m) {
          const c = ensureCycle(e);
          c.toleranceUpperMg = parseFloat(m[1]);
          c.toleranceLowerMg = parseFloat(m[2]);
          continue;
        }
        m = fl.match(/(BAG|VIAL) DOSING:\s*Preparation\s+(.+?)\s+outcome:\s*(-?\d+)\s*-\s*Rejected:\s*(True|False)/i);
        if (m) {
          const c = ensureCycle(e);
          const outcomeCode = parseInt(m[3], 10);
          const rejected = m[4].toLowerCase() === 'true';
          if (!rejected && outcomeCode === 0) {
            completedPreparations.push({
              entry: e,
              prepId: c.prepId,
              station: c.station,
              targetVolume: c.targetVolume,
              measuredWeightMg: c.measuredWeightMg,
              toleranceLowerMg: c.toleranceLowerMg,
              toleranceUpperMg: c.toleranceUpperMg,
              lot: activeLot
            });
          } else {
            // Dosing rejection directly in CheckInjection!
            const fail = buildDosingFailRecord(e, {
              prepId: c.prepId,
              station: c.station,
              outcomeCode,
              instructionCode: `check_injection_${m[2].replace(/\s+/g, '_')}`,
              targetVolume: c.targetVolume,
              tolerancePct: c.tolerancePct,
              subInjections: c.subInjections,
              totalWeightG: c.totalWeightG,
              measuredWeightMg: c.measuredWeightMg,
              toleranceLowerMg: c.toleranceLowerMg,
              toleranceUpperMg: c.toleranceUpperMg,
              lot: activeLot,
              allEntries,
              idx: i,
              recentEvents
            });
            dosingFails.push(fail);
            e.isDosingFail = true;
            e.isAnomaly = true;
            e.anomalySeverity = 'critical';
          }
          curCycle = null;
        }
      } else if (src === 'Part' && mth === 'SetOutcome') {
        const m = fl.match(/rejected:\s*(True|False),\s*outcomeCode:\s*(-?\d+),\s*instructionCode:\s*(.+)$/i);
        if (m) {
          const rejected = m[1].toLowerCase() === 'true';
          const outcomeCode = parseInt(m[2], 10);
          const instructionCode = m[3].trim();
          if (rejected || outcomeCode !== 0) {
            // Avoid double-counting if CheckInjection already logged the exact same fail within 500ms
            const prevFail = dosingFails[dosingFails.length - 1];
            const isDup =
              prevFail &&
              e.utcMs !== null &&
              prevFail.entry.utcMs !== null &&
              Math.abs(e.utcMs - prevFail.entry.utcMs) <= 600 &&
              prevFail.outcomeCode === outcomeCode;
            if (!isDup) {
              const fail = buildDosingFailRecord(e, {
                prepId: curCycle?.prepId ?? null,
                station: curCycle?.station ?? 'BagDoser / FinalProduct',
                outcomeCode,
                instructionCode,
                targetVolume: curCycle?.targetVolume ?? null,
                tolerancePct: curCycle?.tolerancePct ?? null,
                subInjections: curCycle?.subInjections ?? [],
                totalWeightG: curCycle?.totalWeightG ?? null,
                measuredWeightMg: curCycle?.measuredWeightMg ?? null,
                toleranceLowerMg: curCycle?.toleranceLowerMg ?? null,
                toleranceUpperMg: curCycle?.toleranceUpperMg ?? null,
                lot: activeLot,
                allEntries,
                idx: i,
                recentEvents
              });
              dosingFails.push(fail);
              e.isDosingFail = true;
              e.isAnomaly = true;
              e.anomalySeverity = 'critical';
            }
          }
        }
      }
    }

    const totalDosedAttempts = completedPreparations.length + dosingFails.length;
    const successRate =
      totalDosedAttempts > 0
        ? Math.round((completedPreparations.length / totalDosedAttempts) * 1000) / 10
        : null;

    return {
      fails: dosingFails,
      completedCount: completedPreparations.length,
      failCount: dosingFails.length,
      totalAttempts: totalDosedAttempts,
      successRate,
      lotsDetected: Array.from(knownLots.values())
    };
  }

  function buildDosingFailRecord(entry, info) {
    // Look ahead up to 8 entries for Live preparation ID or M<lotId>#<drug>
    let prepId = info.prepId;
    let lot = info.lot ? { ...info.lot } : null;

    for (let j = info.idx + 1; j < Math.min(info.allEntries.length, info.idx + 10); j++) {
      const next = info.allEntries[j];
      if (!prepId && next.source === 'PreparationsService') {
        const pm = next.message.match(/Live preparation is (\d+)/i);
        if (pm) prepId = pm[1];
      }
      if (next.source === 'RequestsEngine' && /^M\d+#/.test(next.message)) {
        const lots = parseLotCatalogMessage(next.message.split('\n')[0].trim());
        if (lots.length > 0) {
          lot = lots[0];
        }
      }
    }

    // Grab recent alarms / operator actions within last 5 minutes before this fail
    const linkedContext = [];
    if (entry.utcMs !== null) {
      for (let k = info.recentEvents.length - 1; k >= 0; k--) {
        const ev = info.recentEvents[k];
        if (ev.utcMs !== null && entry.utcMs - ev.utcMs >= 0 && entry.utcMs - ev.utcMs <= 5 * 60 * 1000) {
          linkedContext.push(ev);
          if (linkedContext.length >= 3) break;
        }
      }
    }

    const base = {
      id: `dosing-fail-${entry.globalIndex}`,
      entry,
      prepId,
      station: info.station,
      outcomeCode: info.outcomeCode,
      instructionCode: info.instructionCode,
      targetVolume: info.targetVolume,
      tolerancePct: info.tolerancePct,
      subInjections: info.subInjections || [],
      totalWeightG: info.totalWeightG,
      measuredWeightMg: info.measuredWeightMg,
      toleranceLowerMg: info.toleranceLowerMg,
      toleranceUpperMg: info.toleranceUpperMg,
      lot,
      linkedContext
    };

    const diag = explainDosingError(base);
    return {
      ...base,
      errorType: diag.errorType,
      explanation: diag.explanation,
      action: diag.action
    };
  }

  // ===========================================================================
  // TECHNICAL FAILS CLASSIFICATION & ITALIAN SOLUTIONS
  // ===========================================================================

  function explainAlarmDetail(component, alarmCode, alarmDesc, taskType, taskCode) {
    const lowerDesc = (alarmDesc || '').toLowerCase();
    const lowerCode = (alarmCode || '').toLowerCase();
    const taskLabel = humanTaskName(taskType || taskCode);

    let title = `Allarme ${component}${taskType ? ` — Task ${taskType} interrotto` : ''}`;
    let whatHappened = '';
    let solution = '';
    let checks = [];

    if (lowerDesc.includes('not able to turn on') || lowerCode.includes('switchon')) {
      title = `Mancata accensione ${component} (blocco ${taskLabel})`;
      whatHappened =
        `La macchina ha tentato di eseguire il ciclo di ${taskLabel} (${taskCode || component}), ma il dispositivo ${component} non ha confermato l'accensione ("${alarmDesc}"). L'automazione ha quindi abortito il task generando l'allarme ${alarmCode}.`;
      solution =
        `Verificare in ordine: 1) che arrivi alimentazione al componente ${component} (fusibile/sezionatore/relè di comando a monte); 2) lo stato fisico del carico (es. lampada/reattore/attuatore bruciato o scollegato); 3) il trasduttore di corrente o contatto di feedback che conferma al PLC l'effettiva accensione. Se il carico è acceso ma l'allarme resta, il problema è sul circuito di feedback/misura corrente.`;
      checks = [
        `Controllare alimentazione, protezioni e connettori del componente ${component}.`,
        `Verificare interblocchi di sicurezza (sportelli, consenso pulsante UV, E-Stop).`,
        `Verificare il sensore/trasduttore di feedback corrente o stato verso il PLC.`
      ];
    } else if (lowerDesc.includes('not able to turn off') || lowerCode.includes('switchoff')) {
      title = `Mancato spegnimento ${component} (blocco ${taskLabel})`;
      whatHappened =
        `Durante ${taskLabel} (${taskCode || component}), il dispositivo ${component} non ha confermato lo spegnimento ("${alarmDesc}").`;
      solution =
        `Controllare il relè/contattore di comando di ${component} per verificare che i contatti non siano rimasti incollati e verificare sul PLC che il segnale di ritorno (feedback) torni a zero quando l'uscita è disattivata.`;
      checks = [
        `Verificare relè/contattore di ${component} (contatto incollato).`,
        `Controllare lo stato dell'ingresso di feedback sul PLC.`
      ];
    } else if (lowerDesc.includes('stop button pressed') || lowerCode.includes('stop+button+pressed')) {
      title = 'Pulsante di arresto / emergenza premuto (STOP BUTTON)';
      whatHappened =
        `È stato attivato il pulsante fisico di STOP / arresto macchina ("${alarmDesc}"). Il sistema ha interrotto le movimentazioni e messo in sicurezza le stazioni.`;
      solution =
        `Ruotare/sbloccare il fungo o pulsante di STOP, controllare visivamente che l'area di lavoro (robot, caroselli, sportelli) sia libera da collisioni o sacche fuori posizione, riarmare il circuito di sicurezza (Safety Reset) ed eseguire il reset generale da interfaccia.`;
      checks = [
        `Verificare se la pressione è stata volontaria (operatore) o dovuta a falso contatto sul circuito sicurezza.`,
        `Eseguire il riarmo sicurezze e la procedura di Resetting macchina.`
      ];
    } else if (lowerDesc.includes('autohome failed')) {
      title = 'Allarme Robot: azzeramento automatico fallito (AutoHome failed)';
      whatHappened =
        `Il robot non è riuscito a completare la procedura di azzeramento automatico ("${alarmDesc}"), bloccando il ripristino della macchina.`;
      solution =
        `Aprire la camera in sicurezza e verificare che non ci siano flaconi, sacche, tappi o ostacoli lungo il percorso del braccio robotico. Controllare sul controller/teach pendant del robot eventuali errori di collisione, coppia eccessiva o assi non abilitati, quindi portare il robot in zona libera e ripetere l'AutoHome.`;
      checks = [
        `Ispezionare fisicamente l'area di lavoro del robot per ostacoli o parti cadute.`,
        `Controllare gli errori sul controller del robot e ripetere l'azzeramento.`
      ];
    } else if (lowerDesc.includes('gripper state error')) {
      title = 'Allarme Robot: errore stato pinza (Gripper State Error)';
      whatHappened =
        `Il robot ha rilevato una posizione o uno stato incoerente della pinza di presa ("${alarmDesc}"): la pinza non risulta né correttamente aperta né correttamente chiusa sul pezzo atteso.`;
      solution =
        `Controllare subito la pinza (gripper) del robot: rimuovere eventuali flaconi, sacche o residui incastrati tra le ganasce. Se la pinza è libera, verificare la pressione dell'aria compressa (se pneumatica), il corretto funzionamento dei microinterruttori/sensori magnetici di finecorsa pinza e il cavo sul polso del robot.`;
      checks = [
        `Verificare assenza di corpi incastrati tra le ganasce del gripper.`,
        `Controllare sensori finecorsa pinza, cablaggio polso e linea pneumatica.`
      ];
    } else if (lowerDesc.includes('not ready to move after resetting')) {
      title = 'Robot non pronto al movimento dopo il reset';
      whatHappened =
        `Dopo il comando RobotResetError, il controller del robot non ha restituito lo stato di "pronto al movimento" ("${alarmDesc}"), bloccando anche il reset dei carrier.`;
      solution =
        `Verificare che non ci sia ancora un allarme hardware attivo sul robot (motori spenti / Servo OFF, emergenza o sportello aperto, errore gripper o collisione non resettata). Se il reset software non sblocca il controller, eseguire un reset completo del controller robot o riavviare la potenza ausiliaria dopo aver verificato le sicurezze.`;
      checks = [
        `Controllare stato sicurezze/sportelli e LED/errori sul controller robot.`,
        `Verificare gli allarmi robot scattati subito prima (es. AutoHome, Gripper, STOP).`
      ];
    } else if (lowerDesc.includes('not ready to end mission')) {
      title = 'Robot non pronto a concludere la missione';
      whatHappened =
        `Durante una missione robot (RobotExecuteMission), il braccio non ha confermato la fine missione nello stato previsto ("${alarmDesc}"), facendo andare in allarme il ciclo.`;
      solution =
        `Controllare dove si è fermato il braccio robotico (stazione sorgente o destinazione): verificare che lo sportello/alloggiamento (PartHousing) si sia aperto correttamente, che il pezzo non sia impigliato e che non sia intervenuto uno STOP o un errore pinza. Liberare l'eventuale impedimento ed eseguire il Reset Carriers.`;
      checks = [
        `Verificare posizione fisica del robot e stato del pezzo in pinza.`,
        `Controllare la comunicazione/handshake PLC ↔ Robot.`
      ];
    } else if (lowerDesc.includes('not ready to execute mission')) {
      title = 'Robot non pronto ad avviare la missione';
      whatHappened =
        `Il software ha inviato un comando di missione al robot, ma il robot non era in stato pronto per eseguirla ("${alarmDesc}").`;
      solution =
        `Assicurarsi che il robot abbia completato la fase di reset/homing senza errori e che non sia rimasta appesa una missione precedente. Eseguire un ciclo di Resetting macchina e verificare lo stato dei motori robot.`;
      checks = [
        `Verificare che il robot sia in Automatico/Ready e senza allarmi attivi.`,
        `Controllare l'eventuale errore robot precedente nella Timeline.`
      ];
    } else if (lowerDesc.includes('motor error') || lowerCode.includes('motor+error')) {
      const target = /printer/i.test(component) ? `motore rotazione stampante (${component})` : `motore ${component}`;
      title = `Errore motore su ${target}`;
      whatHappened =
        `L'azionamento del ${target} ha segnalato un errore motore ("${alarmDesc}"), bloccando la movimentazione del gruppo.`;
      solution =
        `Verificare prima meccanicamente che il gruppo ${component} ruoti/scorra liberamente senza etichette, sacche o detriti incastrati. Poi controllare il driver motore nel quadro elettrico (LED rosso/codice di fault, alimentazione 24V/potenza, fusibile e cavo encoder/motore) e procedere con un reset drive o ciclo di spegnimento/riaccensione.`;
      checks = [
        `Controllare inceppamenti meccanici o etichette bloccate sul gruppo ${component}.`,
        `Verificare LED di stato del driver, fusibili e cablaggio motore/encoder.`
      ];
    } else if (/(timeout|time out|not reached|position|axis|move|home)/i.test(lowerDesc + ' ' + lowerCode)) {
      title = `Errore movimento / timeout ${component}`;
      whatHappened =
        `Il ciclo di ${taskLabel} (${taskCode || component}) si è fermato perché ${component} non ha raggiunto la posizione attesa entro il timeout ("${alarmDesc}").`;
      solution =
        `Controllare eventuali blocchi meccanici o sensori di finecorsa disallineati su ${component}; verificare azionamento/motore, pressione pneumatica (se cilindro ad aria) e lettura encoder/sensori sul PLC.`;
      checks = [
        `Verificare assenza di ostruzioni meccaniche e stato finecorsa su ${component}.`,
        `Controllare alimentazione attuatore/motore e segnali di ingresso PLC.`
      ];
    } else {
      whatHappened =
        `Il sistema ha generato l'allarme "${alarmDesc}" sul modulo ${component} (codice: ${alarmCode}).`;
      solution =
        `Individuare il modulo/sigla ${component} sullo schema elettrico (se caricato, vedi fogli collegati qui sotto), verificare alimentazione, fusibili e sensori associati, quindi eseguire il reset allarmi da HMI.`;
      checks = [
        `Verificare stato fisico e alimentazione del componente ${component}.`,
        `Controllare le righe precedenti nel Log Completo per vedere cosa ha preceduto l'allarme.`
      ];
    }

    return { title, whatHappened, solution, checks };
  }

  /**
   * Classify a single log entry as a Technical Fail (returns null if routine or handled as Dosing Fail).
   */
  function classifyTechnicalEntry(entry) {
    if (entry.isDosingFail) return null;

    const msg = entry.message || '';
    const firstLine = msg.split('\n')[0].trim();
    const level = entry.level;
    const src = entry.source || '';
    const mth = entry.method || '';

    if (level === 'DEBUG' || level === 'TRACE') return null;
    if (src === 'AuditTrailService') return null;
    if (/Aborted\.\s*Exiting from state$/i.test(firstLine)) return null;
    if (level === 'WARN' && isBenignLifecycleWarn(entry, firstLine)) return null;

    // 1. DiagnosticMessage::OnFired
    if (src === 'DiagnosticMessage' && mth === 'OnFired') {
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
            `Le stazioni di processo sono state arrestate dal software ("stopped by software") in seguito a uno STOP o allarme di sistema.`,
          solution:
            `Questo arresto è una protezione automatica: risolvere prima l'allarme critico scattato nello stesso istante (es. STOP BUTTON o allarme Robot), quindi eseguire il reset macchina.`,
          checks: [`Verificare l'allarme principale scattato nello stesso secondo.`],
          shortLabel: 'Arresto automatico stazioni da software',
          extraDetail: sm[2]
        };
      }

      const am = firstLine.match(/^Alarm fired\.\s*ID = ([^\s]+)\s+Source = ([^\s]+)\s+Message = (.+?)\s+FireTime =/i);
      if (am) {
        const alarmId = am[1].trim();
        const alarmSrc = am[2].trim();
        const alarmMsg = am[3].trim();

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
            solution: `Risolvere prima l'allarme scatenante indicato nel messaggio, poi ripetere la procedura di ${taskLabel}.`,
            checks: [`Verificare l'allarme principale collegato.`],
            shortLabel: `${alarmSrc} bloccato: ${truncate(inner, 90)}`
          };
        }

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
            whatHappened: `La gestione allarmi (${alarmSrc}) ha segnalato "${alarmMsg}" perché un task operativo non si è arrestato nei tempi previsti.`,
            solution: `Eliminare la causa che tiene bloccato il task in attesa (es. pulsante UV, allarme hardware o stato di blocco precedente) e ripetere il reset allarmi.`,
            checks: [`Controllare i task rimasti in attesa (es. UVLampClean) negli istanti precedenti.`],
            shortLabel: `Bench.Alarm: ${alarmMsg}`
          };
        }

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
          solution: explained.solution,
          checks: explained.checks,
          shortLabel: `${component}: ${alarmMsg}`
        };
      }
    }

    // 2. Task Aborted Due to Alarm (INFO level)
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
          whatHappened: `Le stazioni di processo sono state arrestate dal software ("stopped by software") in seguito a uno STOP o allarme di sistema.`,
          solution: `Risolvere l'allarme principale scattato nello stesso istante, poi eseguire il reset delle stazioni.`,
          checks: [`Verificare l'allarme principale collegato.`],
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
        solution: explained.solution,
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
        whatHappened: `Il canale di comunicazione verso ${resName} è passato in stato di Failure ("${failMsg}", codice ${code}). Il software ha perso la comunicazione con il dispositivo.`,
        solution:
          `1) Verificare prima se l'evento coincide esattamente con una chiusura/riavvio del software (in quel caso è normale durante lo spegnimento dei driver). 2) Se avviene durante il funzionamento, controllare l'alimentazione 24V del dispositivo ${resName}, il cavo seriale RS485/Modbus o convertitore USB/Ethernet-Seriale e il relativo fusibile nel quadro.`,
        checks: [
          `Verificare alimentazione e LED di stato comunicazione sul modulo ${resName}.`,
          `Controllare cablaggio RS485/Modbus e connettori del bus di campo.`
        ],
        shortLabel: `${resName} Failure: ${failMsg}`
      };
    }

    // 4. Shaker / Driver Fault (INFO in Shaking::.ctor)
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
          ? `Il driver elettronico che comanda l'agitatore ${unit} è in stato di FAULT. A ogni controllo del modulo Shaking il driver risulta bloccato in errore.`
          : `Il driver del componente hardware ${unit} segnala stato di FAULT nel modulo ${src}.`,
        solution: isShaker
          ? `Se sia Shaker1 sia Shaker2 sono in fault contemporaneamente, verificare subito la linea di alimentazione/sicurezza comune (Safety Area Shaker, relè sicurezze, fusibile alimentazione driver). Altrimenti aprire il quadro, leggere il LED/codice di fault sul driver di ${unit}, verificare che l'agitatore non sia bloccato meccanicamente ed eseguire un power-cycle (togliere e ridare alimentazione al driver).`
          : `Verificare alimentazione, fusibili e LED di errore sul driver di ${unit}, rimuovere eventuali blocchi meccanici ed eseguire un reset alimentazione.`,
        checks: [
          `Verificare stato LED/allarme sul driver di ${unit} nel quadro elettrico.`,
          `Controllare alimentazione 24V/potenza, fusibili e stato Safety Area Shaker.`,
          `Controllare che il meccanismo non sia bloccato o in sovraccarico.`
        ],
        shortLabel: `${unit} driver fault`
      };
    }

    // 5. Previous instance already running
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
        whatHappened: `È stato lanciato un secondo avvio di APOTECAbag mentre un'istanza era già aperta (o ancora in fase di chiusura). Dopo 5 secondi il secondo processo si è chiuso.`,
        solution: `Attendere sempre 10–15 secondi dopo la chiusura prima di riaprire APOTECAbag. Se il programma sembra chiuso ma non riparte, aprire Gestione Attività di Windows (Task Manager) e terminare eventuale processo residuo Loccioni.ApotecaBag.exe.`,
        checks: [`Controllare in Task Manager eventuali istanze bloccate di Loccioni.ApotecaBag.exe.`],
        shortLabel: 'Istanza APOTECAbag già in esecuzione'
      };
    }

    // 6. Global Mutex Access Denied
    if (/UnauthorizedAccessException:.*Global\\.*ApotecaBag/i.test(msg) || /TypeInitializationException.*PreviousInstance/i.test(msg)) {
      return {
        signature: 'BOOTSTRAP_MUTEX_ACCESS_DENIED',
        severity: 'critical',
        category: 'Permessi Windows / Avvio',
        role: 'root',
        component: 'PreviousInstance',
        code: 'UnauthorizedAccessException',
        title: 'Avvio bloccato: accesso negato al mutex di sistema (utente Windows)',
        whatHappened: `Windows ha negato l'accesso al mutex globale dell'applicazione (UnauthorizedAccessException), tipicamente perché APOTECAbag è stato lanciato con un utente Windows diverso (es. farmacista vs Administrator) mentre esiste già una sessione/processo di un altro utente.`,
        solution: `Chiudere eventuali sessioni Windows secondarie o terminare Loccioni.ApotecaBag.exe dall'altro utente (Task Manager → Dettagli → mostra processi di tutti gli utenti). Avviare sempre APOTECAbag con l'utente Windows standard configurato per la macchina; se persiste, riavviare il PC.`,
        checks: [
          `Verificare processi attivi sotto altri utenti Windows.`,
          `Evitare di alternare esecuzione come Administrator e utente farmacista senza riavvio.`
        ],
        shortLabel: 'Conflitto permessi utente Windows sul mutex globale'
      };
    }

    // 7. UI Unhandled Exception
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
          ? `L'interfaccia grafica ha generato un'eccezione imprevista (${excM[1].split('.').pop()}: "${excM[2].trim()}") mostrando un popup di errore all'operatore.`
          : `L'interfaccia grafica ha catturato un errore software non gestito.`,
        solution: `Confermare il popup e verificare se l'interfaccia risponde correttamente; in caso di schermata bloccata, chiudere e riavviare l'applicazione APOTECAbag a macchina ferma. Se il crash si ripete sempre sulla stessa schermata, salvare il report Markdown e inviarlo al supporto software Loccioni.`,
        checks: [
          `Controllare nel Log Completo l'azione eseguita subito prima del popup.`,
          `Riavviare l'applicazione se l'UI resta instabile.`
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
        whatHappened: `Il task di automazione ${taskName} (${taskLabel}) si è bloccato per un'eccezione software interna: "${truncate(exc, 220)}".`,
        solution: `Eseguire un reset della procedura/macchina e ripetere il ciclo. Se l'eccezione (es. ArgumentOutOfRangeException) si ripresenta sistematicamente nello stesso passaggio, verificare i parametri di configurazione del task e segnalare lo stack trace al supporto software Loccioni.`,
        checks: [
          `Verificare le righe immediatamente precedenti per capire quale passo del task ha fallito.`,
          `Eseguire reset ciclo prima di riprendere la lavorazione.`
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
        whatHappened: `La macchina a stati del task ${taskName} è stata forzata in arresto senza completare la terminazione normale (conseguenza dell'eccezione interna).`,
        solution: `Conseguenza diretta dell'eccezione del task: resettare la macchina prima di rilanciare la procedura.`,
        checks: [`Verificare l'eccezione immediatamente precedente sullo stesso task.`],
        shortLabel: `${taskName} forzato in stop`
      };
    }

    // 9. Operator Login Failed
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
          ? `È stata inserita una password errata nella schermata di accesso operatore.`
          : `È stato tentato l'accesso con uno username non presente nel sistema.`,
        solution: `Verificare maiuscole/minuscole (Caps Lock) e credenziali dell'operatore; se l'utenza non esiste, farla abilitare dall'amministratore APOTECA.`,
        checks: [`Verificare credenziali operatore.`],
        shortLabel: isWrongPwd ? 'Login fallito (password errata)' : 'Login fallito (utente sconosciuto)'
      };
    }

    // 10. WebSocket internal security connection closed
    if (src === 'WebSocketClient' && mth === 'Ws_OnClose') {
      return {
        signature: 'WS_INTERNAL_CLOSE_1006',
        severity: 'warning',
        category: 'Comunicazione Interna',
        role: 'root',
        component: 'WebSocketClient',
        code: 'WS 1006',
        title: 'Disconnessione WebSocket servizio sicurezza locale (localhost:9000)',
        whatHappened: `La connessione WebSocket interna verso ws://localhost:9000 si è chiusa in modo anomalo (codice 1006).`,
        solution: `Se coincide con la chiusura/riavvio di APOTECAbag non richiede alcun intervento. Se invece accade durante il lavoro normale e scollega l'operatore, verificare nei Servizi di Windows che il webservice locale sulla porta 9000 sia attivo e riavviare l'applicazione.`,
        checks: [`Controllare se precede o segue subito una chiusura software.`],
        shortLabel: 'Chiusura WebSocket localhost:9000 (code 1006)'
      };
    }

    // 11. ContentTape UI warnings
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
        whatHappened: `L'interfaccia ha rilevato più di un messaggio assegnato allo stesso contenitore UI ("Max 1 per container"). Non ha impatti meccanici.`,
        solution: `Nessun intervento hardware richiesto. Se i banner o messaggi operatore risultano sovrapposti, riavviare l'interfaccia software a fine lotto.`,
        checks: [`Ignorabile se l'UI visualizza correttamente i messaggi operatore.`],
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
        whatHappened: `L'UI ha provato ad aggiornare un messaggio operatore già chiuso ("Operator message doesn't exist").`,
        solution: `Anomalia minore di sincronizzazione UI senza impatto sulla macchina: nessuna azione necessaria.`,
        checks: [`Nessuna azione richiesta salvo blocco popup.`],
        shortLabel: 'Messaggio operatore già rimosso'
      };
    }

    // 12. ServiceBroker::RemoveAll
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
        whatHappened: `In chiusura/logout, ServiceBroker::RemoveAll ha provato a rimuovere uno stato utente non presente nella tabella locale.`,
        solution: `Accade tipicamente alla chiusura del programma con utenze di servizio/admin non sincronizzate nel DB locale: non blocca la produzione. Se ricorrente, verificare l'anagrafica utenti con l'amministratore.`,
        checks: [`Verificare se coincide con la chiusura dell'applicativo.`],
        shortLabel: 'Utente non trovato in ServiceBroker::RemoveAll',
        extraDetail: um ? um[1] : ''
      };
    }

    // 13. Task Stop Timeout (Final::StopTasks WARN)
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
          ? `Il task ${taskCode} (${shortType}) non si è arrestato entro il timeout perché è rimasto fermo in attesa di: "${waitState}"${isUvButton ? ' (pressione pulsante fisico lampada UV)' : ''}.`
          : `Il task ${taskCode} (${shortType}) non ha risposto al comando di arresto entro il tempo limite.`,
        solution: isUvButton
          ? `Se questo warning compare in coppia con l'allarme di accensione 21TA11, risolvere prima il guasto sul reattore/lampada UV-C (21TA11). Altrimenti verificare che il pulsante fisico di consenso lampada UV non sia bloccato o in attesa di conferma operatore.`
          : `Verificare quale condizione di attesa blocca il task ${shortType} (sensore, sportello o conferma operatore) ed eseguire il reset ciclo.`,
        checks: [`Verificare eventuali allarmi scattati nello stesso istante.`],
        shortLabel: `${shortType} bloccato in attesa (${waitState || 'timeout stop'})`
      };
    }

    // 14. Task Aborted (without explicit "Due to alarm:")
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
          whatHappened: `Le stazioni di processo sono state arrestate dal software ("stopped by software") in seguito a uno STOP o allarme.`,
          solution: `Risolvere l'allarme principale collegato e ripetere il reset delle stazioni.`,
          checks: [`Verificare l'allarme principale scattato nello stesso istante.`],
          shortLabel: 'Arresto automatico stazioni da software',
          extraDetail: taskCode.split('.')[0]
        };
      }
      if (/^Motor Error$/i.test(reason)) {
        const exp = explainAlarmDetail('PrinterRotationDrive', 'PrinterRotationDrive.Motor+Error', 'Motor Error', taskType, taskCode);
        return {
          signature: canonicalAlarmSignature('PrinterRotationDrive.Motor+Error', 'Motor Error'),
          severity: 'critical',
          category: 'Allarme Macchina',
          role: 'root',
          component: 'PrinterRotationDrive',
          code: 'PrinterRotationDrive.Motor+Error',
          title: exp.title,
          whatHappened: exp.whatHappened,
          solution: exp.solution,
          checks: exp.checks,
          shortLabel: 'PrinterRotationDrive: Motor Error'
        };
      }
      if (/^STOP BUTTON PRESSED$/i.test(reason)) {
        const exp = explainAlarmDetail('Bench', 'Bench.STOP+BUTTON+PRESSED', 'STOP BUTTON PRESSED', taskType, taskCode);
        return {
          signature: canonicalAlarmSignature('Bench.STOP+BUTTON+PRESSED', 'STOP BUTTON PRESSED'),
          severity: 'critical',
          category: 'Allarme Macchina',
          role: 'root',
          component: 'Bench',
          code: 'Bench.STOP+BUTTON+PRESSED',
          title: exp.title,
          whatHappened: exp.whatHappened,
          solution: exp.solution,
          checks: exp.checks,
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
          whatHappened: `Alcune fasi della procedura guidata di pulizia sono state fermate o saltate ("Aborted. Stop").`,
          solution: `Se lo skip è stato voluto dall'operatore durante la pulizia guidata non è un guasto tecnico; altrimenti verificare perché la pulizia è stata interrotta.`,
          checks: [`Confermare con l'operatore se le fasi di pulizia sono state saltate volontariamente.`],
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
          ? `Il task di gestione allarme (${taskCode}) è andato in timeout ("${reason || 'Time out elapsed'}") perché il blocco precedente non è stato risolto in tempo.`
          : `Il task ${taskType} (${taskCode}) è stato interrotto: "${reason || 'motivo non specificato'}".`,
        solution: `Risolvere l'allarme o il guasto hardware immediatamente precedente sullo stesso thread (${entry.thread}), quindi eseguire un reset ciclo.`,
        checks: [`Verificare le righe precedenti nel Log Completo sul thread ${entry.thread}.`],
        shortLabel: `${taskCode} Aborted (${reason || 'timeout'})`
      };
    }

    // 15. Standalone Time out elapsed
    if (/^time\s*out\s+elapsed$/i.test(firstLine)) {
      return {
        signature: `TIMEOUT_ELAPSED|${src}|${mth}`,
        severity: 'warning',
        category: 'Timeout Operativo',
        role: 'consequence',
        component: src || 'StateMachine',
        code: `${src}::${mth}`,
        title: `Timeout scaduto in ${src}`,
        whatHappened: `La macchina a stati (${src} → ${mth}) ha superato il tempo massimo di attesa ("Time out elapsed").`,
        solution: `Individuare quale task o dispositivo non ha risposto nello stesso istante (vedi allarme principale correlato) e risolverne il blocco.`,
        checks: [`Controllare l'allarme principale collegato sullo stesso thread.`],
        shortLabel: `Timeout macchina a stati (${src})`
      };
    }

    // 16. Explicit FATAL or ERROR
    if (level === 'FATAL' || level === 'ERROR') {
      return classifyErrorOrException(entry, firstLine, msg, false);
    }

    // 17. Explicit WARN catch-all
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
        whatHappened: `Il modulo ${src || 'applicativo'} ha registrato un avviso: "${truncate(firstLine, 220)}".`,
        solution: `Verificare nel Log Completo le righe circostanti per capire se l'avviso è isolato oppure anticipa un blocco macchina o una disconnessione.`,
        checks: [`Ispezionare il contesto del log intorno a questo avviso.`],
        shortLabel: truncate(firstLine, 90)
      };
    }

    // 18. Hidden anomalies logged as INFO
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
    let solution = '';
    let checks = [];

    if (/SqlException|SQLite|PostgreSQL|MySql|database|deadlock|connection pool|EF Core/i.test(combined)) {
      category = 'Errore Database';
      title = `Errore di connessione o query database (${src})`;
      whatHappened = `Il modulo ${src} non è riuscito a leggere/scrivere sul database: "${truncate(excDetail, 220)}".`;
      solution = `Verificare che il servizio SQL Server / Database sia avviato e raggiungibile in rete, controllare lo spazio disco del server DB e ripetere l'operazione dopo il ripristino della connessione.`;
      checks = [`Verificare stato servizio DB e rete.`, `Controllare spazio disco sul server database.`];
    } else if (/OutOfMemory/i.test(combined)) {
      category = 'Memoria Esaurita';
      title = `Esaurimento memoria RAM (OutOfMemory) in ${src}`;
      whatHappened = `Il processo applicativo (x86 32-bit) ha esaurito la memoria disponibile ("${truncate(excDetail, 200)}").`;
      solution = `Salvare/concludere il lotto corrente, chiudere completamente APOTECAbag e riavviare l'applicazione (o il PC) per liberare la RAM. Se accade spesso, inviare i log al supporto software per verificare possibili memory leak.`;
      checks = [`Pianificare un riavvio controllato del software.`];
    } else if (/SocketException|HttpRequestException|SerialPort|Modbus|OPC|PLC|COM\d+|timeout|unreachable|disconnected|refused/i.test(combined)) {
      category = 'Errore Comunicazione';
      title = `Errore comunicazione dispositivo / rete (${src})`;
      whatHappened = `Problema di comunicazione (timeout o caduta collegamento) nel modulo ${src}: "${truncate(excDetail, 220)}".`;
      solution = `Controllare cavo di rete/seriale, alimentazione del dispositivo o PLC collegato, eventuale switch/convertitore COM-USB e verificare che porta COM o indirizzo IP siano raggiungibili prima di riavviare il servizio.`;
      checks = [`Verificare cavi, alimentazione e porta COM/IP del dispositivo.`];
    } else if (/IOException|UnauthorizedAccess|FileNotFound|DirectoryNotFound|disk full|sharing violation/i.test(combined)) {
      category = 'Errore File / Disco';
      title = `Errore accesso file o disco (${src})`;
      whatHappened = `Il software non è riuscito ad accedere a un file o percorso di sistema (${src}): "${truncate(excDetail, 220)}".`;
      solution = `Controllare spazio libero su disco, permessi dell'utente Windows in uso e verificare che nessun altro programma o antivirus stia bloccando il file.`;
      checks = [`Verificare spazio disco e permessi cartella.`];
    } else if (/NullReference|ArgumentNull|ArgumentOutOfRange|InvalidOperation|IndexOutOfRange|KeyNotFound|FormatException/i.test(combined)) {
      category = 'Eccezione Software';
      title = `Eccezione software ${excName || ''} in ${src}`.trim();
      whatHappened = `Errore interno nel codice del modulo ${src}${mth && mth !== '-' ? ` (${mth})` : ''}: "${truncate(excDetail, 220)}".`;
      solution = `Verificare le righe precedenti nel log per individuare l'operazione che ha innescato l'eccezione, eseguire un reset ciclo (o riavvio software se bloccato) e allegare il report al ticket di assistenza software.`;
      checks = [`Controllare il contesto subito prima dell'eccezione.`];
    } else {
      whatHappened = `Il modulo ${src}${mth && mth !== '-' ? ` (${mth})` : ''} ha segnalato un'anomalia: "${truncate(excDetail, 240)}".`;
      solution = `Aprire le righe di contesto nel Log Completo per verificare l'operazione in corso; se l'anomalia si ripete in modo ciclico, verificare il componente associato sullo schema elettrico o riavviare il ciclo.`;
      checks = [`Ispezionare il contesto del log prima e dopo la riga.`];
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
      solution,
      checks,
      shortLabel: truncate(firstLine, 95)
    };
  }

  // ===========================================================================
  // MAIN ANALYSIS ORCHESTRATOR
  // ===========================================================================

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

    // Pass 1: Extract Dosing Fails & Production metrics
    const dosingReport = extractDosingReport(allEntries);

    // Pass 2: Extract Technical Fails & Routine counts
    const incidentMap = new Map();
    const anomalyOccurrences = [];
    const routineCounts = new Map();
    let appStartupsCount = 0;

    for (let i = 0; i < allEntries.length; i++) {
      const entry = allEntries[i];
      if (entry.source === 'Logger' && entry.method === 'LogFolder') {
        appStartupsCount++;
      }

      const info = classifyTechnicalEntry(entry);
      if (!info) {
        if (!entry.isDosingFail) {
          const rKey = `${entry.source}::${entry.method}`;
          routineCounts.set(rKey, (routineCounts.get(rKey) || 0) + 1);
        }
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
          solution: info.solution || '',
          checks: info.checks || [],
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

    // Correlate cascading technical consequences to root technical incidents
    const rootIncidents = allIncidents.filter((i) => i.role === 'root');
    const consequenceIncidents = allIncidents.filter((i) => i.role === 'consequence');

    for (const cons of consequenceIncidents) {
      let bestParent = null;
      let bestScore = 0;

      for (const root of rootIncidents) {
        if (root.id === cons.id) continue;

        if (
          cons.signature.startsWith('CASCADE_BENCH_ALARM|') &&
          root.code &&
          cons.firstEntry.message.includes(root.code)
        ) {
          if (root.code.includes('ALARM+ROBOT+IN+ERROR')) {
            const rootMsgPart = root.shortLabel.split(': ').slice(1).join(': ');
            if (rootMsgPart && !cons.firstEntry.message.includes(rootMsgPart)) continue;
          }
          bestParent = root;
          bestScore = 999;
          break;
        }

        if (
          cons.signature.startsWith('TASK_FORCED_STOP|') &&
          root.signature.startsWith('TASK_INTERNAL_EXC|') &&
          cons.component === root.component
        ) {
          bestParent = root;
          bestScore = 950;
          break;
        }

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

    // Hourly histogram (include both technical anomalies and dosing fails)
    const hourlyLocalTotals = new Map();
    const hourlyUtcTotals = new Map();
    const addHour = (map, key, isCrit) => {
      const cur = map.get(key) || { total: 0, critical: 0, warning: 0 };
      cur.total++;
      if (isCrit) cur.critical++;
      else cur.warning++;
      map.set(key, cur);
    };

    for (const inc of allIncidents) {
      const isCrit = inc.severity === 'fatal' || inc.severity === 'critical';
      for (const [k, v] of inc.hourlyLocal.entries()) {
        const cur = hourlyLocalTotals.get(k) || { total: 0, critical: 0, warning: 0 };
        cur.total += v;
        if (isCrit) cur.critical += v;
        else cur.warning += v;
        hourlyLocalTotals.set(k, cur);
      }
      for (const [k, v] of inc.hourlyUtc.entries()) {
        const cur = hourlyUtcTotals.get(k) || { total: 0, critical: 0, warning: 0 };
        cur.total += v;
        if (isCrit) cur.critical += v;
        else cur.warning += v;
        hourlyUtcTotals.set(k, cur);
      }
    }
    for (const df of dosingReport.fails) {
      if (df.entry.localMs !== null) {
        const lc = global.ApotecaParser.formatClockFromMs(df.entry.localMs);
        addHour(hourlyLocalTotals, `${lc.date} ${lc.time.slice(0, 2)}`, true);
      }
      if (df.entry.utcMs !== null) {
        const uc = global.ApotecaParser.formatClockFromMs(df.entry.utcMs);
        addHour(hourlyUtcTotals, `${uc.date} ${uc.time.slice(0, 2)}`, true);
      }
    }

    // Unified timeline episodes (both dosing fails and primary technical episodes)
    const timelineEpisodes = [];
    for (const inc of primaryIncidents) {
      for (const ep of inc.episodes) {
        timelineEpisodes.push({
          kind: 'technical',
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
    for (const df of dosingReport.fails) {
      timelineEpisodes.push({
        kind: 'dosing',
        dosingFail: df,
        startEntry: df.entry,
        endEntry: df.entry,
        startUtcMs: df.entry.utcMs,
        endUtcMs: df.entry.utcMs,
        startLocalMs: df.entry.localMs,
        endLocalMs: df.entry.localMs,
        count: 1,
        durationMs: 0
      });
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
      dosingReport,
      allEntries,
      firstDated,
      lastDated,
      appStartupsCount
    );

    const totalLines = parsedFiles.reduce((acc, f) => acc + f.totalLines, 0);

    return {
      files: parsedFiles,
      entries: allEntries,
      dosingReport,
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
        dosingFailCount: dosingReport.failCount,
        dosingCompletedCount: dosingReport.completedCount,
        primaryIncidentCount: primaryIncidents.length,
        allIncidentCount: allIncidents.length,
        totalAnomalies: anomalyOccurrences.length + dosingReport.failCount,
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
    dosingReport,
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

    if (primaryIncidents.length === 0 && dosingReport.failCount === 0) {
      return {
        status: 'healthy',
        headline: 'Nessun fail di dosaggio o guasto tecnico rilevato.',
        body: `${fileLabel}${periodText} sono state analizzate ${allEntries.length.toLocaleString('it-IT')} voci senza rilevare scarti di dosaggio, allarmi macchina o eccezioni.`
      };
    }

    const criticalTech = primaryIncidents.filter(
      (i) => i.severity === 'fatal' || i.severity === 'critical'
    ).length;

    const headlineParts = [];
    if (dosingReport.failCount > 0) {
      headlineParts.push(
        `${dosingReport.failCount} ${dosingReport.failCount === 1 ? 'fail di dosaggio' : 'fail di dosaggio'}`
      );
    }
    if (criticalTech > 0) {
      headlineParts.push(
        `${criticalTech} ${criticalTech === 1 ? 'fail tecnico critico' : 'fail tecnici critici'}`
      );
    } else if (primaryIncidents.length > 0) {
      headlineParts.push(`${primaryIncidents.length} avvisi tecnici`);
    }

    const headline = `Rilevati ${headlineParts.join(' e ')}.`;

    let body = `${fileLabel}${periodText} sono state analizzate ${allEntries.length.toLocaleString('it-IT')} voci di log.`;
    if (dosingReport.totalAttempts > 0) {
      body += ` Dosaggi: ${dosingReport.completedCount} OK e ${dosingReport.failCount} scarti/fail.`;
    }
    if (primaryIncidents.length > 0) {
      const topDescriptions = primaryIncidents.slice(0, 3).map((inc) => {
        const countPart = inc.count > 1 ? `${inc.count.toLocaleString('it-IT')}×` : '1×';
        return `${inc.title} (${countPart})`;
      });
      const extra = primaryIncidents.length - topDescriptions.length;
      body += ` Principali fail tecnici: ${topDescriptions.join('; ')}${extra > 0 ? ` e altri ${extra}` : ''}.`;
    }
    if (appStartupsCount > 2) {
      body += ` Rilevati anche ${appStartupsCount} avvii/riavvii del processo.`;
    }

    return {
      status: dosingReport.failCount > 0 || criticalTech > 0 ? 'critical' : 'warning',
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
