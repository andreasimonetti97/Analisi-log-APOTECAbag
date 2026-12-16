/**
 * APOTECAbag Log Analyzer — Main Interactive Controller
 * Handles multi-file .log + local EPLAN .pdf schematic loading, Dosing Fails view,
 * Technical Fails view with Italian solutions & schematic cross-referencing,
 * in-page PDF sheet viewer modal, chronological timeline, and raw log explorer.
 */
(function () {
  'use strict';

  const RAW_PAGE_SIZE = 150;

  const state = {
    parsedFiles: [],
    schematic: null, // loaded local PDF schematic index
    report: null,
    tzMode: 'local', // 'local' | 'utc'
    activeView: 'technical', // 'dosing' | 'technical' | 'timeline' | 'raw'
    searchQuery: '',
    severityFilter: 'all',
    fileFilter: 'all',
    flatCascades: false,
    rawSearch: '',
    rawLevel: 'all',
    rawPage: 1,
    rawFilteredIndices: [],
    rawHighlightGlobalIdx: null,
    pdfViewerPage: 1,
    pdfViewerScale: 1.35
  };

  const el = {
    topbarActions: document.getElementById('topbar-actions'),
    btnTzLocal: document.getElementById('btn-tz-local'),
    btnTzUtc: document.getElementById('btn-tz-utc'),
    btnAddFiles: document.getElementById('btn-add-files'),
    btnAddSchematic: document.getElementById('btn-add-schematic'),
    btnSchematicLabel: document.getElementById('btn-schematic-label'),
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
    schematicInput: document.getElementById('schematic-input'),
    uploadStage: document.getElementById('upload-stage'),
    dropzone: document.getElementById('dropzone'),
    btnPickFiles: document.getElementById('btn-pick-files'),
    btnPickFolder: document.getElementById('btn-pick-folder'),
    btnLoadDemo: document.getElementById('btn-load-demo'),
    schematicPreloadStatus: document.getElementById('schematic-preload-status'),

    loadingStage: document.getElementById('loading-stage'),
    loadingTitle: document.getElementById('loading-title'),
    loadingSub: document.getElementById('loading-sub'),

    workspace: document.getElementById('workspace'),
    dragOverlay: document.getElementById('drag-overlay'),
    filesBar: document.getElementById('files-bar'),
    schematicProgressBar: document.getElementById('schematic-progress-bar'),
    schematicProgressText: document.getElementById('schematic-progress-text'),
    schematicProgressPct: document.getElementById('schematic-progress-pct'),
    schematicProgressFill: document.getElementById('schematic-progress-fill'),

    summaryBanner: document.getElementById('summary-banner'),
    summaryHeadline: document.getElementById('summary-headline'),
    summaryBody: document.getElementById('summary-body'),
    metricPeriod: document.getElementById('metric-period'),
    metricDosingFails: document.getElementById('metric-dosing-fails'),
    metricPrimary: document.getElementById('metric-primary'),
    metricLines: document.getElementById('metric-lines'),

    aiOutputPanel: document.getElementById('ai-output-panel'),
    aiOutputBody: document.getElementById('ai-output-body'),
    btnCloseAiOutput: document.getElementById('btn-close-ai-output'),

    tabs: document.querySelectorAll('.tab'),
    badgeDosing: document.getElementById('badge-dosing'),
    badgeTechnical: document.getElementById('badge-technical'),
    badgeRaw: document.getElementById('badge-raw'),
    technicalFilters: document.getElementById('technical-filters'),
    searchInput: document.getElementById('search-input'),
    severityFilter: document.getElementById('severity-filter'),
    fileFilter: document.getElementById('file-filter'),
    toggleFlatCascades: document.getElementById('toggle-flat-cascades'),

    viewDosing: document.getElementById('view-dosing'),
    dosingStatsStrip: document.getElementById('dosing-stats-strip'),
    dosingList: document.getElementById('dosing-list'),

    viewTechnical: document.getElementById('view-technical'),
    schematicCtaBar: document.getElementById('schematic-cta-bar'),
    btnCtaSchematic: document.getElementById('btn-cta-schematic'),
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

    pdfModal: document.getElementById('pdf-modal'),
    pdfModalTitle: document.getElementById('pdf-modal-title'),
    pdfModalSub: document.getElementById('pdf-modal-sub'),
    pdfPageBadge: document.getElementById('pdf-page-badge'),
    btnPdfPrev: document.getElementById('btn-pdf-prev'),
    btnPdfNext: document.getElementById('btn-pdf-next'),
    btnPdfZoomOut: document.getElementById('btn-pdf-zoom-out'),
    btnPdfZoomIn: document.getElementById('btn-pdf-zoom-in'),
    btnClosePdfModal: document.getElementById('btn-close-pdf-modal'),
    pdfCanvas: document.getElementById('pdf-canvas'),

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
    }, 3400);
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
  // File Loading (.log/.txt + .pdf electrical schematic together!)
  // =========================================================================

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && f.size >= 0);
    if (files.length === 0) return;

    const pdfFiles = files.filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
    const logFiles = files.filter((f) => {
      if (/\.pdf$/i.test(f.name) || f.type === 'application/pdf') return false;
      if (files.length === 1) return true;
      return /\.(log|txt|out|csv|err|trace)$/i.test(f.name) || f.type.startsWith('text/') || f.type === '';
    });

    if (pdfFiles.length === 0 && logFiles.length === 0) {
      showToast('Nessun file .log/.txt o schema .pdf riconosciuto.');
      return;
    }

    // 1. Parse log files first (fast!) so results appear right away
    if (logFiles.length > 0) {
      el.uploadStage.hidden = true;
      el.workspace.hidden = true;
      el.loadingStage.hidden = false;
      el.loadingTitle.textContent =
        logFiles.length === 1
          ? `Analisi di ${logFiles[0].name}…`
          : `Analisi di ${logFiles.length} file di log…`;
      await new Promise((r) => setTimeout(r, 25));

      try {
        for (let i = 0; i < logFiles.length; i++) {
          const f = logFiles[i];
          el.loadingSub.textContent = `Lettura log ${i + 1}/${logFiles.length}: ${f.name} (${(f.size / 1024).toFixed(0)} KB)`;
          await new Promise((r) => setTimeout(r, 10));
          const text = await f.text();
          const parsed = window.ApotecaParser.parseLogFile(text, f.name);
          const existingIdx = state.parsedFiles.findIndex((pf) => pf.fileName === f.name);
          if (existingIdx >= 0) state.parsedFiles[existingIdx] = parsed;
          else state.parsedFiles.push(parsed);
        }
        el.loadingSub.textContent = 'Estrazione Fail di Dosaggio e Fail Tecnici…';
        await new Promise((r) => setTimeout(r, 10));
        rebuildReport(true);
      } catch (err) {
        console.error(err);
        showToast('Errore lettura log: ' + err.message);
        el.loadingStage.hidden = true;
        if (state.parsedFiles.length === 0) el.uploadStage.hidden = false;
        else el.workspace.hidden = false;
      }
    }

    // 2. Index schematic PDF locally in browser (use latest PDF if multiple selected)
    if (pdfFiles.length > 0) {
      await handleSchematicPdfFile(pdfFiles[pdfFiles.length - 1]);
    }
  }

  async function handleSchematicPdfFile(pdfFile) {
    if (!pdfFile) return;

    const inWorkspace = Boolean(state.report);
    if (inWorkspace) {
      el.schematicProgressBar.hidden = false;
      el.schematicProgressText.textContent = `Indicizzazione locale schema ${pdfFile.name}…`;
      el.schematicProgressPct.textContent = '0%';
      el.schematicProgressFill.style.width = '0%';
    } else {
      el.schematicPreloadStatus.hidden = false;
      el.schematicPreloadStatus.textContent = `Indicizzazione locale di ${pdfFile.name} in corso…`;
    }

    try {
      const schematic = await window.ApotecaSchematic.loadSchematicPdf(pdfFile, (done, total) => {
        const pct = Math.round((done / total) * 100);
        if (inWorkspace) {
          el.schematicProgressText.textContent = `Indicizzazione locale schema ${pdfFile.name} (${done}/${total} pagine)…`;
          el.schematicProgressPct.textContent = `${pct}%`;
          el.schematicProgressFill.style.width = `${pct}%`;
        } else {
          el.schematicPreloadStatus.textContent = `Indicizzazione locale ${pdfFile.name}: ${done}/${total} pagine (${pct}%)…`;
        }
      });

      state.schematic = schematic;
      el.schematicProgressBar.hidden = true;
      el.btnSchematicLabel.textContent = 'Cambia PDF';

      if (state.report) {
        renderAll();
        showToast(`Schema ${schematic.fileName} indicizzato (${schematic.totalPages} pagine, ${schematic.uniqueTagsCount} sigle).`);
      } else {
        el.schematicPreloadStatus.hidden = false;
        el.schematicPreloadStatus.textContent = `Schema pronto in locale: ${schematic.fileName} (${schematic.totalPages} pagine indicizzate). Ora trascina i tuoi file .log!`;
        showToast(`Schema ${schematic.fileName} caricato in locale.`);
      }
    } catch (err) {
      console.error(err);
      el.schematicProgressBar.hidden = true;
      if (!inWorkspace) el.schematicPreloadStatus.hidden = true;
      showToast('Impossibile leggere il PDF: ' + err.message);
    }
  }

  function rebuildReport(autoSelectTab) {
    if (state.parsedFiles.length === 0) {
      resetAll();
      return;
    }

    state.report = window.ApotecaDiagnostics.analyzeLogs(state.parsedFiles);
    state.rawPage = 1;
    state.rawHighlightGlobalIdx = null;

    el.loadingStage.hidden = true;
    el.uploadStage.hidden = true;
    el.workspace.hidden = false;
    el.topbarActions.hidden = false;

    populateFileFilter();

    if (autoSelectTab) {
      // If dosing fails exist, open Fail di Dosaggio directly; otherwise Fail Tecnici
      state.activeView = state.report.dosingReport.failCount > 0 ? 'dosing' : 'technical';
    }
    switchView(state.activeView);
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
    if (state.schematic) {
      el.schematicPreloadStatus.hidden = false;
      el.schematicPreloadStatus.textContent = `Schema ancora caricato in locale: ${state.schematic.fileName} (${state.schematic.totalPages} pagine).`;
    } else {
      el.schematicPreloadStatus.hidden = true;
    }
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
    renderDosingView();
    renderTechnicalIncidents();
    if (state.activeView === 'timeline') renderTimeline();
    if (state.activeView === 'raw') {
      computeRawFilter();
      renderRawTable();
    }
  }

  function renderFilesBar() {
    const logChips = state.report.files.map((f, idx) => {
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
    });

    if (state.schematic) {
      logChips.push(`
        <div class="file-chip is-schematic">
          <span class="file-chip-name">Schema: ${escapeHtml(state.schematic.fileName)}</span>
          <span class="file-chip-meta">${state.schematic.totalPages} pag. · locale</span>
          <button type="button" class="file-chip-remove" data-remove-schematic="1" title="Rimuovi schema PDF" aria-label="Rimuovi schema">&times;</button>
        </div>
      `);
    }

    el.filesBar.innerHTML = logChips.join('');
    el.schematicCtaBar.hidden = Boolean(state.schematic);
    el.btnSchematicLabel.textContent = state.schematic ? 'Cambia PDF' : 'Schema PDF';
  }

  function renderSummary() {
    const r = state.report;
    el.summaryBanner.dataset.status = r.executiveSummary.status;
    el.summaryHeadline.textContent = r.executiveSummary.headline;
    el.summaryBody.textContent = r.executiveSummary.body;

    const f = getClockFromMs(r.stats.firstLocalMs, r.stats.firstUtcMs);
    const l = getClockFromMs(r.stats.lastLocalMs, r.stats.lastUtcMs);
    if (r.stats.firstLocalMs !== null && r.stats.lastLocalMs !== null) {
      el.metricPeriod.textContent =
        f.date === l.date
          ? `${f.dateIT} · ${f.timeShort}–${l.timeShort}`
          : `${f.dateIT} ${f.timeShort} → ${l.dateIT} ${l.timeShort}`;
    } else {
      el.metricPeriod.textContent = 'Non rilevato';
    }

    el.metricDosingFails.textContent = r.stats.dosingFailCount.toLocaleString('it-IT');
    el.metricPrimary.textContent = r.stats.primaryIncidentCount.toLocaleString('it-IT');
    el.metricLines.textContent = r.stats.totalLines.toLocaleString('it-IT');

    el.badgeDosing.textContent = r.stats.dosingFailCount.toLocaleString('it-IT');
    el.badgeTechnical.textContent = r.stats.primaryIncidentCount.toLocaleString('it-IT');
    el.badgeRaw.textContent = r.stats.totalEntries.toLocaleString('it-IT');
  }

  // =========================================================================
  // VIEW 1: DOSING FAILS
  // =========================================================================

  function renderDosingView() {
    const dr = state.report.dosingReport;
    const tzTag = state.tzMode === 'utc' ? 'UTC' : 'ora locale';

    el.dosingStatsStrip.innerHTML = `
      <div class="dosing-stat-card">
        <span class="dosing-stat-label">Fail di Dosaggio / Scarti</span>
        <span class="dosing-stat-val ${dr.failCount > 0 ? 'is-fail' : 'is-ok'}">${dr.failCount.toLocaleString('it-IT')}</span>
      </div>
      <div class="dosing-stat-card">
        <span class="dosing-stat-label">Dosaggi completati OK</span>
        <span class="dosing-stat-val is-ok">${dr.completedCount.toLocaleString('it-IT')}</span>
      </div>
      <div class="dosing-stat-card">
        <span class="dosing-stat-label">Tasso successo dosaggio</span>
        <span class="dosing-stat-val">${dr.successRate !== null ? dr.successRate + '%' : 'N/D'}</span>
      </div>
      <div class="dosing-stat-card">
        <span class="dosing-stat-label">Lotti rilevati nei log</span>
        <span class="dosing-stat-val">${dr.lotsDetected.length}</span>
      </div>
    `;

    if (dr.fails.length === 0) {
      el.dosingList.innerHTML = `
        <div class="empty-state">
          <h3>Nessun fail di dosaggio rilevato</h3>
          <p>${
            dr.completedCount > 0
              ? `Tutti i ${dr.completedCount} cicli di dosaggio trovati nei file caricati risultano completati in tolleranza senza scarti.`
              : 'Nei file caricati non risultano scarti di dosaggio (rejected: True / fuori tolleranza). Controlla la scheda "Fail Tecnici" per eventuali guasti macchina.'
          }</p>
        </div>
      `;
      return;
    }

    el.dosingList.innerHTML = dr.fails.map((df, idx) => renderDosingFailCard(df, idx + 1, tzTag)).join('');
  }

  function renderDosingFailCard(df, num, tzTag) {
    const c = getClock(df.entry);
    const metaItems = [];

    if (df.prepId) metaItems.push(['Preparation ID', df.prepId]);
    if (df.lot) {
      metaItems.push(['Lotto', `#${df.lot.lotId}`]);
      if (df.lot.drugName) metaItems.push(['Preparazione / Farmaco', df.lot.drugName]);
      if (df.lot.sourceName) {
        metaItems.push([
          'Sorgente / Volume',
          `${df.lot.sourceName}${df.lot.doseVolume ? ' · ' + df.lot.doseVolume : ''}`
        ]);
      }
      if (df.lot.finalBagName) metaItems.push(['Sacca Finale', df.lot.finalBagName]);
    }
    if (df.outcomeCode !== null) metaItems.push(['OutcomeCode', String(df.outcomeCode)]);
    if (df.instructionCode) metaItems.push(['Istruzione', df.instructionCode]);
    if (df.targetVolume !== null) metaItems.push(['Volume Target', `${df.targetVolume} mL`]);
    if (df.measuredWeightMg !== null) {
      const tolRange =
        df.toleranceLowerMg !== null && df.toleranceUpperMg !== null
          ? ` (tolleranza ${df.toleranceLowerMg}–${df.toleranceUpperMg} mg)`
          : '';
      metaItems.push(['Peso Rilevato', `${df.measuredWeightMg} mg (${(df.measuredWeightMg / 1000).toFixed(3)} g)${tolRange}`]);
    }
    if (df.subInjections && df.subInjections.length > 0) {
      metaItems.push(['Sub-iniezioni', `${df.subInjections.length} (${df.subInjections.map((v) => v.toFixed(2)).join(' + ')} mL)`]);
    }

    const contextHtml =
      df.linkedContext && df.linkedContext.length > 0
        ? `
          <div class="checks-block">
            <h4>Eventi immediatamente precedenti (contesto scatenante)</h4>
            <ul class="context-triggers-list">
              ${df.linkedContext
                .map(
                  (ev) =>
                    `<li><strong>${ev.kind === 'alarm' ? 'Allarme' : 'Operatore'}</strong> (L${ev.lineNo}): ${escapeHtml(ev.summary)}</li>`
                )
                .join('')}
            </ul>
          </div>
        `
        : '';

    const snippet = renderContextSnippet('Evento scarto dosaggio', df.entry, 'critical');

    return `
      <article class="incident-card" id="${escapeHtml(df.id)}">
        <header class="incident-header">
          <div class="incident-title-group">
            <div class="incident-badges">
              <span class="sev-pill dosing">Fail Dosaggio #${num}</span>
              <span class="cat-tag">${escapeHtml(df.station || 'Dosaggio')}</span>
              ${df.outcomeCode !== null ? `<span class="code-tag">outcomeCode: ${escapeHtml(df.outcomeCode)}</span>` : ''}
            </div>
            <h3 class="incident-title">${escapeHtml(df.errorType)}</h3>
          </div>
          <div class="incident-count-box">
            <div class="incident-count-num">${escapeHtml(c.timeSec)}</div>
            <div class="incident-count-sub">${escapeHtml(c.dateIT)} (${tzTag})</div>
          </div>
        </header>

        <div class="incident-when">
          <div class="when-item"><span class="when-label">Data:</span><span class="when-val">${escapeHtml(c.dateIT)}</span></div>
          <div class="when-item"><span class="when-label">Ora (${tzTag}):</span><span class="when-val">${escapeHtml(c.timeSec)}</span></div>
          <div class="when-item"><span class="when-label">File / Riga:</span><span class="when-val">${escapeHtml(df.entry.fileName)} : L${df.entry.lineNo}</span></div>
        </div>

        <div class="incident-body">
          ${
            metaItems.length > 0
              ? `
            <div class="dosing-meta-grid">
              ${metaItems
                .map(
                  ([k, v]) => `
                <div class="dosing-meta-item">
                  <span class="dosing-meta-k">${escapeHtml(k)}</span>
                  <span class="dosing-meta-v">${escapeHtml(v)}</span>
                </div>
              `
                )
                .join('')}
            </div>
          `
              : ''
          }

          <div class="explain-block">
            <h4>Quale errore di dosaggio è stato commesso</h4>
            <p class="explain-text">${escapeHtml(df.explanation)}</p>
          </div>

          <div class="solution-box">
            <h4>Cosa fare / Verifica consigliata</h4>
            <p class="solution-text">${escapeHtml(df.action)}</p>
          </div>

          ${contextHtml}

          <details class="evidence-details">
            <summary class="evidence-summary">
              <span>Mostra righe originali del log (±2 righe)</span>
              <span class="mono">L${df.entry.lineNo}</span>
            </summary>
            <div class="evidence-content">${snippet}</div>
          </details>
        </div>
      </article>
    `;
  }

  // =========================================================================
  // VIEW 2: TECHNICAL FAILS (+ Proposed Italian Solution + Local PDF Schematic)
  // =========================================================================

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
          inc.solution,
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

  function renderTechnicalIncidents() {
    const list = getFilteredIncidents();
    const tzTag = state.tzMode === 'utc' ? 'UTC' : 'ora locale';

    if (list.length === 0) {
      if (state.report.primaryIncidents.length === 0) {
        el.incidentsList.innerHTML = `
          <div class="empty-state">
            <h3>Nessun fail tecnico rilevato</h3>
            <p>Non sono stati rilevati allarmi macchina, guasti driver o eccezioni software nei file caricati.</p>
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

  function renderSchematicRefBlock(inc) {
    if (!state.schematic || !window.ApotecaSchematic) return '';
    const ref = window.ApotecaSchematic.lookupIncidentInSchematic(state.schematic, inc);
    if (!ref) return '';

    const hasPages = ref.circuitPages.length > 0 || ref.bomPages.length > 0 || ref.summaryPages.length > 0;
    if (!hasPages && !ref.missingExactTag) return '';

    const missingNotice = ref.missingExactTag
      ? `<div class="schematic-warn-note">Sigla <code>${escapeHtml(ref.candidateTags[0])}</code> non presente in <code>${escapeHtml(ref.schematicFileName)}</code> (probabile diversa revisione macchina).${
          hasPages ? ` Mostrati fogli correlati per "${escapeHtml(ref.matchedKeyword)}".` : ' Prova a caricare lo schema PDF della revisione corretta.'
        }</div>`
      : '';

    const bomHtml =
      ref.bomMatches.length > 0
        ? `
          <ul class="bom-list">
            ${ref.bomMatches
              .map(
                (b) => `
              <li class="bom-row">
                <span class="bom-sef">${escapeHtml(b.sef)}</span>
                <span class="bom-desc">${escapeHtml(b.description)}</span>
                <button type="button" class="link-jump" data-open-pdf-page="${b.pageNum}">BOM Pag. ${b.pageNum}</button>
              </li>
            `
              )
              .join('')}
          </ul>
        `
        : '';

    const allSheets = [...ref.circuitPages, ...ref.bomPages.slice(0, 2), ...ref.summaryPages.slice(0, 1)];
    const sheetsHtml =
      allSheets.length > 0
        ? `
          <div class="sheet-chips">
            ${allSheets
              .map(
                (s) => `
              <button type="button" class="sheet-btn" data-open-pdf-page="${s.pageNum}" title="${escapeHtml(s.zone || s.title)}">
                <span class="sheet-btn-id">${escapeHtml(s.sheetId)}</span>
                <span>Pag. ${s.pageNum} · ${escapeHtml(s.title.slice(0, 32))}</span>
              </button>
            `
              )
              .join('')}
          </div>
        `
        : '';

    const nearby = ref.circuitPages[0]?.nearbyNotes || [];
    const nearbyHtml =
      nearby.length > 0
        ? `<div class="nearby-tags"><strong>Elementi sullo stesso foglio (${escapeHtml(ref.circuitPages[0].sheetId)}):</strong> ${escapeHtml(nearby.join(' · '))}</div>`
        : '';

    return `
      <div class="schematic-ref-box">
        <div class="schematic-ref-head">
          <h4>Riferimenti Schema Elettrico${ref.exactTagFound ? ` — Sigla ${escapeHtml(ref.matchedTag)}` : ''}</h4>
          <span class="schematic-ref-file">${escapeHtml(ref.schematicFileName)}</span>
        </div>
        ${missingNotice}
        ${bomHtml}
        ${sheetsHtml}
        ${nearbyHtml}
      </div>
    `;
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

    const solutionHtml = inc.solution
      ? `
        <div class="solution-box">
          <h4>Soluzione proposta</h4>
          <p class="solution-text">${escapeHtml(inc.solution)}</p>
        </div>
      `
      : '';

    const schematicHtml = renderSchematicRefBlock(inc);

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

          ${solutionHtml}
          ${schematicHtml}
          ${episodesHtml}
          ${cascadesHtml}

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
  // VIEW 3: TIMELINE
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
        const sc = getClock(ep.startEntry);
        const ec = getClock(ep.endEntry);
        const dur = window.ApotecaDiagnostics.formatDurationIT(ep.durationMs);
        const rangeTxt = ep.count > 1 ? `${sc.timeSec} → ${ec.timeSec}` : sc.timeSec;

        if (ep.kind === 'dosing') {
          const df = ep.dosingFail;
          return `
            <li class="timeline-item">
              <div class="timeline-time">
                <span class="timeline-date">${escapeHtml(sc.dateIT)}</span>
                ${escapeHtml(rangeTxt)}
              </div>
              <div>
                <div class="timeline-title">
                  <span class="sev-pill dosing">Fail Dosaggio</span>
                  ${escapeHtml(df.errorType)}
                </div>
                <p class="timeline-desc">
                  ${df.lot ? `Lotto #${escapeHtml(df.lot.lotId)} (${escapeHtml(df.lot.drugName)}). ` : ''}
                  ${escapeHtml(df.instructionCode || '')}
                </p>
              </div>
              <button type="button" class="link-jump" data-jump-global="${ep.startEntry.globalIndex}">Riga L${ep.startEntry.lineNo} →</button>
            </li>
          `;
        }

        const inc = ep.incident;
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
  // VIEW 4: RAW LOG EXPLORER
  // =========================================================================

  function computeRawFilter() {
    if (!state.report) return;
    const entries = state.report.entries;
    const q = state.rawSearch.trim().toLowerCase();
    const lvl = state.rawLevel;

    const indices = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (lvl === 'anomalies' && !e.isAnomaly && !e.isDosingFail) continue;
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
      else if (e.isDosingFail || e.anomalySeverity === 'critical' || e.anomalySeverity === 'fatal') trCls = 'row-crit';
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
      if (highlighted) highlighted.scrollIntoView({ behavior: 'smooth', block: 'center' });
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
    if (pos >= 0) state.rawPage = Math.floor(pos / RAW_PAGE_SIZE) + 1;
    renderRawTable();
  }

  function switchView(view) {
    state.activeView = view;
    el.tabs.forEach((t) => {
      const active = t.dataset.view === view;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    el.viewDosing.hidden = view !== 'dosing';
    el.viewTechnical.hidden = view !== 'technical';
    el.viewTimeline.hidden = view !== 'timeline';
    el.viewRaw.hidden = view !== 'raw';
    el.technicalFilters.hidden = view !== 'technical';

    if (view === 'timeline') renderTimeline();
    if (view === 'raw') {
      computeRawFilter();
      renderRawTable();
    }
  }

  // =========================================================================
  // In-Page PDF Schematic Sheet Viewer Modal
  // =========================================================================

  async function openPdfViewer(pageNum) {
    if (!state.schematic) return;
    state.pdfViewerPage = Math.max(1, Math.min(state.schematic.totalPages, pageNum));
    el.pdfModal.hidden = false;
    await renderCurrentPdfPage();
  }

  async function renderCurrentPdfPage() {
    if (!state.schematic) return;
    try {
      const res = await window.ApotecaSchematic.renderSchematicPageToCanvas(
        state.schematic,
        state.pdfViewerPage,
        el.pdfCanvas,
        state.pdfViewerScale
      );
      const m = res.meta;
      el.pdfModalTitle.textContent = m ? `${m.sheetId} — ${m.title}` : `Pagina ${res.pageNum}`;
      el.pdfModalSub.textContent = `${state.schematic.fileName}${m && m.zone ? ' · ' + m.zone : ''}`;
      el.pdfPageBadge.textContent = `${res.pageNum} / ${state.schematic.totalPages}`;
      el.btnPdfPrev.disabled = res.pageNum <= 1;
      el.btnPdfNext.disabled = res.pageNum >= state.schematic.totalPages;
    } catch (err) {
      showToast('Errore rendering foglio PDF: ' + err.message);
    }
  }

  function closePdfViewer() {
    el.pdfModal.hidden = true;
  }

  // =========================================================================
  // Demo Log Generator (Shows BOTH Dosing Fails and Technical Fails)
  // =========================================================================

  function buildDemoLogText() {
    return [
      'Proc: Loccioni.ApotecaBag(x86)  Assy: 0.9.0.0   User identity: farmacista   Local time: 2026-11-30 08:05:00.0000 ',
      '*************|*******|*****|**********************|**********************|*****************************************************',
      '   UTC Time  | Level | Thd |        Source        |        Method        | Message',
      '*************|*******|*****|**********************|**********************|*****************************************************',
      '13:05:01.100 | INFO  |  37 | RequestsEngine       | ExecuteQueryAsync    | M188279#Demo Drug 750 mg in D5W 250 mL#1000000220#Demo Bulk Bag#7.5ml#302510301#D5W 250ml Viaflex BAG#20261130000000#N#42#| ',
      '13:05:10.000 | INFO  |  21 | Injection            | ExecutionOfInstruction | Tolerance: 0.08 ',
      '13:05:10.005 | INFO  |  21 | Injection            | InjectVolume         | BAG DOSING: Preparation ID 2415001 | Final volume to inject: 2, Volume already injected: 0 ',
      '13:05:18.100 | INFO  |  21 | Injection            | InjectVolume         | BAG DOSING: Volume injected during injection 0: Preparation ID 2415001 | 1.98 ',
      '13:05:18.120 | INFO  |  21 | CheckInjection       | ExecutionOfInstruction | Out Tolerance: 1990 ',
      '13:05:18.125 | INFO  |  21 | CheckInjection       | Evaluate             | in tolerance upper: 2092, in tolerance lower 1931 ',
      '13:05:18.130 | INFO  |  21 | CheckInjection       | Evaluate             | BAG DOSING: Preparation bulk bag outcome: 0 - Rejected: False ',
      '13:06:00.000 | INFO  |  21 | Injection            | ExecutionOfInstruction | Tolerance: 0.08 ',
      '13:06:00.010 | INFO  |  21 | Injection            | InjectVolume         | BAG DOSING: Preparation ID 2415002 | Final volume to inject: 2, Volume already injected: 0 ',
      '13:06:09.100 | INFO  |  21 | Injection            | InjectVolume         | BAG DOSING: Volume injected during injection 0: Preparation ID 2415002 | 1.62 ',
      '13:06:09.120 | INFO  |  21 | CheckInjection       | ExecutionOfInstruction | Out Tolerance: 1620 ',
      '13:06:09.125 | INFO  |  21 | CheckInjection       | Evaluate             | in tolerance upper: 2092, in tolerance lower 1931 ',
      '13:06:09.130 | INFO  |  21 | CheckInjection       | Evaluate             | BAG DOSING: Preparation bulk bag outcome: -102 - Rejected: True ',
      '13:06:09.140 | INFO  |  21 | Part                 | SetOutcome           | rejected: True, outcomeCode: -102, instructionCode: check_injection_bulkbag ',
      '13:08:10.200 | WARN  |  20 | DiagnosticMessage    | OnFired              | Alarm fired. ID = Robot.ALARM+ROBOT+IN+ERROR Source = Robot Message = ALARM ROBOT: Gripper State Error FireTime = 11/30/2026 1:08:10 PM ',
      '13:08:15.400 | INFO  |  21 | Part                 | SetOutcome           | rejected: True, outcomeCode: -744, instructionCode: Scrap the preparation after Error on Final Product ',
      '13:08:15.410 | INFO  |  21 | PreparationsService  | SendFinalComponentUnloadResultAsync | Live preparation is 2415003, send final component unload ',
      '13:09:00.648 | INFO  |  21 | WaitForCooperativeTasks | WaitForStateMachine  | Task of type Clean and code Bench.Tasks.Clean Aborted. Due to alarm: 21TA11.Tasks.SwitchOn.21TA11+not+able+to+turn+on: 21TA11 not able to turn on ',
      '13:09:00.648 | INFO  |  21 | WaitForCooperativeTasks | WaitForStateMachine  | Time out elapsed ',
      '13:09:00.648 | WARN  |  21 | Final                | StopTasks            | Task \'Bench.Tasks.UVLampClean\' of type Loccioni.ApotecaBag.Automation.Tasks.UVLampClean doesn\'t stop in time. It reports that its wait state is \'Wait the UV lamp button to be pressed\'. ',
      '13:09:00.648 | INFO  |  21 | WaitInLineForCooperativeTasks | WaitForStateMachine  | Task of type Alarm and code Bench.Alarm Aborted. Time out elapsed ',
      '13:09:10.314 | INFO  |  18 | Shaking              | .ctor                | Shaker1 driver fault ',
      '13:09:11.846 | INFO  |  18 | Shaking              | .ctor                | Shaker2 driver fault '
    ].join('\r\n');
  }

  // =========================================================================
  // Event Listeners
  // =========================================================================

  el.btnPickFiles.addEventListener('click', (e) => {
    e.stopPropagation();
    el.fileInput.click();
  });
  el.btnPickFolder.addEventListener('click', (e) => {
    e.stopPropagation();
    el.folderInput.click();
  });
  el.btnAddFiles.addEventListener('click', () => el.fileInput.click());
  el.btnAddSchematic.addEventListener('click', () => el.schematicInput.click());
  el.btnCtaSchematic.addEventListener('click', () => el.schematicInput.click());

  el.btnLoadDemo.addEventListener('click', (e) => {
    e.stopPropagation();
    const parsed = window.ApotecaParser.parseLogFile(buildDemoLogText(), 'esempio-APOTECAbag-2026-11-30.log');
    state.parsedFiles = [parsed];
    rebuildReport(true);
    showToast('Log dimostrativo caricato (include Fail di Dosaggio e Fail Tecnici).');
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
  el.schematicInput.addEventListener('change', (e) => {
    if (e.target.files && e.target.files[0]) {
      handleSchematicPdfFile(e.target.files[0]);
    }
    e.target.value = '';
  });

  // Global drag & drop (.log + .pdf!)
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    if (state.report) el.dragOverlay.hidden = false;
    else el.dropzone.classList.add('is-dragover');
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

  el.btnReset.addEventListener('click', resetAll);

  // Remove individual log or schematic chip
  el.filesBar.addEventListener('click', (e) => {
    const rmFile = e.target.closest('[data-remove-file]');
    if (rmFile) {
      const idx = parseInt(rmFile.dataset.removeFile, 10);
      state.parsedFiles.splice(idx, 1);
      rebuildReport(false);
      return;
    }
    const rmSch = e.target.closest('[data-remove-schematic]');
    if (rmSch) {
      state.schematic = null;
      renderAll();
      showToast('Schema elettrico rimosso dalla memoria del browser.');
    }
  });

  // Tabs
  el.tabs.forEach((tab) => {
    tab.addEventListener('click', () => switchView(tab.dataset.view));
  });

  // Technical filters
  el.searchInput.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderTechnicalIncidents();
  });
  el.severityFilter.addEventListener('change', (e) => {
    state.severityFilter = e.target.value;
    renderTechnicalIncidents();
  });
  el.fileFilter.addEventListener('change', (e) => {
    state.fileFilter = e.target.value;
    renderTechnicalIncidents();
  });
  el.toggleFlatCascades.addEventListener('change', (e) => {
    state.flatCascades = e.target.checked;
    renderTechnicalIncidents();
  });

  // Global delegated clicks: Jump to Raw Log OR Open PDF Schematic Page
  document.addEventListener('click', (e) => {
    const jump = e.target.closest('[data-jump-global]');
    if (jump) {
      const gidx = parseInt(jump.dataset.jumpGlobal, 10);
      if (!Number.isNaN(gidx)) jumpToRawGlobalIndex(gidx);
      return;
    }
    const pdfBtn = e.target.closest('[data-open-pdf-page]');
    if (pdfBtn) {
      const pg = parseInt(pdfBtn.dataset.openPdfPage, 10);
      if (!Number.isNaN(pg)) openPdfViewer(pg);
    }
  });

  // PDF Viewer Modal controls
  el.btnClosePdfModal.addEventListener('click', closePdfViewer);
  el.pdfModal.addEventListener('click', (e) => {
    if (e.target === el.pdfModal) closePdfViewer();
  });
  el.btnPdfPrev.addEventListener('click', () => {
    if (state.pdfViewerPage > 1) {
      state.pdfViewerPage--;
      renderCurrentPdfPage();
    }
  });
  el.btnPdfNext.addEventListener('click', () => {
    if (state.schematic && state.pdfViewerPage < state.schematic.totalPages) {
      state.pdfViewerPage++;
      renderCurrentPdfPage();
    }
  });
  el.btnPdfZoomIn.addEventListener('click', () => {
    state.pdfViewerScale = Math.min(3.0, +(state.pdfViewerScale + 0.25).toFixed(2));
    renderCurrentPdfPage();
  });
  el.btnPdfZoomOut.addEventListener('click', () => {
    state.pdfViewerScale = Math.max(0.6, +(state.pdfViewerScale - 0.25).toFixed(2));
    renderCurrentPdfPage();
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
    if (match) jumpToRawGlobalIndex(match.globalIndex);
    else showToast(`Riga ${targetLine} non trovata.`);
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
      showToast('Riassunto compatto copiato negli appunti!');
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
