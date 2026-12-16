/**
 * Export & Optional AI Prompt/Analysis Helpers
 * Covers both Dosing Fails and Technical Fails (with Italian proposed solutions).
 */
(function (global) {
  'use strict';

  function formatTs(entry, tzMode) {
    if (!entry) return 'N/D';
    const ms = tzMode === 'utc' ? entry.utcMs : entry.localMs;
    const c = global.ApotecaParser.formatClockFromMs(ms);
    return `${c.dateIT} ${c.timeSec}`;
  }

  function buildMarkdownReport(report, tzMode) {
    const tzLabel = tzMode === 'utc' ? 'UTC' : 'Ora Locale';
    const dr = report.dosingReport;
    const lines = [];
    lines.push('# Report Analisi Log APOTECAbag');
    lines.push('');
    lines.push(`- **File analizzati**: ${report.files.map((f) => f.fileName).join(', ')}`);
    lines.push(`- **Righe analizzate**: ${report.stats.totalLines.toLocaleString('it-IT')} (${report.stats.totalEntries.toLocaleString('it-IT')} voci)`);
    lines.push(`- **Fuso orario report**: ${tzLabel}`);
    lines.push(`- **Fail di Dosaggio**: ${dr.failCount} (Dosaggi OK: ${dr.completedCount})`);
    lines.push(`- **Fail Tecnici principali**: ${report.stats.primaryIncidentCount}`);
    lines.push('');
    lines.push('## Riepilogo');
    lines.push(`**${report.executiveSummary.headline}**`);
    lines.push('');
    lines.push(report.executiveSummary.body);
    lines.push('');

    if (dr.fails.length > 0) {
      lines.push('## 1. Fail di Dosaggio');
      lines.push('');
      dr.fails.forEach((df, idx) => {
        lines.push(`### ${idx + 1}. ${df.errorType}`);
        lines.push(`- **Data e ora (${tzLabel})**: ${formatTs(df.entry, tzMode)} (file \`${df.entry.fileName}\`, riga L${df.entry.lineNo})`);
        if (df.prepId) lines.push(`- **Preparation ID**: ${df.prepId}`);
        if (df.lot) {
          lines.push(`- **Lotto / Farmaco**: Lotto ${df.lot.lotId} — ${df.lot.drugName}`);
          if (df.lot.sourceName) lines.push(`- **Sorgente / Sacca finale**: ${df.lot.sourceName}${df.lot.doseVolume ? ` (${df.lot.doseVolume})` : ''} → ${df.lot.finalBagName || ''}`);
        }
        if (df.outcomeCode !== null) lines.push(`- **OutcomeCode / Istruzione**: \`${df.outcomeCode}\` — \`${df.instructionCode}\``);
        if (df.measuredWeightMg !== null) {
          lines.push(`- **Peso misurato vs Tolleranza**: ${df.measuredWeightMg} mg (fascia ${df.toleranceLowerMg ?? '?'}–${df.toleranceUpperMg ?? '?'} mg)`);
        }
        lines.push('');
        lines.push(`**Spiegazione:** ${df.explanation}`);
        lines.push('');
        lines.push(`**Azione consigliata:** ${df.action}`);
        lines.push('');
      });
    }

    if (report.primaryIncidents.length > 0) {
      lines.push('## 2. Fail Tecnici e Soluzioni Proposte');
      lines.push('');
      report.primaryIncidents.forEach((inc, idx) => {
        lines.push(`### ${idx + 1}. [${inc.severity.toUpperCase()}] ${inc.title}`);
        lines.push(`- **Categoria**: ${inc.category} · **Codice**: \`${inc.code}\``);
        lines.push(`- **Prima occorrenza (${tzLabel})**: ${formatTs(inc.firstEntry, tzMode)} (L${inc.firstEntry.lineNo}, \`${inc.firstEntry.fileName}\`)`);
        lines.push(`- **Ultima occorrenza (${tzLabel})**: ${formatTs(inc.lastEntry, tzMode)} (L${inc.lastEntry.lineNo})`);
        lines.push(`- **Occorrenze / Durata**: ${inc.count.toLocaleString('it-IT')}× (${inc.cadenceLabel}) — ${inc.durationLabel}`);
        lines.push('');
        lines.push(`**Cos'è successo:** ${inc.whatHappened}`);
        if (inc.loopNote) lines.push(`> ${inc.loopNote}`);
        if (inc.solution) {
          lines.push('');
          lines.push(`**Soluzione proposta:** ${inc.solution}`);
        }
        if (inc.correlatedChildren.length > 0) {
          lines.push('');
          lines.push('**Effetti a cascata collegati:**');
          inc.correlatedChildren.forEach((ch) => {
            lines.push(`- **${ch.title}** (${ch.count.toLocaleString('it-IT')}×): ${ch.whatHappened}`);
          });
        }
        lines.push('');
      });
    }

    return lines.join('\n');
  }

  function csvCell(val) {
    const str = String(val ?? '');
    if (/[",\n\r;]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  function buildCsvReport(report, tzMode) {
    const header = [
      'Sezione',
      'Gravita',
      'Categoria',
      'Titolo',
      'Codice',
      'Prima_Data_Ora',
      'Ultima_Data_Ora',
      'Occorrenze',
      'Durata',
      'File',
      'Riga_Inizio',
      'Spiegazione',
      'Soluzione_o_Azione'
    ];
    const rows = [header.join(';')];

    report.dosingReport.fails.forEach((df) => {
      rows.push(
        [
          'FAIL_DOSAGGIO',
          'CRITICAL',
          df.station || 'Dosaggio',
          df.errorType,
          df.outcomeCode !== null ? String(df.outcomeCode) : df.instructionCode,
          formatTs(df.entry, tzMode),
          formatTs(df.entry, tzMode),
          1,
          'istantaneo',
          df.entry.fileName,
          df.entry.lineNo,
          df.explanation,
          df.action
        ]
          .map(csvCell)
          .join(';')
      );
    });

    report.allIncidents.forEach((inc) => {
      rows.push(
        [
          'FAIL_TECNICO',
          inc.severity.toUpperCase(),
          inc.category,
          inc.title,
          inc.code,
          formatTs(inc.firstEntry, tzMode),
          formatTs(inc.lastEntry, tzMode),
          inc.count,
          inc.durationLabel,
          inc.filesList.join(' | '),
          inc.firstEntry.lineNo,
          inc.whatHappened,
          inc.solution || ''
        ]
          .map(csvCell)
          .join(';')
      );
    });
    return '\uFEFF' + rows.join('\r\n');
  }

  function buildAiPrompt(report, tzMode) {
    const tzLabel = tzMode === 'utc' ? 'UTC' : 'Ora Locale';
    const dr = report.dosingReport;
    const blocks = [];
    blocks.push(
      'Sei un tecnico senior esperto di macchine di allestimento farmaceutico Loccioni APOTECAbag.'
    );
    blocks.push(
      'Analizza questo riepilogo deduplicato diviso tra Fail di Dosaggio e Fail Tecnici, spiegami in italiano chiaro cosa è successo e quali verifiche fare in ordine di priorità.'
    );
    blocks.push('');
    blocks.push(`File: ${report.files.map((f) => `${f.fileName} (${f.offsetLabel})`).join(', ')}`);
    blocks.push(`Dosaggi: ${dr.completedCount} OK, ${dr.failCount} fail/scarti`);

    if (dr.fails.length > 0) {
      blocks.push('');
      blocks.push('=== FAIL DI DOSAGGIO ===');
      dr.fails.forEach((df, i) => {
        blocks.push(
          `${i + 1}) ${formatTs(df.entry, tzMode)} (${tzLabel}) | ${df.errorType} | Prep=${df.prepId || 'N/D'} | Lotto=${df.lot ? df.lot.lotId + ' ' + df.lot.drugName : 'N/D'} | Raw: ${df.entry.message.replace(/\s+/g, ' ').slice(0, 260)}`
        );
      });
    }

    blocks.push('');
    blocks.push('=== FAIL TECNICI ===');
    report.primaryIncidents.forEach((inc, i) => {
      blocks.push(
        `${i + 1}) [${inc.severity.toUpperCase()}] ${inc.title} | ${inc.count}x (${inc.cadenceLabel}) | ${formatTs(inc.firstEntry, tzMode)} -> ${formatTs(inc.lastEntry, tzMode)} (${tzLabel})`
      );
      blocks.push(
        `   Raw: [${inc.firstEntry.level}] Thd=${inc.firstEntry.thread} ${inc.firstEntry.source}::${inc.firstEntry.method} -> ${inc.firstEntry.message.replace(/\s+/g, ' ').slice(0, 350)}`
      );
    });
    return blocks.join('\n');
  }

  function downloadFile(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function callOptionalAi(provider, apiKey, promptText) {
    if (provider === 'gemini') {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: promptText }] }]
        })
      });
      if (!res.ok) {
        const errTxt = await res.text();
        throw new Error(`Errore Gemini (${res.status}): ${errTxt.slice(0, 180)}`);
      }
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('\n');
      if (!text) throw new Error('Risposta vuota da Gemini.');
      return text;
    }

    if (provider === 'openai') {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: promptText }],
          temperature: 0.2
        })
      });
      if (!res.ok) {
        const errTxt = await res.text();
        throw new Error(`Errore OpenAI (${res.status}): ${errTxt.slice(0, 180)}`);
      }
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      if (!text) throw new Error('Risposta vuota da OpenAI.');
      return text;
    }

    throw new Error('Provider non supportato.');
  }

  global.ApotecaExporter = {
    buildMarkdownReport,
    buildCsvReport,
    buildAiPrompt,
    downloadFile,
    callOptionalAi
  };
})(window);
