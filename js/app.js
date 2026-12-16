/**
 * APOTECAbag Log Analyzer — Main Interactive Controller
 */
(function () {
  'use strict';

  const RAW_PAGE_SIZE = 150;

  const state = {
    parsedFiles: [], // array of parsed file objects
    report: null,
    tzMode: 'local', // 'local' | 'utc'
    activeView: 'incidents', // 'incidents' | 'timeline' | 'raw'
    searchQuery: '',
    severityFilter: 'all',
    fileFilter: 'all',
    flatCascades: false,
    rawSearch: '',
    rawLevel: 'all',
    rawPage: 1,
    rawFilteredIndices: [],
    rawHighlightGlobalIdx: null
  };

  // DOM References
  const el = {
    topbarActions: document.getElementById('topbar-actions'),
    btnTzLocal: document.getElementById('btn-tz-local'),
    btnTzUtc: document.getElementById('btn-tz-utc'),
    btnAddFiles: document.getElementById('btn-add-files'),
    btnExportMenu: document.getElementById('btn-export-menu'),
    exportMenu: document.getElementById('export-menu'),
    btnExportMd: document.getElementById('btn-export-md'),
    btnExportCsv: document.getElementById('btn-export-csv'),
    btnPrintPdf: document.getElementById('btn-print-pdf'),
    btnCopyAiPrompt: document.getElementById('btn-copy-ai-prompt'),
    btnOpenAiModal: document.getElementById('btn-open-ai-modal'),
    btnReset: document.getElementById('btn-reset'),

    fileInput: document.getElementById('file-input'),
    folderInput: document.getElementById('folder-input'),
    uploadStage: document.getElementById('upload-stage'),
    dropzone: document.getElementById('dropzone'),
    btnPickFiles: document.getElementById('btn-pick-files'),
    btnPickFolder: document.getElementById('btn-pick-folder'),
    btnLoadDemo: document.getElementById('btn-load-demo'),

    loadingStage: document.getElementById('loading-stage'),
    loadingTitle: document.getElementById('loading-title'),
    loadingSub: document.getElementById('loading-sub'),

    workspace: document.getElementById('workspace'),
    dragOverlay: document.getElementById('drag-overlay'),
    filesBar: document.getElementById('files-bar'),
    summaryBanner: document.getElementById('summary-banner'),
    summaryHeadline: document.getElementById('summary-headline'),
    summaryBody: document.getElementById('summary-body'),
    metricPeriod: document.getElementById('metric-period'),
    metricPrimary: document.getElementById('metric-primary'),
    metricAnomalies: document.getElementById('metric-anomalies'),
    metricLines: document.getElementById('metric-lines'),

    aiOutputPanel: document.getElementById('ai-output-panel'),
    aiOutputBody: document.getElementById('ai-output-body'),
    btnCloseAiOutput: document.getElementById('btn-close-ai-output'),

    tabs: document.querySelectorAll('.tab'),
    badgeIncidents: document.getElementById('badge-incidents'),
    badgeRaw: document.getElementById('badge-raw'),
    incidentFilters: document.getElementById('incident-filters'),
    searchInput: document.getElementById('search-input'),
    severityFilter: document.getElementById('severity-filter'),
    fileFilter: document.getElementById('file-filter'),
    toggleFlatCascades: document.getElementById('toggle-flat-cascades'),

    viewIncidents: document.getElementById('view-incidents'),
    incidentsList: document.getElementById('incidents-list'),
    routineDisclosure: document.getElementById('routine-disclosure'),
    routineTotalCount: document.getElementById('routine-total-count'),
    routineGrid: document.getElementById('routine-grid'),

    viewTimeline: document.getElementById('view-timeline'),
    timelineTzLabel: document.getElementById('timeline-tz-label'),
    hourlyChart: document.getElementById('hourly-chart'),
    timelineList: document.getElementById('timeline-list'),

    viewRaw: document.getElementById('view-raw'),
    rawSearch: document.getElementById('raw-search'),
    rawLevelFilter: document.getElementById('raw-level-filter'),
    rawJumpLine: document.getElementById('raw-jump-line'),
    btnRawJump: document.getElementById('btn-raw-jump'),
    rawMeta: document.getElementById('raw-meta'),
    rawTbody: document.getElementById('raw-tbody'),
    btnRawPrev: document.getElementById('btn-raw-prev'),
    btnRawNext: document.getElementById('btn-raw-next'),
    rawPageInfo: document.getElementById('raw-page-info'),

    aiModal: document.getElementById('ai-modal'),
    btnCloseAiModal: document.getElementById('btn-close-ai-modal'),
    btnCancelAiModal: document.getElementById('btn-cancel-ai-modal'),
    aiProvider: document.getElementById('ai-provider'),
    aiApikey: document.getElementById('ai-apikey'),
    aiModalError: document.getElementById('ai-modal-error'),
    btnRunAi: document.getElementById('btn-run-ai'),

    toast: document.getElementById('toast')
  };

  let toastTimer = null;
  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 3200);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getClock(entry) {
    const ms = state.tzMode === 'utc' ? entry.utcMs : entry.localMs;
    return window.ApotecaParser.formatClockFromMs(ms);
  }

  function getClockFromMs(localMs, utcMs) {
    const ms = state.tzMode === 'utc' ? utcMs : localMs;
    return window.ApotecaParser.formatClockFromMs(ms);
  }

  function severityLabel(sev) {
    if (sev === 'fatal') return 'Fatale';
    if (sev === 'critical') return 'Critico';
    return 'Warning';
  }

  // =========================================================================
  // File Loading & Analysis
  // =========================================================================

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && f.size >= 0);
    if (files.length === 0) return;

    // Filter out obvious non-text binaries when uploading a folder
    const validFiles = files.filter((f) => {
      if (files.length === 1) return true;
      return /\.(log|txt|out|csv|err|trace)$/i.test(f.name) || f.type.startsWith('text/') || f.type === '';
    });

    if (validFiles.length === 0) {
      showToast('Nessun file di log (.log / .txt) trovato nella selezione.');
      return;
    }

    el.uploadStage.hidden = true;
    el.workspace.hidden = true;
    el.loadingStage.hidden = false;
    el.loadingTitle.textContent =
      validFiles.length === 1
        ? `Analisi di ${validFiles[0].name}…`
        : `Analisi di ${validFiles.length} file di log…`;

    // Yield a frame so spinner paints cleanly before heavy parsing
    await new Promise((r) => setTimeout(r, 30));

    try {
      for (let i = 0; i < validFiles.length; i++) {
        const f = validFiles[i];
        el.loadingSub.textContent = `Lettura file ${i + 1}/${validFiles.length}: ${f.name} (${(f.size / 1024).toFixed(0)} KB)`;
        await new Promise((r) => setTimeout(r, 10));
        const text = await f.text();
        const parsed = window.ApotecaParser.parseLogFile(text, f.name);
        // Replace existing file with same name or append
        const existingIdx = state.parsedFiles.findIndex((pf) => pf.fileName === f.name);
        if (existingIdx >= 0) {
          state.parsedFiles[existingIdx] = parsed;
        } else {
          state.parsedFiles.push(parsed);
        }
      }

      el.loadingSub.textContent = 'Correlazione allarmi, calcolo durate e generazione spiegazioni…';
      await new Promise((r) => setTimeout(r, 10));

      rebuildReport();
    } catch (err) {
      console.error(err);
      showToast('Errore durante la lettura del file: ' + err.message);
      el.loadingStage.hidden = true;
      if (state.parsedFiles.length === 0) {
        el.uploadStage.hidden = false;
      } else {
        el.workspace.hidden = false;
      }
    }
  }

  function rebuildReport() {
    if (state.parsedFiles.length === 0) {
      resetAll();
      return;
    }

    state.report = window.ApotecaDiagnostics.analyzeLogs(state.parsedFiles);
    state.rawPage = 1;
    state.rawHighlightGlobalIdx = null;

    // Default timezone: local if offset was detected, else local (same as file clock)
    el.loadingStage.hidden = true;
    el.uploadStage.hidden = true;
    el.workspace.hidden = false;
    el.topbarActions.hidden = false;

    populateFileFilter();
    renderAll();
  }

  function resetAll() {
    state.parsedFiles = [];
    state.report = null;
    state.searchQuery = '';
    state.severityFilter = 'all';
    state.fileFilter = 'all';
    state.rawSearch = '';
    state.rawLevel = 'all';
    state.rawPage = 1;
    state.rawHighlightGlobalIdx = null;
    el.searchInput.value = '';
    el.severityFilter.value = 'all';
    el.rawSearch.value = '';
    el.rawLevelFilter.value = 'all';
    el.aiOutputPanel.hidden = true;
    el.topbarActions.hidden = true;
    el.workspace.hidden = true;
    el.loadingStage.hidden = true;
    el.uploadStage.hidden = false;
    el.fileInput.value = '';
    el.folderInput.value = '';
  }

  function populateFileFilter() {
    const files = state.report.files;
    if (files.length <= 1) {
      el.fileFilter.hidden = true;
      state.fileFilter = 'all';
      return;
    }
    el.fileFilter.hidden = false;
    el.fileFilter.innerHTML =
      '<option value="all">Tutti i file (' +
      files.length +
      ')</option>' +
      files.map((f) => `<option value="${escapeHtml(f.fileName)}">${escapeHtml(f.fileName)}</option>`).join('');
    el.fileFilter.value = state.fileFilter;
  }

  // =========================================================================
  // Rendering
  // =========================================================================

  function renderAll() {
    if (!state.report) return;
    renderFilesBar();
    renderSummary();
    renderIncidents();
    if (state.activeView === 'timeline') renderTimeline();
    if (state.activeView === 'raw') {
      computeRawFilter();
      renderRawTable();
    }
  }

  function renderFilesBar() {
    const html = state.report.files
      .map((f, idx) => {
        const sessionInfo = f.sessions[0]
          ? `· ${escapeHtml(f.sessions[0].proc)} v${escapeHtml(f.sessions[0].assy)} · ${escapeHtml(f.offsetLabel)}`
          : `· ${escapeHtml(f.formatLabel)}`;
        return `
          <div class="file-chip">
            <span class="file-chip-name">${escapeHtml(f.fileName)}</span>
            <span class="file-chip-meta">${f.totalLines.toLocaleString('it-IT')} righe ${sessionInfo}</span>
            <button type="button" class="file-chip-remove" data-remove-file="${idx}" title="Rimuovi file" aria-label="Rimuovi ${escapeHtml(f.fileName)}">&times;</button>
          </div>
        `;
      })
      .join('');
    el.filesBar.innerHTML = html;
  }

  function renderSummary() {
    const r = state.report;
    el.summaryBanner.dataset.status = r.executiveSummary.status;
    el.summaryHeadline.textContent = r.executiveSummary.headline;
    el.summaryBody.textContent = r.executiveSummary.body;

    // Period
    const f = getClockFromMs(r.stats.firstLocalMs, r.stats.firstUtcMs);
    const l = getClockFromMs(r.stats.lastLocalMs, r.stats.lastUtcMs);
    if (r.stats.firstLocalMs !== null && r.stats.lastLocalMs !== null) {
      if (f.date === l.date) {
        el.metricPeriod.textContent = `${f.dateIT} · ${f.timeShort}–${l.timeShort}`;
      } else {
        el.metricPeriod.textContent = `${f.dateIT} ${f.timeShort} → ${l.dateIT} ${l.timeShort}`;
      }
    } else {
      el.metricPeriod.textContent = 'Non rilevato';
    }

    el.metricPrimary.textContent = r.stats.primaryIncidentCount.toLocaleString('it-IT');
    el.metricAnomalies.textContent = r.stats.totalAnomalies.toLocaleString('it-IT');
    el.metricLines.textContent = r.stats.totalLines.toLocaleString('it-IT');

    el.badgeIncidents.textContent = r.stats.primaryIncidentCount.toLocaleString('it-IT');
    el.badgeRaw.textContent = r.stats.totalEntries.toLocaleString('it-IT');
  }

  function getFilteredIncidents() {
    const sourceList = state.flatCascades ? state.report.allIncidents : state.report.primaryIncidents;
    const q = state.searchQuery.trim().toLowerCase();

    return sourceList.filter((inc) => {
      if (state.severityFilter === 'critical' && inc.severity !== 'critical' && inc.severity !== 'fatal') {
        return false;
      }
      if (state.severityFilter === 'warning' && inc.severity !== 'warning') {
        return false;
      }
      if (state.fileFilter !== 'all' && !inc.files.has(state.fileFilter)) {
        return false;
      }
      if (q) {
        const hay = [
          inc.title,
          inc.code,
          inc.component,
          inc.category,
          inc.whatHappened,
          inc.firstEntry.message,
          ...inc.correlatedChildren.map((c) => `${c.title} ${c.code} ${c.firstEntry.message}`)
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderIncidents() {
    const list = getFilteredIncidents();
    const tzTag = state.tzMode === 'utc' ? 'UTC' : 'ora locale';

    if (list.length === 0) {
      if (state.report.primaryIncidents.length === 0) {
        el.incidentsList.innerHTML = `
          <div class="empty-state">
            <h3>Tutto regolare</h3>
            <p>Non sono stati rilevati errori, allarmi macchina o guasti hardware nei file caricati.</p>
          </div>
        `;
      } else {
        el.incidentsList.innerHTML = `
          <div class="empty-state">
            <h3>Nessun risultato con questi filtri</h3>
            <p>Prova a rimuovere la ricerca o cambiare il filtro gravità.</p>
          </div>
        `;
      }
    } else {
      el.incidentsList.innerHTML = list.map((inc) => renderIncidentCard(inc, tzTag)).join('');
    }

    // Render routine background summary
    const routine = state.report.routineSummary;
    if (routine.length > 0) {
      const totalRoutine = routine.reduce((s, x) => s + x.count, 0);
      el.routineDisclosure.hidden = false;
      el.routineTotalCount.textContent = `${totalRoutine.toLocaleString('it-IT')} voci normali`;
      el.routineGrid.innerHTML = routine
        .slice(0, 12)
        .map(
          (r) => `
          <div class="routine-item">
            <span class="mono">${escapeHtml(r.source)}::${escapeHtml(r.method)}</span>
            <strong>${r.count.toLocaleString('it-IT')}×</strong>
          </div>
        `
        )
        .join('');
    } else {
      el.routineDisclosure.hidden = true;
    }
  }

  function renderIncidentCard(inc, tzTag) {
    const firstClock = getClock(inc.firstEntry);
    const lastClock = getClock(inc.lastEntry);
    const sameDay = firstClock.date === lastClock.date;

    const whenHtml =
      inc.count === 1
        ? `
          <div class="when-item"><span class="when-label">Data:</span><span class="when-val">${escapeHtml(firstClock.dateIT)}</span></div>
          <div class="when-item"><span class="when-label">Ora (${tzTag}):</span><span class="when-val">${escapeHtml(firstClock.timeSec)}</span></div>
          <div class="when-item"><span class="when-label">File / Riga:</span><span class="when-val">${escapeHtml(inc.firstEntry.fileName)} : L${inc.firstEntry.lineNo}</span></div>
        `
        : `
          <div class="when-item"><span class="when-label">Data:</span><span class="when-val">${sameDay ? escapeHtml(firstClock.dateIT) : `${escapeHtml(firstClock.dateIT)} → ${escapeHtml(lastClock.dateIT)}`}</span></div>
          <div class="when-item"><span class="when-label">Prima volta (${tzTag}):</span><span class="when-val">${escapeHtml(firstClock.timeSec)}</span></div>
          <div class="when-item"><span class="when-label">Ultima volta:</span><span class="when-val">${escapeHtml(lastClock.timeSec)}</span></div>
          <div class="when-item"><span class="when-label">Durata:</span><span class="when-val">${escapeHtml(inc.durationLabel)}</span></div>
          ${inc.threadsList.length > 0 ? `<div class="when-item"><span class="when-label">Thread:</span><span class="when-val">${escapeHtml(inc.threadsList.join(', '))}</span></div>` : ''}
        `;

    const cascadesHtml =
      !state.flatCascades && inc.correlatedChildren.length > 0
        ? `
          <div class="cascade-block">
            <h4>Effetti a cascata collegati (${inc.correlatedChildren.length})</h4>
            <ul class="cascade-list">
              ${inc.correlatedChildren
                .map(
                  (ch) => `
                  <li class="cascade-item">
                    <div class="cascade-head">
                      <span class="sev-pill ${ch.severity}">${severityLabel(ch.severity)}</span>
                      <span class="cascade-title">${escapeHtml(ch.title)}</span>
                      <span class="cascade-count">${ch.count.toLocaleString('it-IT')}× · L${ch.firstEntry.lineNo}</span>
                    </div>
                    <p class="cascade-explain">${escapeHtml(ch.whatHappened)}</p>
                  </li>
                `
                )
                .join('')}
            </ul>
          </div>
        `
        : '';

    const episodesHtml =
      inc.episodes && inc.episodes.length > 1
        ? `
          <div class="episodes-block">
            <h4>Episodi per giorno / sessione (${inc.episodes.length})</h4>
            <ul class="episodes-list">
              ${inc.episodes
                .map((ep) => {
                  const es = getClock(ep.startEntry);
                  const ee = getClock(ep.endEntry);
                  const epDur = window.ApotecaDiagnostics.formatDurationIT(
                    ep.startUtcMs !== null && ep.endUtcMs !== null ? ep.endUtcMs - ep.startUtcMs : 0
                  );
                  return `
                    <li class="episode-row">
                      <span class="mono episode-date">${escapeHtml(es.dateIT)}</span>
                      <span class="mono episode-range">${escapeHtml(es.timeSec)} → ${escapeHtml(ee.timeSec)}</span>
                      <span class="episode-meta">${ep.count.toLocaleString('it-IT')}× · ${escapeHtml(epDur)} · ${escapeHtml(ep.startEntry.fileName)}</span>
                      <button type="button" class="link-jump" data-jump-global="${ep.startEntry.globalIndex}">L${ep.startEntry.lineNo} →</button>
                    </li>
                  `;
                })
                .join('')}
            </ul>
          </div>
        `
        : '';

    const checksHtml =
      inc.checks && inc.checks.length > 0
        ? `
          <div class="checks-block">
            <h4>Cosa controllare</h4>
            <ul class="checks-list">
              ${inc.checks.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}
            </ul>
          </div>
        `
        : '';

    // Context snippets: show first occurrence (and last if repeated)
    const snippets = [];
    snippets.push(renderContextSnippet('Prima occorrenza', inc.firstEntry, inc.severity));
    if (inc.count > 1 && inc.lastEntry !== inc.firstEntry) {
      snippets.push(renderContextSnippet('Ultima occorrenza', inc.lastEntry, inc.severity));
    }

    return `
      <article class="incident-card" id="${escapeHtml(inc.id)}">
        <header class="incident-header">
          <div class="incident-title-group">
            <div class="incident-badges">
              <span class="sev-pill ${inc.severity}">${severityLabel(inc.severity)}</span>
              <span class="cat-tag">${escapeHtml(inc.category)}</span>
              <span class="code-tag">${escapeHtml(inc.code)}</span>
            </div>
            <h3 class="incident-title">${escapeHtml(inc.title)}</h3>
          </div>
          <div class="incident-count-box">
            <div class="incident-count-num">${inc.count.toLocaleString('it-IT')}×</div>
            <div class="incident-count-sub">${escapeHtml(inc.cadenceLabel)}</div>
          </div>
        </header>

        <div class="incident-when">${whenHtml}</div>

        <div class="incident-body">
          <div class="explain-block">
            <h4>Cos'è successo</h4>
            <p class="explain-text">${escapeHtml(inc.whatHappened)}</p>
            ${inc.loopNote ? `<p class="loop-note">${escapeHtml(inc.loopNote)}</p>` : ''}
          </div>

          ${episodesHtml}
          ${cascadesHtml}
          ${checksHtml}

          <details class="evidence-details">
            <summary class="evidence-summary">
              <span>Mostra righe originali del log e contesto (±2 righe)</span>
              <span class="mono">L${inc.firstEntry.lineNo}${inc.count > 1 ? ` … L${inc.lastEntry.lineNo}` : ''}</span>
            </summary>
            <div class="evidence-content">
              ${snippets.join('')}
            </div>
          </details>
        </div>
      </article>
    `;
  }

  function renderContextSnippet(label, targetEntry, severity) {
    const entries = state.report.entries;
    const idx = targetEntry.globalIndex;
    const start = Math.max(0, idx - 2);
    const end = Math.min(entries.length - 1, idx + 2);
    const targetClock = getClock(targetEntry);

    const linesHtml = [];
    for (let i = start; i <= end; i++) {
      const e = entries[i];
      const c = getClock(e);
      const isTarget = i === idx;
      const cls = isTarget
        ? `ctx-line is-target ${severity === 'warning' ? 'is-warn' : ''}`
        : 'ctx-line';
      const formatted = `L${String(e.lineNo).padEnd(6)} ${c.timeSec} | ${e.level.padEnd(5)} | Thd ${String(e.thread).padEnd(2)} | ${e.source}::${e.method} | ${e.message}`;
      linesHtml.push(`<span class="${cls}">${escapeHtml(formatted)}</span>`);
    }

    return `
      <div class="evidence-snippet">
        <div class="evidence-snippet-head">
          <span><strong>${escapeHtml(label)}</strong> · ${escapeHtml(targetEntry.fileName)} · ${escapeHtml(targetClock.fullIT)}</span>
          <button type="button" class="link-jump" data-jump-global="${idx}">Apri nel Log Completo →</button>
        </div>
        <pre class="evidence-code">${linesHtml.join('')}</pre>
      </div>
    `;
  }

  // =========================================================================
  // Timeline View
  // =========================================================================

  function renderTimeline() {
    const r = state.report;
    const tzLabel = state.tzMode === 'utc' ? 'Orario UTC' : 'Orario Locale';
    el.timelineTzLabel.textContent = tzLabel;

    const map = state.tzMode === 'utc' ? r.hourlyUtcTotals : r.hourlyLocalTotals;
    const keys = Array.from(map.keys()).sort();

    if (keys.length === 0) {
      el.hourlyChart.innerHTML = '<div class="section-sub">Nessuna anomalia da graficare.</div>';
    } else {
      const maxVal = Math.max(...keys.map((k) => map.get(k).total), 1);
      const uniqueDays = new Set(keys.map((k) => k.slice(0, 10)));
      const showDay = uniqueDays.size > 1;
      el.hourlyChart.innerHTML = keys
        .map((k) => {
          const item = map.get(k);
          const critPct = Math.round((item.critical / maxVal) * 100);
          const warnPct = Math.round((item.warning / maxVal) * 100);
          const hourLabel = k.slice(11, 13) + ':00';
          const dayShort = k.slice(8, 10) + '/' + k.slice(5, 7);
          return `
            <div class="bar-col" title="${escapeHtml(dayShort)} ${escapeHtml(hourLabel)} — ${item.total.toLocaleString('it-IT')} eventi (${item.critical} critici, ${item.warning} warning)">
              <span class="bar-count">${item.total > 999 ? (item.total / 1000).toFixed(1) + 'k' : item.total}</span>
              <div class="bar-track">
                ${warnPct > 0 ? `<div class="bar-seg-warn" style="height:${Math.max(warnPct, 3)}%"></div>` : ''}
                ${critPct > 0 ? `<div class="bar-seg-crit" style="height:${Math.max(critPct, 3)}%"></div>` : ''}
              </div>
              <span class="bar-label">${escapeHtml(hourLabel)}${showDay ? `<span class="bar-day">${escapeHtml(dayShort)}</span>` : ''}</span>
            </div>
          `;
        })
        .join('');
    }

    if (r.timelineEpisodes.length === 0) {
      el.timelineList.innerHTML = '<li class="section-sub">Nessun episodio anomalo registrato.</li>';
      return;
    }

    el.timelineList.innerHTML = r.timelineEpisodes
      .map((ep) => {
        const inc = ep.incident;
        const sc = getClock(ep.startEntry);
        const ec = getClock(ep.endEntry);
        const dur = window.ApotecaDiagnostics.formatDurationIT(ep.durationMs);
        const rangeTxt = ep.count > 1 ? `${sc.timeSec} → ${ec.timeSec}` : sc.timeSec;
        return `
          <li class="timeline-item">
            <div class="timeline-time">
              <span class="timeline-date">${escapeHtml(sc.dateIT)}</span>
              ${escapeHtml(rangeTxt)}
            </div>
            <div>
              <div class="timeline-title">
                <span class="sev-pill ${inc.severity}">${severityLabel(inc.severity)}</span>
                ${escapeHtml(inc.title)}
              </div>
              <p class="timeline-desc">
                ${ep.count > 1 ? `Ripetuto <strong>${ep.count.toLocaleString('it-IT')} volte</strong> (${escapeHtml(dur)}). ` : ''}
                ${escapeHtml(inc.shortLabel)}
              </p>
            </div>
            <button type="button" class="link-jump" data-jump-global="${ep.startEntry.globalIndex}">Riga L${ep.startEntry.lineNo} →</button>
          </li>
        `;
      })
      .join('');
  }

  // =========================================================================
  // Raw Log Explorer (Paginated for 100k+ line performance)
  // =========================================================================

  function computeRawFilter() {
    if (!state.report) return;
    const entries = state.report.entries;
    const q = state.rawSearch.trim().toLowerCase();
    const lvl = state.rawLevel;

    const indices = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (lvl === 'anomalies' && !e.isAnomaly) continue;
      if (lvl === 'ERROR' && e.level !== 'ERROR' && e.level !== 'FATAL') continue;
      if (lvl === 'WARN' && e.level !== 'WARN') continue;
      if (lvl === 'INFO' && e.level !== 'INFO') continue;

      if (q) {
        const hit =
          e.message.toLowerCase().includes(q) ||
          e.source.toLowerCase().includes(q) ||
          e.method.toLowerCase().includes(q) ||
          String(e.lineNo) === q ||
          ('l' + e.lineNo) === q ||
          e.thread === q;
        if (!hit) continue;
      }
      indices.push(i);
    }

    state.rawFilteredIndices = indices;
    const totalPages = Math.max(1, Math.ceil(indices.length / RAW_PAGE_SIZE));
    if (state.rawPage > totalPages) state.rawPage = totalPages;
    if (state.rawPage < 1) state.rawPage = 1;
  }

  function renderRawTable() {
    const entries = state.report.entries;
    const indices = state.rawFilteredIndices;
    const total = indices.length;
    const totalPages = Math.max(1, Math.ceil(total / RAW_PAGE_SIZE));
    const startIdx = (state.rawPage - 1) * RAW_PAGE_SIZE;
    const endIdx = Math.min(total, startIdx + RAW_PAGE_SIZE);

    el.rawMeta.textContent = `${total.toLocaleString('it-IT')} righe trovate`;
    el.rawPageInfo.textContent = `Pagina ${state.rawPage} di ${totalPages}`;
    el.btnRawPrev.disabled = state.rawPage <= 1;
    el.btnRawNext.disabled = state.rawPage >= totalPages;

    if (total === 0) {
      el.rawTbody.innerHTML =
        '<tr><td colspan="6" style="text-align:center;padding:24px;color:var(--ink-muted)">Nessuna riga corrisponde ai criteri selezionati.</td></tr>';
      return;
    }

    const rowsHtml = [];
    for (let i = startIdx; i < endIdx; i++) {
      const e = entries[indices[i]];
      const c = getClock(e);
      let trCls = '';
      if (e.globalIndex === state.rawHighlightGlobalIdx) trCls = 'row-highlight';
      else if (e.anomalySeverity === 'critical' || e.anomalySeverity === 'fatal') trCls = 'row-crit';
      else if (e.anomalySeverity === 'warning') trCls = 'row-warn';

      rowsHtml.push(`
        <tr class="${trCls}" data-gidx="${e.globalIndex}">
          <td class="col-line">L${e.lineNo}</td>
          <td class="col-time">${escapeHtml(c.dateIT)} ${escapeHtml(c.time)}</td>
          <td class="col-lvl lvl-${e.level}">${escapeHtml(e.level)}</td>
          <td class="col-thd">${escapeHtml(e.thread)}</td>
          <td class="col-src"><div>${escapeHtml(e.source)}</div><div class="col-mth">${escapeHtml(e.method)}</div></td>
          <td class="col-msg">${escapeHtml(e.message)}</td>
        </tr>
      `);
    }

    el.rawTbody.innerHTML = rowsHtml.join('');

    if (state.rawHighlightGlobalIdx !== null) {
      const highlighted = el.rawTbody.querySelector('tr.row-highlight');
      if (highlighted) {
        highlighted.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }

  function jumpToRawGlobalIndex(globalIdx) {
    state.rawSearch = '';
    state.rawLevel = 'all';
    el.rawSearch.value = '';
    el.rawLevelFilter.value = 'all';
    state.rawHighlightGlobalIdx = globalIdx;
    switchView('raw');
    computeRawFilter();
    const pos = state.rawFilteredIndices.indexOf(globalIdx);
    if (pos >= 0) {
      state.rawPage = Math.floor(pos / RAW_PAGE_SIZE) + 1;
    }
    renderRawTable();
  }

  function switchView(view) {
    state.activeView = view;
    el.tabs.forEach((t) => {
      const active = t.dataset.view === view;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    el.viewIncidents.hidden = view !== 'incidents';
    el.viewTimeline.hidden = view !== 'timeline';
    el.viewRaw.hidden = view !== 'raw';
    el.incidentFilters.hidden = view !== 'incidents';

    if (view === 'timeline') renderTimeline();
    if (view === 'raw') {
      computeRawFilter();
      renderRawTable();
    }
  }

  // =========================================================================
  // Demo Log Generator (Synthetic APOTECAbag sample for instant preview)
  // =========================================================================

  function buildDemoLogText() {
    const lines = [
      'Proc: Loccioni.ApotecaBag(x86)  Assy: 0.9.0.0   User identity: farmacista   Local time: 2026-11-22 08:07:56.6480 ',
      '*************|*******|*****|**********************|**********************|*****************************************************',
      '   UTC Time  | Level | Thd |        Source        |        Method        | Message',
      '*************|*******|*****|**********************|**********************|*****************************************************'
    ];
    // Generate realistic sample cycles
    for (let i = 0; i < 18; i++) {
      const totalSec = 13 * 3600 + 7 * 60 + 56 + i * 5;
      const hh = String(Math.floor(totalSec / 3600)).padStart(2, '0');
      const mm = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
      const ss = String(totalSec % 60).padStart(2, '0');
      const ts = `${hh}:${mm}:${ss}.648`;
      const ts2 = `${hh}:${mm}:${String((totalSec + 1) % 60).padStart(2, '0')}.659`;
      lines.push(`${ts} | INFO  |  21 | WaitForCooperativeTasks | WaitForStateMachine  | Task of type Clean and code Bench.Tasks.Clean Aborted. Due to alarm: 21TA11.Tasks.SwitchOn.21TA11+not+able+to+turn+on: 21TA11 not able to turn on `);
      lines.push(`${ts} | INFO  |  21 | WaitForCooperativeTasks | WaitForStateMachine  | Time out elapsed `);
      lines.push(`${ts} | WARN  |  21 | Final                | StopTasks            | Task 'Bench.Tasks.UVLampClean' of type Loccioni.ApotecaBag.Automation.Tasks.UVLampClean doesn't stop in time. It reports that its wait state is 'Wait the UV lamp button to be pressed'. `);
      lines.push(`${ts} | INFO  |  21 | WaitInLineForCooperativeTasks | WaitForStateMachine  | Task of type Alarm and code Bench.Alarm Aborted. Time out elapsed `);
      lines.push(`${ts2} | INFO  |  21 | UVLampClean          | Termination          | UVLampClean `);
      lines.push(' Condition 1: False,  ');
      lines.push(' Condition 2: False, ');
      lines.push(' Condition 3: False ');
      if (i % 5 === 2) {
        lines.push(`${ts2} | INFO  |  30 | RequestsEngine       | ExecuteQueryAsync    | Device: 140; request: M; MapStatus:  `);
        lines.push(`${ts2} | INFO  |  18 | Shaking              | .ctor                | Shaker1 driver fault `);
        lines.push(`${ts2} | INFO  |  18 | Shaking              | .ctor                | Shaker2 driver fault `);
      }
    }
    lines.push('13:12:10.120 | ERROR |  14 | ScaleManager         | ReadWeightAsync      | System.TimeoutException: Serial port COM4 did not respond within 3000ms ');
    lines.push('   at Loccioni.ApotecaBag.Devices.ScaleManager.ReadWeightAsync()');
    return lines.join('\r\n');
  }

  // =========================================================================
  // Event Listeners
  // =========================================================================

  // Upload triggers
  el.btnPickFiles.addEventListener('click', (e) => {
    e.stopPropagation();
    el.fileInput.click();
  });
  el.btnPickFolder.addEventListener('click', (e) => {
    e.stopPropagation();
    el.folderInput.click();
  });
  el.btnAddFiles.addEventListener('click', () => el.fileInput.click());
  el.btnLoadDemo.addEventListener('click', (e) => {
    e.stopPropagation();
    const demoText = buildDemoLogText();
    const parsed = window.ApotecaParser.parseLogFile(demoText, 'esempio-APOTECAbag-2026-11-22.log');
    state.parsedFiles = [parsed];
    rebuildReport();
    showToast('Log dimostrativo caricato.');
  });

  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      el.fileInput.click();
    }
  });

  el.fileInput.addEventListener('change', (e) => {
    handleFiles(e.target.files);
    e.target.value = '';
  });
  el.folderInput.addEventListener('change', (e) => {
    handleFiles(e.target.files);
    e.target.value = '';
  });

  // Global drag & drop (works both on empty screen and workspace)
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    if (state.report) {
      el.dragOverlay.hidden = false;
    } else {
      el.dropzone.classList.add('is-dragover');
    }
  });
  window.addEventListener('dragover', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      el.dragOverlay.hidden = true;
      el.dropzone.classList.remove('is-dragover');
    }
  });
  window.addEventListener('drop', (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files || e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    dragDepth = 0;
    el.dragOverlay.hidden = true;
    el.dropzone.classList.remove('is-dragover');
    handleFiles(e.dataTransfer.files);
  });

  // Timezone toggle
  [el.btnTzLocal, el.btnTzUtc].forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tzMode = btn.dataset.tz;
      el.btnTzLocal.classList.toggle('active', state.tzMode === 'local');
      el.btnTzUtc.classList.toggle('active', state.tzMode === 'utc');
      renderAll();
    });
  });

  // Reset
  el.btnReset.addEventListener('click', resetAll);

  // Remove individual file chip
  el.filesBar.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-file]');
    if (!btn) return;
    const idx = parseInt(btn.dataset.removeFile, 10);
    state.parsedFiles.splice(idx, 1);
    rebuildReport();
  });

  // Tabs
  el.tabs.forEach((tab) => {
    tab.addEventListener('click', () => switchView(tab.dataset.view));
  });

  // Incident filters
  el.searchInput.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderIncidents();
  });
  el.severityFilter.addEventListener('change', (e) => {
    state.severityFilter = e.target.value;
    renderIncidents();
  });
  el.fileFilter.addEventListener('change', (e) => {
    state.fileFilter = e.target.value;
    renderIncidents();
  });
  el.toggleFlatCascades.addEventListener('change', (e) => {
    state.flatCascades = e.target.checked;
    renderIncidents();
  });

  // Jump to raw log from incident snippets or timeline
  document.addEventListener('click', (e) => {
    const jump = e.target.closest('[data-jump-global]');
    if (!jump) return;
    const gidx = parseInt(jump.dataset.jumpGlobal, 10);
    if (!Number.isNaN(gidx)) {
      jumpToRawGlobalIndex(gidx);
    }
  });

  // Raw explorer controls
  let rawSearchTimer = null;
  el.rawSearch.addEventListener('input', (e) => {
    clearTimeout(rawSearchTimer);
    rawSearchTimer = setTimeout(() => {
      state.rawSearch = e.target.value;
      state.rawPage = 1;
      state.rawHighlightGlobalIdx = null;
      computeRawFilter();
      renderRawTable();
    }, 150);
  });
  el.rawLevelFilter.addEventListener('change', (e) => {
    state.rawLevel = e.target.value;
    state.rawPage = 1;
    state.rawHighlightGlobalIdx = null;
    computeRawFilter();
    renderRawTable();
  });
  el.btnRawPrev.addEventListener('click', () => {
    if (state.rawPage > 1) {
      state.rawPage--;
      state.rawHighlightGlobalIdx = null;
      renderRawTable();
    }
  });
  el.btnRawNext.addEventListener('click', () => {
    state.rawPage++;
    state.rawHighlightGlobalIdx = null;
    renderRawTable();
  });
  el.btnRawJump.addEventListener('click', () => {
    const targetLine = parseInt(el.rawJumpLine.value, 10);
    if (!targetLine || !state.report) return;
    const match = state.report.entries.find((e) => e.lineNo >= targetLine);
    if (match) {
      jumpToRawGlobalIndex(match.globalIndex);
    } else {
      showToast(`Riga ${targetLine} non trovata.`);
    }
  });

  // Export dropdown
  el.btnExportMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = !el.exportMenu.hidden;
    el.exportMenu.hidden = isOpen;
    el.btnExportMenu.setAttribute('aria-expanded', String(!isOpen));
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#export-dropdown')) {
      el.exportMenu.hidden = true;
      el.btnExportMenu.setAttribute('aria-expanded', 'false');
    }
  });

  el.btnExportMd.addEventListener('click', () => {
    if (!state.report) return;
    const md = window.ApotecaExporter.buildMarkdownReport(state.report, state.tzMode);
    const baseName = state.report.files[0]?.fileName.replace(/\.[^.]+$/, '') || 'log';
    window.ApotecaExporter.downloadFile(md, `report-${baseName}.md`, 'text/markdown;charset=utf-8');
    el.exportMenu.hidden = true;
    showToast('Report Markdown scaricato.');
  });

  el.btnExportCsv.addEventListener('click', () => {
    if (!state.report) return;
    const csv = window.ApotecaExporter.buildCsvReport(state.report, state.tzMode);
    const baseName = state.report.files[0]?.fileName.replace(/\.[^.]+$/, '') || 'log';
    window.ApotecaExporter.downloadFile(csv, `errori-${baseName}.csv`, 'text/csv;charset=utf-8');
    el.exportMenu.hidden = true;
    showToast('Tabella CSV scaricata.');
  });

  el.btnPrintPdf.addEventListener('click', () => {
    el.exportMenu.hidden = true;
    window.print();
  });

  el.btnCopyAiPrompt.addEventListener('click', async () => {
    if (!state.report) return;
    const prompt = window.ApotecaExporter.buildAiPrompt(state.report, state.tzMode);
    el.exportMenu.hidden = true;
    try {
      await navigator.clipboard.writeText(prompt);
      showToast('Riassunto compatto copiato negli appunti: incollalo nella tua AI preferita!');
    } catch {
      window.ApotecaExporter.downloadFile(prompt, 'prompt-analisi-log.txt', 'text/plain;charset=utf-8');
      showToast('Prompt salvato come file .txt.');
    }
  });

  // Optional AI Modal
  function openAiModal() {
    el.exportMenu.hidden = true;
    el.aiModalError.hidden = true;
    const savedKey = sessionStorage.getItem('apoteca_ai_key') || '';
    if (savedKey) el.aiApikey.value = savedKey;
    el.aiModal.hidden = false;
    el.aiApikey.focus();
  }
  function closeAiModal() {
    el.aiModal.hidden = true;
  }

  el.btnOpenAiModal.addEventListener('click', openAiModal);
  el.btnCloseAiModal.addEventListener('click', closeAiModal);
  el.btnCancelAiModal.addEventListener('click', closeAiModal);
  el.aiModal.addEventListener('click', (e) => {
    if (e.target === el.aiModal) closeAiModal();
  });
  el.btnCloseAiOutput.addEventListener('click', () => {
    el.aiOutputPanel.hidden = true;
  });

  el.btnRunAi.addEventListener('click', async () => {
    const provider = el.aiProvider.value;
    const apiKey = el.aiApikey.value.trim();
    if (!apiKey) {
      el.aiModalError.textContent = 'Inserisci una API key valida per continuare.';
      el.aiModalError.hidden = false;
      return;
    }
    sessionStorage.setItem('apoteca_ai_key', apiKey);
    el.aiModalError.hidden = true;
    el.btnRunAi.disabled = true;
    el.btnRunAi.textContent = 'Analisi AI in corso…';

    try {
      const prompt = window.ApotecaExporter.buildAiPrompt(state.report, state.tzMode);
      const answer = await window.ApotecaExporter.callOptionalAi(provider, apiKey, prompt);
      el.aiOutputBody.textContent = answer;
      el.aiOutputPanel.hidden = false;
      closeAiModal();
      showToast('Approfondimento AI generato.');
    } catch (err) {
      el.aiModalError.textContent = err.message || 'Errore durante la chiamata AI.';
      el.aiModalError.hidden = false;
    } finally {
      el.btnRunAi.disabled = false;
      el.btnRunAi.textContent = 'Genera spiegazione AI';
    }
  });
})();
