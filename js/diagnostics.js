/**
 * APOTECAbag Diagnostics Engine — Plain-Italian, Operator-Friendly Output
 * Separates:
 *   1. Fail di Dosaggio (scarti, fuori tolleranza, lotto, farmaco, pesi, motivo chiaro)
 *   2. Fail Tecnici Principali (solo veri problemi macchina/hardware/robot, raggruppati
 *      in modo intelligente e spiegati in italiano semplice con passi pratici)
 *   3. Note Secondarie / Software (errori UI minori, password errate, doppi avvii,
 *      chiusure WebSocket, fasi pulizia saltate — tenuti da parte per non fare confusione)
 */
(function (global) {
  'use strict';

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
    // Group all robot "NOT READY" operational blocks together so they don't flood the user
    if (
      /Robot\.Tasks\.(RobotExecuteMission|RobotResetError)/i.test(alarmId) ||
      /robot\s+not\s+ready\s+to\s+(move|end|execute)/i.test(alarmMsg || '')
    ) {
      return 'ALARM_CANON|ROBOT_NOT_READY_GROUP';
    }
    return `ALARM_CANON|${alarmId}`;
  }

  function formatDurationIT(ms) {
    if (!ms || ms < 1000) return 'pochi secondi';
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
    return parts.join(' ') || 'pochi secondi';
  }

  function formatCadenceIT(count, spanMs) {
    if (count <= 1 || !spanMs || spanMs <= 0) return '1 volta';
    const avgSec = spanMs / 1000 / (count - 1);
    if (avgSec < 1) return `~${Math.round(1000 / Math.max(avgSec * 1000, 1))} volte/sec`;
    if (avgSec < 90) return `ogni ~${Math.round(avgSec)}s`;
    if (avgSec < 3600) return `ogni ~${Math.round(avgSec / 60)} min`;
    return `ogni ~${(avgSec / 3600).toFixed(1)}h`;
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
  // 1. DOSING FAILS EXTRACTION (Simple & Direct)
  // ===========================================================================

  function parseLotCatalogMessage(msg) {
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

    if (measured !== null && lower !== null && upper !== null) {
      if (measured > upper) {
        const diff = Math.round(measured - upper);
        return {
          errorType: `Sovradosaggio: +${diff} mg sopra il limite`,
          explanation: `La macchina ha dosato ${measured} mg (${(measured / 1000).toFixed(2)} g), ma il massimo consentito era ${upper} mg. La sacca è stata scartata automaticamente.`,
          steps: [
            'Controlla che la bilancia non abbia subito urti, correnti d’aria o trazioni del tubo.',
            'Verifica che il tubo della pompa peristaltica non goccioli o non sia schiacciato male.',
            'Se capita di nuovo sulla stessa sacca, verifica la calibrazione della bilancia.'
          ]
        };
      }
      if (measured < lower) {
        const diff = Math.round(lower - measured);
        return {
          errorType: `Sottodosaggio: -${diff} mg sotto il limite`,
          explanation: `La macchina ha dosato solo ${measured} mg (${(measured / 1000).toFixed(2)} g), ma il minimo consentito era ${lower} mg. La sacca è stata scartata automaticamente.`,
          steps: [
            'Controlla se la Bulk Bag o il flacone sorgente era finito o quasi vuoto.',
            'Verifica che non ci siano bolle d’aria nel tubo o problemi di priming.',
            'Controlla che lo spike/ago sia forato bene e non ostruito.'
          ]
        };
      }
    }

    if (code === -744 || instr.includes('scrap the preparation after error on final product')) {
      return {
        errorType: 'Sacca scartata dopo un blocco macchina (codice -744)',
        explanation: `La preparazione non è stata completata ed è stata mandata allo scarto dal sistema perché si è verificato un blocco/errore mentre la sacca era in lavorazione.`,
        steps: [
          'Guarda qui sotto l’allarme o il messaggio operatore appena precedente per vedere cosa ha fermato la macchina.',
          'Smaltisci la sacca scartata, verifica che l’area di lavoro sia libera e ripeti la preparazione.'
        ]
      };
    }

    if (instr.includes('check_injection_bulkbag')) {
      return {
        errorType: `Errore di dosaggio da Bulk Bag${code !== null ? ` (codice ${code})` : ''}`,
        explanation: `Il controllo peso dopo l’iniezione dalla Bulk Bag è fallito e la preparazione è stata scartata.`,
        steps: [
          'Controlla il liquido rimasto nella Bulk Bag e l’inserimento dello spike.',
          'Verifica che non ci sia aria nella linea della pompa peristaltica e controlla la bilancia.'
        ]
      };
    }

    if (instr.includes('check_injection_solvent')) {
      return {
        errorType: `Errore di dosaggio solvente${code !== null ? ` (codice ${code})` : ''}`,
        explanation: `Il controllo peso sull’iniezione del solvente/diluente non è andato a buon fine.`,
        steps: [
          'Controlla la sacca solvente, il tubo della pompa diluente e la lettura della bilancia.'
        ]
      };
    }

    if (instr.includes('check_injection_component') || instr.includes('vial')) {
      return {
        errorType: `Errore di dosaggio farmaco / flacone${code !== null ? ` (codice ${code})` : ''}`,
        explanation: `Il controllo del dosaggio del principio attivo ha dato esito negativo e la preparazione è stata scartata.`,
        steps: [
          'Controlla se il flacone era vuoto, con schiuma/bolle d’aria o forato male.',
          'Verifica ago/siringa e stabilità della bilancia.'
        ]
      };
    }

    return {
      errorType: `Scarto di dosaggio${code !== null ? ` (codice ${code})` : ''}`,
      explanation: `La preparazione è stata scartata dal sistema (${fail.instructionCode || 'esito negativo'}).`,
      steps: [
        'Controlla le righe di dettaglio qui sotto per verificare pesi ed eventuali allarmi nello stesso minuto.'
      ]
    };
  }

  function extractDosingReport(allEntries) {
    const dosingFails = [];
    const completedPreparations = [];
    const knownLots = new Map();
    let activeLot = null;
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

    const recentEvents = [];

    for (let i = 0; i < allEntries.length; i++) {
      const e = allEntries[i];
      const msg = e.message || '';
      const fl = msg.split('\n')[0].trim();
      const src = e.source || '';
      const mth = e.method || '';

      if (src === 'RequestsEngine' && /^M\d+#/.test(fl)) {
        const lots = parseLotCatalogMessage(fl);
        for (const lot of lots) knownLots.set(lot.lotId, lot);
        if (lots.length > 0 && !activeLot) activeLot = lots[0];
        continue;
      }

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

      if (src === 'Injection' && mth === 'ExecutionOfInstruction') {
        const tm = fl.match(/^Tolerance:\s*([\d.]+)/i);
        if (tm) ensureCycle(e).tolerancePct = parseFloat(tm[1]);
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
          ensureCycle(e).totalWeightG = parseFloat(m[1]);
          continue;
        }
      } else if (src === 'CheckInjection' && mth === 'ExecutionOfInstruction') {
        const m = fl.match(/Out Tolerance:\s*([\d.-]+)/i);
        if (m) ensureCycle(e).measuredWeightMg = parseFloat(m[1]);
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
            completedPreparations.push({ entry: e, prepId: c.prepId, station: c.station, lot: activeLot });
          } else {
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
                station: curCycle?.station ?? 'Dosaggio',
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
        if (lots.length > 0) lot = lots[0];
      }
    }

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
      steps: diag.steps,
      action: diag.steps.join(' ')
    };
  }

  // ===========================================================================
  // 2. TECHNICAL FAILS (Plain-Italian, Short Steps, Minor Noise Separated!)
  // ===========================================================================

  function explainAlarmDetail(component, alarmCode, alarmDesc) {
    const lowerDesc = (alarmDesc || '').toLowerCase();
    const lowerCode = (alarmCode || '').toLowerCase();

    if (lowerDesc.includes('not able to turn on') || lowerCode.includes('switchon')) {
      return {
        title: `Il componente ${component} non si accende (ciclo pulizia bloccato)`,
        whatHappened: `La macchina ha provato ad accendere ${component} durante la pulizia, ma non ha ricevuto conferma che si sia acceso e ha bloccato il ciclo.`,
        steps: [
          `Controlla se arriva corrente al componente ${component} (fusibile, alimentazione, connettore).`,
          `Verifica che il componente o la lampada collegata non sia bruciato/scollegato.`,
          `Se fisicamente si accende ma l’errore resta, controlla il sensore/trasduttore di corrente che manda il segnale di ritorno al PLC.`
        ]
      };
    }

    if (lowerDesc.includes('not able to turn off') || lowerCode.includes('switchoff')) {
      return {
        title: `Il componente ${component} non si spegne`,
        whatHappened: `La macchina ha comandato lo spegnimento di ${component}, ma risulta ancora acceso.`,
        steps: [
          `Controlla che il relè di comando di ${component} non abbia il contatto incollato.`,
          `Verifica il segnale di ritorno sul PLC.`
        ]
      };
    }

    if (lowerDesc.includes('stop button pressed') || lowerCode.includes('stop+button+pressed')) {
      return {
        title: 'È stato premuto il pulsante di STOP / Emergenza',
        whatHappened: `Qualcuno (o un contatto sul circuito di sicurezza) ha premuto il pulsante di STOP. La macchina si è fermata subito per sicurezza.`,
        steps: [
          `Sblocca il fungo/pulsante di STOP e verifica che dentro la macchina non ci sia nulla fuori posto.`,
          `Riarma le sicurezze e fai il reset macchina dal pannello.`
        ]
      };
    }

    if (lowerDesc.includes('autohome failed')) {
      return {
        title: 'Robot bloccato: azzeramento automatico fallito (AutoHome)',
        whatHappened: `Il braccio robotico non è riuscito a tornare nella sua posizione di riposo (Home).`,
        steps: [
          `Guarda dentro la camera di lavoro che non ci siano flaconi, sacche o tappi caduti in mezzo al percorso del robot.`,
          `Controlla sul controller del robot se c’è un errore di collisione o motori spenti, poi ripeti l’AutoHome.`
        ]
      };
    }

    if (lowerDesc.includes('gripper state error')) {
      return {
        title: 'Robot bloccato: errore sulla pinza (Gripper)',
        whatHappened: `La pinza del robot non risulta né aperta né chiusa come previsto (probabile pezzo incastrato o sensore pinza fuori posizione).`,
        steps: [
          `Controlla subito la pinza del robot e togli eventuali sacche, flaconi o tappi incastrati.`,
          `Se la pinza è libera, controlla pressione aria, sensori di apertura/chiusura sulla pinza e cavo sul polso.`
        ]
      };
    }

    if (/not ready to (move after resetting|end mission|execute mission)/i.test(lowerDesc)) {
      return {
        title: 'Robot non pronto a muoversi o a completare la missione',
        whatHappened: `Il robot non ha risposto come "pronto" ai comandi di lavoro o di reset (capita spesso dopo uno STOP, un errore pinza o una collisione non ancora sbloccata).`,
        steps: [
          `Controlla che tutti gli sportelli siano chiusi e che non ci siano allarmi attivi sul controller del robot.`,
          `Verifica visivamente la posizione del braccio e del pezzo in pinza, poi fai un Reset completo della macchina (se non sblocca, riavvia il controller robot).`
        ]
      };
    }

    if (lowerDesc.includes('motor error') || lowerCode.includes('motor+error')) {
      const target = /printer/i.test(component) ? 'stampante (rotazione etichette)' : component;
      return {
        title: `Motore bloccato sulla ${target}`,
        whatHappened: `Il motore di ${component} è andato in errore e si è fermato.`,
        steps: [
          `Controlla a mano che non ci siano etichette, sacche o parti incastrate che bloccano la rotazione.`,
          `Apri il quadro elettrico e guarda se il driver del motore ha un LED rosso acceso; prova a togliere e ridare alimentazione al driver.`
        ]
      };
    }

    return {
      title: `Allarme su ${component}: ${alarmDesc}`,
      whatHappened: `Il componente ${component} ha generato l’allarme "${alarmDesc}" fermando il ciclo.`,
      steps: [
        `Controlla fisicamente il componente ${component} e la sua alimentazione (se carichi lo schema PDF vedi subito il foglio esatto).`,
        `Fai il reset allarmi dal pannello operatore.`
      ]
    };
  }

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
          tier: 'minor',
          category: 'Arresto Stazioni',
          role: 'consequence',
          component: 'Stazioni',
          code: 'StationStopAlarm',
          title: 'Stazioni fermate automaticamente per sicurezza',
          whatHappened: `Il software ha fermato le stazioni di lavoro come reazione di sicurezza a uno STOP o a un allarme.`,
          steps: [`È solo una conseguenza: risolvi prima l’allarme principale qui sopra.`],
          shortLabel: 'Stazioni fermate da software',
          extraDetail: sm[2]
        };
      }

      const am = firstLine.match(/^Alarm fired\.\s*ID = ([^\s]+)\s+Source = ([^\s]+)\s+Message = (.+?)\s+FireTime =/i);
      if (am) {
        const alarmId = am[1].trim();
        const alarmSrc = am[2].trim();
        const alarmMsg = am[3].trim();

        if (/^Due to alarm:/i.test(alarmMsg)) {
          const inner = alarmMsg.replace(/^Due to alarm:\s*/i, '').trim();
          return {
            signature: `CASCADE_BENCH_ALARM|${alarmSrc}|${inner.split(':')[0]}`,
            severity: 'warning',
            tier: 'minor',
            category: 'Effetto secondario',
            role: 'consequence',
            component: alarmSrc,
            code: alarmId,
            title: `Reset macchina bloccato da un altro allarme`,
            whatHappened: `La procedura ${alarmSrc} non è riuscita a partire a causa dell’allarme: "${truncate(inner, 140)}".`,
            steps: [`Risolvi prima l’allarme principale collegato.`],
            shortLabel: `${alarmSrc} bloccato`
          };
        }

        if (alarmSrc === 'Bench.Alarm') {
          return {
            signature: `BENCH_ALARM|${normalizeMessageSignature(alarmMsg)}`,
            severity: 'warning',
            tier: 'minor',
            category: 'Timeout',
            role: 'consequence',
            component: 'Bench.Alarm',
            code: alarmId,
            title: 'Un’operazione non si è fermata in tempo (timeout)',
            whatHappened: `La gestione allarmi ha segnalato "${alarmMsg}".`,
            steps: [`Risolvi l’allarme principale collegato e ripeti il reset.`],
            shortLabel: `Timeout: ${alarmMsg}`
          };
        }

        const component = alarmSrc.split('.')[0] || alarmId.split('.')[0];
        const explained = explainAlarmDetail(component, alarmId, alarmMsg);
        return {
          signature: canonicalAlarmSignature(alarmId, alarmMsg),
          severity: 'critical',
          tier: 'main',
          category: /^Robot/i.test(component) ? 'Robot' : 'Macchina',
          role: 'root',
          component,
          code: alarmId,
          title: explained.title,
          whatHappened: explained.whatHappened,
          steps: explained.steps,
          shortLabel: `${component}: ${alarmMsg}`,
          extraDetail: /Robot\.Tasks\./i.test(alarmId) ? alarmMsg : ''
        };
      }
    }

    // 2. Task Aborted Due to Alarm (INFO level)
    let m = firstLine.match(/^Task of type ([^\s]+) and code ([^\s]+) Aborted\.\s*Due to alarm:\s*([^:]+):\s*(.+)$/i);
    if (m) {
      const alarmCode = m[3].trim();
      const alarmDesc = m[4].trim();
      if (/stopped\+by\+software|stopped by software/i.test(alarmCode + ' ' + alarmDesc)) {
        return {
          signature: 'STATION_STOP_BY_SOFTWARE',
          severity: 'warning',
          tier: 'minor',
          category: 'Arresto Stazioni',
          role: 'consequence',
          component: 'Stazioni',
          code: 'StationStopAlarm',
          title: 'Stazioni fermate automaticamente per sicurezza',
          whatHappened: `Le stazioni sono state fermate dal software in seguito a un allarme.`,
          steps: [`Risolvi prima l’allarme principale.`],
          shortLabel: 'Stazioni fermate da software',
          extraDetail: alarmCode.split('.')[0]
        };
      }
      const component = alarmCode.split('.')[0] || m[2];
      const explained = explainAlarmDetail(component, alarmCode, alarmDesc);
      return {
        signature: canonicalAlarmSignature(alarmCode, alarmDesc),
        severity: 'critical',
        tier: 'main',
        category: /^Robot/i.test(component) ? 'Robot' : 'Macchina',
        role: 'root',
        component,
        code: alarmCode,
        title: explained.title,
        whatHappened: explained.whatHappened,
        steps: explained.steps,
        shortLabel: `${component}: ${alarmDesc}`,
        extraDetail: /Robot\.Tasks\./i.test(alarmCode) ? alarmDesc : ''
      };
    }

    // 3. Hardware resource Modbus failure (group ModbusShaker1 + ModbusShaker2 cleanly!)
    m = firstLine.match(/^Hardware resource ([^\s]+) has changed its status in Failure\.\s*Last failure code:\s*(\d+)\.\s*Last failure message:\s*'([^']*)'/i);
    if (m) {
      const resName = m[1];
      const failMsg = m[3];
      const isShakerBus = /^ModbusShaker\d*$/i.test(resName);
      return {
        signature: isShakerBus ? 'HW_RESOURCE_MODBUS_SHAKERS' : `HW_RESOURCE_FAILURE|${resName}`,
        severity: 'critical',
        tier: 'main',
        category: 'Comunicazione Hardware',
        role: 'root',
        component: isShakerBus ? 'Shaker' : resName,
        code: isShakerBus ? 'ModbusShaker' : resName,
        title: isShakerBus
          ? 'Comunicazione persa con gli agitatori (Modbus Shaker)'
          : `Comunicazione persa con ${resName}`,
        whatHappened: isShakerBus
          ? `Il PC ha perso il collegamento Modbus con gli agitatori ("${failMsg}"). Se succede esattamente quando spegni il programma è normale; altrimenti indica un cavo o alimentazione staccata.`
          : `Il software ha perso la comunicazione con ${resName} ("${failMsg}").`,
        steps: [
          `Controlla se l’orario coincide con la chiusura/riavvio di APOTECAbag (in quel caso ignorabile).`,
          `Se succede durante il lavoro, controlla il cavo seriale/Modbus, il convertitore e l’alimentazione 24V nel quadro.`
        ],
        shortLabel: `${resName}: ${failMsg}`,
        extraDetail: resName
      };
    }

    // 4. Shaker Driver Fault — group Shaker1 & Shaker2 into ONE clean card when both fail!
    m = firstLine.match(/^(Shaker\s*\d+|.+?)\s+driver\s+fault$/i);
    if (m) {
      const unit = m[1].trim();
      const isShaker = /^shaker/i.test(unit);
      return {
        signature: isShaker ? 'DRIVER_FAULT_SHAKERS' : `DRIVER_FAULT|${unit.toLowerCase()}`,
        severity: 'critical',
        tier: 'main',
        category: 'Hardware / Driver',
        role: 'root',
        component: isShaker ? 'Shaker' : unit,
        code: isShaker ? 'Shaker driver fault' : `${src}::${mth}`,
        title: isShaker ? 'Agitatori (Shaker) in blocco: driver in fault' : `Driver in errore su ${unit}`,
        whatHappened: isShaker
          ? `Il driver elettronico degli agitatori segnala uno stato di FAULT e non può funzionare.`
          : `Il driver del motore/dispositivo ${unit} segnala uno stato di errore (FAULT).`,
        steps: isShaker
          ? [
              `Se sono bloccati sia Shaker 1 che Shaker 2 insieme, controlla subito la linea di alimentazione comune, i fusibili e le sicurezze della Safety Area Shaker.`,
              `Apri il quadro elettrico e guarda il LED di errore sui driver degli agitatori.`,
              `Controlla che non siano bloccati meccanicamente e prova a togliere e ridare alimentazione (reset driver).`
            ]
          : [
              `Controlla il LED di errore sul driver di ${unit} nel quadro elettrico, verifica alimentazione/fusibili e fai un reset.`
            ],
        shortLabel: `${unit} driver fault`,
        extraDetail: unit
      };
    }

    // 5. Previous instance already running (MINOR software note!)
    if (
      /A previous instance of this application is running/i.test(msg) ||
      (src === 'Catalog' && mth === 'TryBuild' && /StartUpCatalog/.test(firstLine))
    ) {
      return {
        signature: 'BOOTSTRAP_PREVIOUS_INSTANCE',
        severity: 'warning',
        tier: 'minor',
        category: 'Software / Avvio',
        role: src === 'Catalog' && /Error building plug-in/i.test(firstLine) ? 'consequence' : 'root',
        component: 'APOTECAbag',
        code: 'PreviousInstance',
        title: 'Programma cliccato due volte (era già aperto)',
        whatHappened: `Qualcuno ha provato ad aprire APOTECAbag mentre era già aperto o si stava ancora chiudendo.`,
        steps: [`Aspetta 10-15 secondi dopo la chiusura prima di riaprirlo, oppure chiudi il processo rimasto appeso in Task Manager.`],
        shortLabel: 'Doppio avvio applicazione'
      };
    }

    // 6. Global Mutex Access Denied
    if (/UnauthorizedAccessException:.*Global\\.*ApotecaBag/i.test(msg) || /TypeInitializationException.*PreviousInstance/i.test(msg)) {
      return {
        signature: 'BOOTSTRAP_MUTEX_ACCESS_DENIED',
        severity: 'critical',
        tier: 'main',
        category: 'Windows / Permessi',
        role: 'root',
        component: 'Windows',
        code: 'UnauthorizedAccessException',
        title: 'Avvio bloccato da Windows (conflitto utente)',
        whatHappened: `APOTECAbag è stato lanciato con un utente Windows diverso (es. Administrator invece di farmacista) mentre era già aperto sull’altro utente.`,
        steps: [
          `Chiudi l’istanza aperta nell’altro utente Windows (o riavvia il PC).`,
          `Usa sempre lo stesso utente Windows per aprire il programma.`
        ],
        shortLabel: 'Accesso negato all’avvio (utente Windows diverso)'
      };
    }

    // 7. UI Unhandled Exception
    if (src === 'UIFactory' && mth === 'ShowMessageBox') {
      const excM = msg.match(/Exception\s+([A-Za-z0-9_.]+Exception):\s*([^\n]+)/);
      return {
        signature: 'UI_UNHANDLED_EXCEPTION',
        severity: 'critical',
        tier: 'main',
        category: 'Software / Schermata',
        role: 'root',
        component: 'Interfaccia',
        code: excM ? excM[1].split('.').pop() : 'UI Error',
        title: 'Errore improvviso sulla schermata operatore (popup di crash)',
        whatHappened: `Il programma ha avuto un bug interno sull’interfaccia (${excM ? excM[1].split('.').pop() : 'errore non gestito'}) e ha mostrato un avviso di errore a schermo.`,
        steps: [
          `Se la schermata si blocca, chiudi e riapri APOTECAbag a macchina ferma.`,
          `Se ricapita sempre sullo stesso pulsante, segnala il log all’assistenza software Loccioni.`
        ],
        shortLabel: 'Crash interfaccia operatore'
      };
    }

    // 8. CooperativeTask internal exception
    m = firstLine.match(/^Task ([^\s]+) aborting by internal exception\.\s*(.+)$/i);
    if (m) {
      const taskName = m[1];
      const exc = m[2].trim();
      return {
        signature: `TASK_INTERNAL_EXC|${taskName}|${normalizeMessageSignature(exc)}`,
        severity: 'critical',
        tier: 'main',
        category: 'Software / Ciclo',
        role: 'root',
        component: taskName,
        code: exc.split(':')[0].split('.').pop() || taskName,
        title: `Errore software durante la procedura ${taskName.split('.').pop()}`,
        whatHappened: `La procedura ${taskName.split('.').pop()} si è bloccata per un bug interno (${exc.split(':')[0].split('.').pop()}).`,
        steps: [
          `Fai il reset macchina e riprova la procedura.`,
          `Se si blocca sempre nello stesso punto, manda questo report all’assistenza Loccioni.`
        ],
        shortLabel: `Crash procedura ${taskName.split('.').pop()}`
      };
    }

    m = firstLine.match(/^Task ([^\s]+) is stopped without termination/i);
    if (m) {
      return {
        signature: `TASK_FORCED_STOP|${m[1]}`,
        severity: 'warning',
        tier: 'minor',
        category: 'Effetto secondario',
        role: 'consequence',
        component: m[1],
        code: m[1],
        title: `Procedura ${m[1].split('.').pop()} fermata forzatamente`,
        whatHappened: `La procedura è stata interrotta di colpo in seguito all’errore precedente.`,
        steps: [`Fai il reset macchina.`],
        shortLabel: `${m[1]} fermato`
      };
    }

    // 9. Login failed (MINOR)
    if (
      (src === 'LoginPopup' && mth === 'SubmitLogin' && /(WrongPassword|UserUnkown|UserUnknown)/i.test(msg)) ||
      (mth === 'UseAulosExceptionHandler' && /(WrongPassword|UserUnkown|UserUnknown)/i.test(firstLine))
    ) {
      const isWrongPwd = /WrongPassword/i.test(msg);
      return {
        signature: isWrongPwd ? 'AUTH_WRONG_PASSWORD' : 'AUTH_UNKNOWN_USER',
        severity: 'warning',
        tier: 'minor',
        category: 'Accesso Operatore',
        role: mth === 'UseAulosExceptionHandler' ? 'consequence' : 'root',
        component: 'Login',
        code: isWrongPwd ? 'WrongPassword' : 'UserUnknown',
        title: isWrongPwd ? 'Login fallito: password sbagliata' : 'Login fallito: utente inesistente',
        whatHappened: isWrongPwd
          ? `È stata digitata una password errata nella schermata di accesso.`
          : `È stato inserito un nome utente non riconosciuto.`,
        steps: [`Controlla Maiuscole/Caps Lock e credenziali operatore.`],
        shortLabel: isWrongPwd ? 'Password errata' : 'Utente sconosciuto'
      };
    }

    // 10. WebSocket close 1006 (MINOR shutdown noise)
    if (src === 'WebSocketClient' && mth === 'Ws_OnClose') {
      return {
        signature: 'WS_INTERNAL_CLOSE_1006',
        severity: 'warning',
        tier: 'minor',
        category: 'Software / Chiusura',
        role: 'root',
        component: 'WebSocket',
        code: 'WS 1006',
        title: 'Connessione interna chiusa (succede al riavvio del programma)',
        whatHappened: `Si è chiusa la connessione interna del programma sulla porta 9000. Di solito succede semplicemente quando chiudi o riavvii APOTECAbag.`,
        steps: [`Ignorabile se coincide con un riavvio; se ti disconnette mentre lavori, riavvia il programma.`],
        shortLabel: 'Disconnessione WebSocket interno'
      };
    }

    // 11. ContentTape UI warnings (MINOR)
    if (src === 'ContentTape' && mth === 'Configure' && /More than one message for containerId:/i.test(firstLine)) {
      return {
        signature: 'UI_CONTENTTAPE_DUPLICATE_CONTAINER',
        severity: 'warning',
        tier: 'minor',
        category: 'Software / UI',
        role: 'root',
        component: 'Interfaccia',
        code: 'ContentTape',
        title: 'Avviso grafico minore sui messaggi a schermo',
        whatHappened: `Il software ha segnalato due messaggi nello stesso riquadro grafico. Non ferma la macchina.`,
        steps: [`Nessuna azione necessaria.`],
        shortLabel: 'Avviso UI ContentTape'
      };
    }

    if (src === 'ContentTape' && /Operator message doesn't exist/i.test(msg)) {
      return {
        signature: 'UI_OPERATOR_MESSAGE_MISSING',
        severity: 'warning',
        tier: 'minor',
        category: 'Software / UI',
        role: 'root',
        component: 'Interfaccia',
        code: 'OperatorMessage',
        title: 'Messaggio operatore già chiuso sullo schermo',
        whatHappened: `Un popup sullo schermo era già stato chiuso prima dell’aggiornamento grafico. Non ferma la macchina.`,
        steps: [`Nessuna azione necessaria.`],
        shortLabel: 'Avviso UI messaggio già chiuso'
      };
    }

    // 12. ServiceBroker::RemoveAll (MINOR)
    if (src === 'ServiceBroker' && mth === 'RemoveAll' && /User with this username/i.test(msg)) {
      const um = msg.match(/username\s+'([^']+)'/i);
      return {
        signature: 'SERVICEBROKER_USER_NOT_FOUND',
        severity: 'warning',
        tier: 'minor',
        category: 'Software / Chiusura',
        role: 'root',
        component: 'Utenti',
        code: 'ServiceBroker',
        title: 'Avviso in chiusura sessione utente',
        whatHappened: `Alla chiusura del programma non è stato trovato l’utente di servizio nel database locale. Non blocca la macchina.`,
        steps: [`Nessun intervento tecnico richiesto.`],
        shortLabel: 'Avviso chiusura utente',
        extraDetail: um ? um[1] : ''
      };
    }

    // 13. Task Stop Timeout (Final::StopTasks)
    m = firstLine.match(/^Task '([^']+)' of type ([^\s]+) doesn't stop in time\.(?:\s*It reports that its wait state is '([^']+)')?/i);
    if (m) {
      const shortType = m[2].split('.').pop();
      const waitState = m[3] || '';
      const isUv = /uv lamp button/i.test(waitState);
      return {
        signature: `STOP_TIMEOUT|${m[1]}|${waitState}`,
        severity: 'warning',
        tier: 'minor',
        category: 'Timeout',
        role: 'consequence',
        component: shortType,
        code: m[1],
        title: isUv ? 'Pulizia UV ferma in attesa del pulsante lampada UV' : `Procedura ${shortType} non si ferma in tempo`,
        whatHappened: isUv
          ? `La pulizia UV è rimasta bloccata in attesa della pressione del pulsante UV ("${waitState}").`
          : `La procedura ${shortType} non ha risposto al comando di arresto entro il tempo limite.`,
        steps: isUv
          ? [`Risolvi prima l’eventuale errore lampada UV (21TA11) oppure verifica il pulsante fisico UV.`]
          : [`Verifica cosa sta tenendo ferma la procedura e fai reset.`],
        shortLabel: `${shortType} fermo in attesa`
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
          tier: 'minor',
          category: 'Arresto Stazioni',
          role: 'consequence',
          component: 'Stazioni',
          code: 'StationStopAlarm',
          title: 'Stazioni fermate automaticamente per sicurezza',
          whatHappened: `Le stazioni sono state fermate dal software in seguito a un allarme.`,
          steps: [`Risolvi l’allarme principale.`],
          shortLabel: 'Stazioni fermate da software',
          extraDetail: taskCode.split('.')[0]
        };
      }
      if (/^Motor Error$/i.test(reason)) {
        const exp = explainAlarmDetail('PrinterRotationDrive', 'PrinterRotationDrive.Motor+Error', 'Motor Error');
        return {
          signature: canonicalAlarmSignature('PrinterRotationDrive.Motor+Error', 'Motor Error'),
          severity: 'critical',
          tier: 'main',
          category: 'Macchina',
          role: 'root',
          component: 'PrinterRotationDrive',
          code: 'PrinterRotationDrive.Motor+Error',
          title: exp.title,
          whatHappened: exp.whatHappened,
          steps: exp.steps,
          shortLabel: 'Stampante: Motor Error'
        };
      }
      if (/^STOP BUTTON PRESSED$/i.test(reason)) {
        const exp = explainAlarmDetail('Bench', 'Bench.STOP+BUTTON+PRESSED', 'STOP BUTTON PRESSED');
        return {
          signature: canonicalAlarmSignature('Bench.STOP+BUTTON+PRESSED', 'STOP BUTTON PRESSED'),
          severity: 'critical',
          tier: 'main',
          category: 'Macchina',
          role: 'root',
          component: 'Bench',
          code: 'Bench.STOP+BUTTON+PRESSED',
          title: exp.title,
          whatHappened: exp.whatHappened,
          steps: exp.steps,
          shortLabel: 'STOP BUTTON PRESSED'
        };
      }
      if (/^Stop$/i.test(reason) && /Clean/i.test(taskType + taskCode)) {
        return {
          signature: 'CLEAN_STEPS_STOPPED_BY_OPERATOR',
          severity: 'warning',
          tier: 'minor',
          category: 'Pulizia',
          role: 'root',
          component: 'Pulizia',
          code: 'Clean Stop',
          title: 'Fasi di pulizia saltate o fermate manualmente',
          whatHappened: `Alcune fasi della pulizia guidata sono state interrotte/saltate (non è un guasto se voluto dall’operatore).`,
          steps: [`Verifica solo se lo skip era intenzionale.`],
          shortLabel: 'Fasi pulizia saltate',
          extraDetail: taskType
        };
      }
      return {
        signature: `TASK_ABORT|${taskCode}|${reason.toLowerCase()}`,
        severity: taskType.toLowerCase() === 'alarm' ? 'warning' : 'critical',
        tier: taskType.toLowerCase() === 'alarm' || /time\s*out/i.test(reason) ? 'minor' : 'main',
        category: 'Ciclo',
        role: taskType.toLowerCase() === 'alarm' || /time\s*out/i.test(reason) ? 'consequence' : 'root',
        component: taskCode,
        code: taskCode,
        title: `Procedura ${taskType} interrotta`,
        whatHappened: `La procedura ${taskCode} si è fermata (${reason || 'timeout'}).`,
        steps: [`Controlla l’errore immediatamente precedente e fai un reset ciclo.`],
        shortLabel: `${taskCode} interrotto`
      };
    }

    // 15. Standalone Time out elapsed
    if (/^time\s*out\s+elapsed$/i.test(firstLine)) {
      return {
        signature: `TIMEOUT_ELAPSED|${src}|${mth}`,
        severity: 'warning',
        tier: 'minor',
        category: 'Timeout',
        role: 'consequence',
        component: src || 'Sistema',
        code: `${src}::${mth}`,
        title: 'Tempo massimo scaduto (timeout)',
        whatHappened: `La macchina ha aspettato troppo a lungo una risposta senza riceverla.`,
        steps: [`Guarda l’allarme principale collegato qui sopra.`],
        shortLabel: 'Timeout operativo'
      };
    }

    // 16. Explicit FATAL or ERROR
    if (level === 'FATAL' || level === 'ERROR') {
      return classifyErrorOrException(entry, firstLine, msg, false);
    }

    // 17. Explicit WARN catch-all
    if (level === 'WARN') {
      return {
        signature: `WARN|${src}|${mth}|${normalizeMessageSignature(firstLine)}`,
        severity: 'warning',
        tier: 'minor',
        category: 'Avviso',
        role: 'root',
        component: src || 'Sistema',
        code: mth && mth !== '-' ? `${src}::${mth}` : src,
        title: `Avviso in ${src || 'sistema'}`,
        whatHappened: truncate(firstLine, 200),
        steps: [`Controlla le righe del log intorno a questo avviso solo se hai notato blocchi.`],
        shortLabel: truncate(firstLine, 85)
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

    let category = isFatal ? 'Errore Fatale' : 'Errore Software';
    let title = `Errore in ${src}`;
    let whatHappened = `Il modulo ${src} ha registrato un errore: "${truncate(excDetail, 180)}".`;
    let steps = [
      `Apri i dettagli del log qui sotto per vedere cosa stava facendo la macchina in quel momento.`,
      `Fai un reset ciclo; se ricapita spesso, invia il report all’assistenza.`
    ];

    if (/SqlException|SQLite|PostgreSQL|MySql|database|deadlock/i.test(combined)) {
      category = 'Database';
      title = `Errore database (${src})`;
      whatHappened = `Il programma non è riuscito a salvare o leggere dati dal database.`;
      steps = [`Verifica che il server database sia acceso e raggiungibile in rete.`, `Controlla lo spazio su disco.`];
    } else if (/OutOfMemory/i.test(combined)) {
      category = 'Memoria PC';
      title = `Memoria RAM del PC esaurita`;
      whatHappened = `APOTECAbag ha finito la memoria disponibile.`;
      steps = [`Concludi il lotto, chiudi APOTECAbag e riavvia il programma (o il PC).`];
    } else if (/SocketException|HttpRequestException|SerialPort|Modbus|OPC|PLC|COM\d+|timeout|unreachable|disconnected/i.test(combined)) {
      category = 'Comunicazione';
      title = `Comunicazione persa con un dispositivo (${src})`;
      whatHappened = `Un dispositivo o il PLC non ha risposto nei tempi previsti ("${truncate(excDetail, 160)}").`;
      steps = [`Controlla cavo di rete/seriale e alimentazione del dispositivo collegato.`, `Verifica la porta COM o l’IP configurato.`];
    }

    const sigBase = excName ? `${excName}|${normalizeMessageSignature(excDetail)}` : normalizeMessageSignature(firstLine);
    return {
      signature: `ERR|${entry.level}|${src}|${mth}|${sigBase}`,
      severity: isFatal ? 'fatal' : 'critical',
      tier: fromInfo && src === 'WaitForCooperativeTasks' ? 'minor' : 'main',
      category,
      role: 'root',
      component: src,
      code: excName || src,
      title,
      whatHappened,
      steps,
      shortLabel: truncate(firstLine, 85)
    };
  }

  // ===========================================================================
  // 3. MAIN ORCHESTRATOR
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
    for (let i = 0; i < allEntries.length; i++) allEntries[i].globalIndex = i;

    const dosingReport = extractDosingReport(allEntries);

    const incidentMap = new Map();
    const anomalyOccurrences = [];
    const routineCounts = new Map();
    let appStartupsCount = 0;

    for (let i = 0; i < allEntries.length; i++) {
      const entry = allEntries[i];
      if (entry.source === 'Logger' && entry.method === 'LogFolder') appStartupsCount++;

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
          tier: info.tier || 'main',
          category: info.category,
          role: info.role,
          component: info.component,
          code: info.code,
          title: info.title,
          whatHappened: info.whatHappened,
          steps: info.steps || [],
          solution: (info.steps || []).join(' '),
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
        if (info.role === 'root' && inc.role === 'consequence') inc.role = 'root';
        if (info.signature === 'UI_UNHANDLED_EXCEPTION' && entry.message.includes('Exception ')) {
          inc.whatHappened = info.whatHappened;
          inc.code = info.code;
        }
      }

      // Deduplicate same-moment echoes (including paired Shaker1+Shaker2 within 2.5s!)
      const burstWindow =
        info.signature === 'DRIVER_FAULT_SHAKERS' || info.signature === 'HW_RESOURCE_MODBUS_SHAKERS'
          ? 2500
          : 500;
      const isDuplicateBurst =
        (info.signature.startsWith('ALARM_CANON|') ||
          info.signature === 'DRIVER_FAULT_SHAKERS' ||
          info.signature === 'HW_RESOURCE_MODBUS_SHAKERS' ||
          info.signature === 'BOOTSTRAP_PREVIOUS_INSTANCE' ||
          info.signature === 'BOOTSTRAP_MUTEX_ACCESS_DENIED' ||
          info.signature === 'UI_UNHANDLED_EXCEPTION' ||
          info.signature === 'AUTH_WRONG_PASSWORD' ||
          info.signature === 'AUTH_UNKNOWN_USER' ||
          info.signature === 'STATION_STOP_BY_SOFTWARE') &&
        inc.count > 0 &&
        entry.utcMs !== null &&
        inc.lastEntry.utcMs !== null &&
        Math.abs(entry.utcMs - inc.lastEntry.utcMs) <= burstWindow;

      if (info.extraDetail) inc.extraDetails.add(info.extraDetail);
      inc.files.add(entry.fileName);
      if (entry.thread && entry.thread !== '-') inc.threads.add(entry.thread);
      if (entry.source) inc.sources.add(entry.source);
      inc.lastEntry = entry;

      if (!isDuplicateBurst) {
        inc.count++;
        if (inc.sampleEntries.length < 4) inc.sampleEntries.push(entry);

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
      const extras = Array.from(inc.extraDetails);
      if (inc.signature === 'DRIVER_FAULT_SHAKERS' && extras.length > 0) {
        if (extras.length > 1) {
          inc.title = `Entrambi gli agitatori (${extras.join(' e ')}) in blocco`;
          inc.whatHappened = `I driver di ${extras.join(' e ')} sono entrambi in stato di FAULT. Quando si bloccano tutti e due insieme, di solito manca l’alimentazione comune o è intervenuta la sicurezza della zona Shaker.`;
        } else {
          inc.title = `Agitatore ${extras[0]} in blocco (driver in fault)`;
          inc.whatHappened = `Il driver dell’agitatore ${extras[0]} è in stato di FAULT e non riesce ad avviarsi.`;
        }
      } else if (inc.signature === 'HW_RESOURCE_MODBUS_SHAKERS' && extras.length > 0) {
        inc.title = `Comunicazione Modbus persa con ${extras.join(' e ')}`;
      } else if (inc.signature === 'ALARM_CANON|ROBOT_NOT_READY_GROUP' && extras.length > 0) {
        inc.whatHappened = `Il robot si è bloccato più volte segnalando: ${extras.join(' / ')}. Capita quando il controller robot non riesce a completare o far ripartire una missione dopo un errore o uno STOP.`;
      } else if (inc.signature === 'CLEAN_STEPS_STOPPED_BY_OPERATOR' && extras.length > 0) {
        inc.whatHappened = `Saltate o fermate ${extras.length} fasi della pulizia guidata (${extras.slice(0, 4).join(', ')}${extras.length > 4 ? '…' : ''}).`;
      } else if (inc.signature === 'STATION_STOP_BY_SOFTWARE' && extras.length > 0) {
        inc.whatHappened = `Fermate automaticamente ${extras.length} stazioni (${extras.slice(0, 4).join(', ')}${extras.length > 4 ? '…' : ''}) per sicurezza.`;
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

      if (inc.isLoop) {
        inc.loopNote = `Si è ripetuto in loop ${inc.count.toLocaleString('it-IT')} volte (${inc.cadenceLabel}) per ${inc.durationLabel}.`;
      } else if (inc.count > 1) {
        inc.loopNote = `Successo ${inc.count.toLocaleString('it-IT')} volte.`;
      } else {
        inc.loopNote = '';
      }
    }

    // Correlate cascading consequences to root technical incidents
    const rootIncidents = allIncidents.filter((i) => i.role === 'root');
    const consequenceIncidents = allIncidents.filter((i) => i.role === 'consequence');

    for (const cons of consequenceIncidents) {
      let bestParent = null;
      let bestScore = 0;

      for (const root of rootIncidents) {
        if (root.id === cons.id) continue;

        if (
          cons.signature.startsWith('CASCADE_BENCH_ALARM|') &&
          ((root.code && cons.firstEntry.message.includes(root.code)) ||
            (root.signature === 'ALARM_CANON|ROBOT_NOT_READY_GROUP' &&
              /Robot\.Tasks\.(RobotExecuteMission|RobotResetError)/i.test(cons.firstEntry.message)))
        ) {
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
    // Split into Main Hardware/Machine Fails vs Minor Software Notes!
    const mainTechnicalIncidents = primaryIncidents.filter((i) => i.tier === 'main');
    const minorTechnicalIncidents = primaryIncidents.filter((i) => i.tier !== 'main');

    for (const p of primaryIncidents) {
      p.correlatedChildren.sort((a, b) => (a.firstEntry.lineNo || 0) - (b.firstEntry.lineNo || 0));
    }

    // Hourly histogram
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

    // Timeline: only Dosing Fails + Main Technical Incidents (no noise!)
    const timelineEpisodes = [];
    for (const inc of mainTechnicalIncidents) {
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

    const executiveSummary = buildPlainSummary(
      parsedFiles,
      mainTechnicalIncidents,
      minorTechnicalIncidents,
      dosingReport,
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
      mainTechnicalIncidents,
      minorTechnicalIncidents,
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
        mainTechnicalCount: mainTechnicalIncidents.length,
        minorTechnicalCount: minorTechnicalIncidents.length,
        primaryIncidentCount: mainTechnicalIncidents.length,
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

  function buildPlainSummary(
    parsedFiles,
    mainTech,
    minorTech,
    dosingReport,
    firstDated,
    lastDated,
    appStartupsCount
  ) {
    let whenLine = '';
    if (firstDated && lastDated) {
      const f = global.ApotecaParser.formatClockFromMs(firstDated.localMs);
      const l = global.ApotecaParser.formatClockFromMs(lastDated.localMs);
      whenLine =
        f.date === l.date
          ? `Giorno ${f.dateIT}, dalle ${f.timeShort} alle ${l.timeShort}`
          : `Dal ${f.dateIT} (${f.timeShort}) al ${l.dateIT} (${l.timeShort})`;
    }

    if (mainTech.length === 0 && dosingReport.failCount === 0) {
      return {
        status: 'healthy',
        headline: 'Tutto regolare: nessun guasto macchina o errore di dosaggio.',
        whenLine,
        bullets: [
          dosingReport.completedCount > 0
            ? `Dosaggi: ${dosingReport.completedCount} sacche completate correttamente, 0 scarti.`
            : 'Nessun allarme macchina, nessun blocco robot e nessuno scarto trovato nei log.'
        ],
        body: 'Nessun problema rilevato.'
      };
    }

    const bullets = [];

    // 1. Dosing bullet first!
    if (dosingReport.failCount > 0) {
      const drugs = Array.from(
        new Set(dosingReport.fails.map((f) => f.lot?.drugName).filter(Boolean))
      );
      bullets.push(
        `Dosaggio: ${dosingReport.failCount} ${dosingReport.failCount === 1 ? 'preparazione scartata' : 'preparazioni scartate'}` +
          (dosingReport.completedCount > 0 ? ` (su ${dosingReport.totalAttempts} totali)` : '') +
          (drugs.length > 0 ? ` — ${drugs.slice(0, 2).join(', ')}.` : '.')
      );
    } else if (dosingReport.completedCount > 0) {
      bullets.push(`Dosaggio: ${dosingReport.completedCount} sacche completate OK, nessuno scarto.`);
    }

    // 2. Top main technical problems (max 4 super-clear bullets)
    mainTech.slice(0, 4).forEach((inc) => {
      const f = global.ApotecaParser.formatClockFromMs(inc.firstEntry.localMs);
      const l = global.ApotecaParser.formatClockFromMs(inc.lastEntry.localMs);
      const timeTxt = inc.count > 1 ? `dalle ${f.timeShort} alle ${l.timeShort} (${inc.count.toLocaleString('it-IT')} volte)` : `alle ${f.timeShort}`;
      bullets.push(`${inc.title} — ${timeTxt}.`);
    });

    if (mainTech.length > 4) {
      const rem = mainTech.length - 4;
      bullets.push(
        rem === 1
          ? `Più 1 altro problema tecnico elencato qui sotto.`
          : `Più altri ${rem} problemi tecnici elencati qui sotto.`
      );
    }

    if (appStartupsCount > 2) {
      bullets.push(`Nota: il programma è stato chiuso/riavviato ${appStartupsCount} volte in questo periodo.`);
    }

    const headlineParts = [];
    if (dosingReport.failCount > 0) {
      headlineParts.push(`${dosingReport.failCount} fail di dosaggio`);
    }
    if (mainTech.length > 0) {
      headlineParts.push(`${mainTech.length} ${mainTech.length === 1 ? 'problema tecnico' : 'problemi tecnici'}`);
    }

    return {
      status: 'critical',
      headline: `In breve: trovati ${headlineParts.join(' e ')}.`,
      whenLine,
      bullets,
      body: bullets.join(' ')
    };
  }

  global.ApotecaDiagnostics = {
    analyzeLogs,
    formatDurationIT,
    formatCadenceIT
  };
})(window);
