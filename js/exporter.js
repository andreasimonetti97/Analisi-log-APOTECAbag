/**
 * Export & Optional AI Prompt/Analysis Helpers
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
    const lines = [];
    lines.push('# Report Analisi Log APOTECAbag');
    lines.push('');
    lines.push(`- **File analizzati**: ${report.files.map((f) => f.fileName).join(', ')}`);
    lines.push(`- **Righe analizzate**: ${report.stats.totalLines.toLocaleString('it-IT')} (${report.stats.totalEntries.toLocaleString('it-IT')} voci)`);
    lines.push(`- **Fuso orario report**: ${tzLabel}`);
    lines.push(`- **Cause principali rilevate**: ${report.stats.primaryIncidentCount}`);
    lines.push(`- **Eventi anomali totali**: ${report.stats.totalAnomalies.toLocaleString('it-IT')}`);
    lines.push('');
    lines.push('## Riepilogo');
    lines.push(`**${report.executiveSummary.headline}**`);
    lines.push('');
    lines.push(report.executiveSummary.body);
    lines.push('');

    if (report.primaryIncidents.length > 0) {
      lines.push('## Dettaglio Errori e Allarmi');
      lines.push('');
      report.primaryIncidents.forEach((inc, idx) => {
        lines.push(`### ${idx + 1}. [${inc.severity.toUpperCase()}] ${inc.title}`);
        lines.push(`- **Categoria**: ${inc.category}`);
        lines.push(`- **Codice / Sorgente**: \`${inc.code}\``);
        lines.push(`- **Prima occorrenza (${tzLabel})**: ${formatTs(inc.firstEntry, tzMode)} (riga ${inc.firstEntry.lineNo}, file \`${inc.firstEntry.fileName}\`)`);
        lines.push(`- **Ultima occorrenza (${tzLabel})**: ${formatTs(inc.lastEntry, tzMode)} (riga ${inc.lastEntry.lineNo})`);
        lines.push(`- **Occorrenze / Durata**: ${inc.count.toLocaleString('it-IT')}× (${inc.cadenceLabel}) — durata ${inc.durationLabel}`);
        lines.push('');
        lines.push(`**Cos'è successo:** ${inc.whatHappened}`);
        if (inc.loopNote) lines.push(`> ${inc.loopNote}`);
        if (inc.correlatedChildren.length > 0) {
          lines.push('');
          lines.push('**Effetti a cascata collegati:**');
          inc.correlatedChildren.forEach((ch) => {
            lines.push(`- **${ch.title}** (${ch.count.toLocaleString('it-IT')}×): ${ch.whatHappened}`);
          });
        }
        if (inc.checks && inc.checks.length > 0) {
          lines.push('');
          lines.push('**Cosa controllare:**');
          inc.checks.forEach((c) => lines.push(`- ${c}`));
        }
        lines.push('');
        lines.push('**Riga di esempio dal log:**');
        lines.push('```text');
        lines.push(`[L${inc.firstEntry.lineNo}] ${inc.firstEntry.rawTime} | ${inc.firstEntry.level} | Thd ${inc.firstEntry.thread} | ${inc.firstEntry.source}::${inc.firstEntry.method} | ${inc.firstEntry.message}`);
        lines.push('```');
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
      'Gravita',
      'Categoria',
      'Titolo',
      'Codice',
      'Prima_Data_Ora',
      'Ultima_Data_Ora',
      'Occorrenze',
      'Durata',
      'Cadenza',
      'File',
      'Riga_Inizio',
      'Spiegazione',
      'Esempio_Messaggio_Raw'
    ];
    const rows = [header.join(';')];
    report.allIncidents.forEach((inc) => {
      rows.push(
        [
          inc.severity.toUpperCase(),
          inc.category,
          inc.title,
          inc.code,
          formatTs(inc.firstEntry, tzMode),
          formatTs(inc.lastEntry, tzMode),
          inc.count,
          inc.durationLabel,
          inc.cadenceLabel,
          inc.filesList.join(' | '),
          inc.firstEntry.lineNo,
          inc.whatHappened,
          inc.firstEntry.message.replace(/\s+/g, ' ').slice(0, 300)
        ]
          .map(csvCell)
          .join(';')
      );
    });
    return '\uFEFF' + rows.join('\r\n');
  }

  function buildAiPrompt(report, tzMode) {
    const tzLabel = tzMode === 'utc' ? 'UTC' : 'Ora Locale';
    const blocks = [];
    blocks.push(
      'Sei un tecnico senior esperto di macchine di allestimento farmaceutico Loccioni APOTECAbag e automazione industriale.'
    );
    blocks.push(
      'Analizza questo estratto deduplicato di log, spiegami in italiano chiaro e diretto cosa è successo davvero, qual è la causa radice più probabile e quali verifiche pratiche fare in ordine di priorità.'
    );
    blocks.push('');
    blocks.push(`File: ${report.files.map((f) => `${f.fileName} (${f.offsetLabel})`).join(', ')}`);
    blocks.push(`Righe totali: ${report.stats.totalLines}, Voci: ${report.stats.totalEntries}`);
    blocks.push('');
    blocks.push('=== ANOMALIE RILEVATE ===');
    report.primaryIncidents.forEach((inc, i) => {
      blocks.push(
        `${i + 1}) [${inc.severity.toUpperCase()}] ${inc.title} | ${inc.count}x (${inc.cadenceLabel}) | ${formatTs(inc.firstEntry, tzMode)} -> ${formatTs(inc.lastEntry, tzMode)} (${tzLabel})`
      );
      blocks.push(
        `   Raw: [${inc.firstEntry.level}] Thd=${inc.firstEntry.thread} ${inc.firstEntry.source}::${inc.firstEntry.method} -> ${inc.firstEntry.message.replace(/\s+/g, ' ').slice(0, 400)}`
      );
      inc.correlatedChildren.forEach((ch) => {
        blocks.push(
          `   -> Cascata (${ch.count}x): [${ch.firstEntry.level}] ${ch.firstEntry.source}::${ch.firstEntry.method} -> ${ch.firstEntry.message.replace(/\s+/g, ' ').slice(0, 300)}`
        );
      });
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
