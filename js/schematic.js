/**
 * Local EPLAN Electrical Schematic PDF Indexer & Lookup Engine
 * Runs 100% client-side in the browser using PDF.js — no PDF bytes or extracted
 * schematic content ever leave the user's machine.
 *
 * Supports multi-revision EPLAN Electric P8 exports (Italian & English title blocks,
 * BOM / Distinta Base pages, Pages Summary / Sommario, and circuit diagram pages).
 */
(function (global) {
  'use strict';

  const PDFJS_WORKER_SRC =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  // Generic EPLAN device tag pattern: e.g. 21TA11, 20TA23, KF11, 10QM1, XD21, WD1.21TA11, KM12
  const TAG_RE = /\b(\d{1,2}[A-Z]{1,3}\d{1,3}(?:\.\d+)?|[A-Z]{2,3}\d{1,3}(?:\.\d+)?)\b/g;

  // Common false-positive tokens that match TAG_RE but are not electrical component tags
  const IGNORE_TAGS = new Set([
    'AWG', 'VAC', 'VDC', 'REV01', 'REV02', 'REV03', 'REV00', 'IP20', 'IP65', 'IP67',
    'DIN1', 'DIN2', 'CAT5', 'CAT6', 'USB2', 'USB3', 'RS232', 'RS485', 'AC230', 'DC24',
    'PDF1', 'ID14', 'ID15', 'ID21', 'AB1', 'ED1', 'Z1', 'Z2', 'P10', 'P11', 'P20', 'P21',
    'MM2', 'HZ50', 'HZ60', 'CE1', 'UL1', 'CSA1'
  ]);

  // Keyword mapping from technical log categories/terms to EPLAN schematic search keywords
  const DOMAIN_SEARCH_KEYWORDS = [
    { match: /shaker\s*1|modbusshaker1/i, keywords: ['SHAKER 1', 'SHAKER1', 'SHAKER #1', 'SHAKER'] },
    { match: /shaker\s*2|modbusshaker2/i, keywords: ['SHAKER 2', 'SHAKER2', 'SHAKER #2', 'SHAKER'] },
    { match: /shaker/i, keywords: ['SHAKER'] },
    { match: /printer|label/i, keywords: ['PRINTER', 'STAMPANTE', 'LABELLER', 'LABEL'] },
    { match: /uvlamp|uv-c|uvc|21ta/i, keywords: ['LAMPADE UV-C', 'UV-C', 'UV LAMP', 'GERMICIDA', 'LAMPADA'] },
    { match: /robot|gripper|autohome/i, keywords: ['ROBOT', 'GRIPPER', 'PINZA'] },
    { match: /stop\s*button|emergency|e-stop|estop/i, keywords: ['EMERGENCY', 'EMERGENZA', 'SAFETY', 'STOP BUTTON', 'SICUREZZA'] },
    { match: /scale|balance|weight/i, keywords: ['SCALE', 'BILANCIA', 'LOAD CELL', 'CELLA'] },
    { match: /peristaltic|pump/i, keywords: ['PUMP', 'POMPA', 'PERISTALTIC'] },
    { match: /carousel/i, keywords: ['CAROUSEL', 'CAROSELLO'] },
    { match: /door|hatch|interlock/i, keywords: ['DOOR', 'SPORTELLO', 'PORTA', 'SAFETY AREA'] },
    { match: /valve/i, keywords: ['VALVE', 'VALVOLA', 'VALVOLE'] }
  ];

  function ensurePdfJs() {
    if (!global.pdfjsLib) {
      throw new Error(
        'Libreria PDF.js non disponibile (verifica la connessione per il caricamento della libreria statica).'
      );
    }
    if (!global.pdfjsLib.GlobalWorkerOptions.workerSrc) {
      global.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
    }
    return global.pdfjsLib;
  }

  function extractPageMetadata(text, pageNum) {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const upper = text.toUpperCase();

    // Detect page type
    let type = 'circuit';
    if (upper.includes('DISTINTA BASE') || upper.includes('BILL OF MATERIALS')) {
      type = 'bom';
    } else if (upper.includes('SOMMARIO DELLE PAGINE') || upper.includes('PAGES SUMMARY')) {
      type = 'summary';
    } else if (upper.includes('INDICE') || upper.includes('TABLE OF CONTENTS') || pageNum <= 2) {
      type = 'cover';
    }

    // Extract EPLAN Sheet ID: e.g. "Pagina =Z2+P20/4" or "=Z1==ED+P10/96" or "=Z2&BM/10"
    let sheetId = '';
    const sheetMatch =
      text.match(/Pagina\s+(=[A-Z0-9=+&-]+\/\d+(?:\.\d+)?)/i) ||
      text.match(/\b(=Z\d+(?:==[A-Z0-9]+)?(?:\+[A-Z0-9]+)?(?:&[A-Z0-9]+)?\/\d+(?:\.\d+)?)\b/);
    if (sheetMatch) {
      sheetId = sheetMatch[1].trim();
    }

    // Extract Title & Zone from EPLAN header block
    let title = '';
    let zone = '';
    for (let i = 0; i < Math.min(lines.length, 25); i++) {
      const l = lines[i];
      if (/^info@|^Tel:|^\d{2}\/\d{2}\/\d{4}|^Rev\d|^Scala|^Scale|^Pagina|^Sheet|^Index|^File Name|^Codice|^Autore|^Verificatore|^Commission|^Project|^Customer|^01 02 03/i.test(l)) {
        continue;
      }
      if (/^AEA\b|^APOTECAbag/i.test(l)) continue;
      if (/^[=+&][A-Z0-9/.-]+$/.test(l)) continue;
      if (l.length < 4 || l.length > 70) continue;

      if (!title && /^[A-Z0-9ÀÈÉÌÒÙ\s/#:&().,_-]{4,60}$/.test(l)) {
        title = l;
      } else if (
        !zone &&
        /(MODULO|ARMADIO|POSTAZIONE|CABINET|WORKING AREA|DOSING|RECONSTITUTION|SAFETY AREA)/i.test(l)
      ) {
        zone = l.replace(/\s+\d+\s*Successiva$/i, '').trim();
      }
    }

    // Extract BOM rows if BOM page
    const bomRows = [];
    if (type === 'bom') {
      for (const l of lines) {
        // EPLAN BOM row typically starts with +P21-..., =Z1..., -21TA11, etc. followed by quantity and description
        const bm = l.match(/^([+=A-Z0-9._-]{3,40})\s+(\d{1,3})\s+(.{6,})$/);
        if (bm && !/^(SEF|Qty|Pagina|Page)/i.test(bm[1])) {
          bomRows.push({
            sef: bm[1],
            qty: bm[2],
            description: bm[3].trim(),
            pageNum,
            sheetId
          });
        }
      }
    }

    // Extract component tags present on page
    const tags = new Set();
    let tm;
    TAG_RE.lastIndex = 0;
    while ((tm = TAG_RE.exec(upper)) !== null) {
      const tag = tm[1];
      if (tag.length >= 4 && !IGNORE_TAGS.has(tag)) {
        tags.add(tag);
      }
    }

    return {
      pageNum,
      sheetId: sheetId || `Pag. ${pageNum}`,
      type,
      title: title || (type === 'bom' ? 'Distinta Base (BOM)' : type === 'summary' ? 'Sommario Pagine' : `Foglio ${pageNum}`),
      zone,
      text,
      upper,
      lines,
      tags,
      bomRows
    };
  }

  /**
   * Load and index an electrical schematic PDF file 100% locally in the browser.
   * Calls onProgress(donePages, totalPages) periodically.
   */
  async function loadSchematicPdf(file, onProgress) {
    const pdfjsLib = ensurePdfJs();
    const arrayBuffer = await file.arrayBuffer();
    const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
    const pdfDoc = await loadingTask.promise;
    const totalPages = pdfDoc.numPages;

    const pages = new Array(totalPages);
    const tagIndex = new Map(); // TAG -> [pageIdx, ...]
    const bomEntries = [];

    const BATCH_SIZE = 12;
    for (let start = 1; start <= totalPages; start += BATCH_SIZE) {
      const end = Math.min(totalPages, start + BATCH_SIZE - 1);
      const batchPromises = [];

      for (let p = start; p <= end; p++) {
        batchPromises.push(
          pdfDoc.getPage(p).then(async (page) => {
            const content = await page.getTextContent();
            // Reconstruct lines respecting Y-position breaks so BOM rows stay intact
            const items = content.items || [];
            let out = '';
            let lastY = null;
            for (let i = 0; i < items.length; i++) {
              const it = items[i];
              const str = it.str || '';
              if (!str) continue;
              const y = it.transform ? Math.round(it.transform[5]) : null;
              if (lastY !== null && y !== null && Math.abs(y - lastY) > 3) {
                out += '\n';
              } else if (out.length > 0 && !out.endsWith(' ') && !out.endsWith('\n')) {
                out += ' ';
              }
              out += str;
              lastY = y;
            }
            const meta = extractPageMetadata(out, p);
            pages[p - 1] = meta;
          })
        );
      }

      await Promise.all(batchPromises);
      if (typeof onProgress === 'function') {
        onProgress(end, totalPages);
      }
    }

    // Build fast inverted tag index & collect BOM entries
    for (let i = 0; i < pages.length; i++) {
      const pg = pages[i];
      if (!pg) continue;
      for (const tag of pg.tags) {
        let arr = tagIndex.get(tag);
        if (!arr) {
          arr = [];
          tagIndex.set(tag, arr);
        }
        arr.push(i);
      }
      if (pg.bomRows.length > 0) {
        for (const row of pg.bomRows) {
          bomEntries.push(row);
        }
      }
    }

    return {
      fileName: file.name,
      fileSize: file.size,
      totalPages,
      pdfDoc,
      pages,
      tagIndex,
      bomEntries,
      uniqueTagsCount: tagIndex.size
    };
  }

  /**
   * Extract plausible electrical tags (e.g. 21TA11) from an incident.
   */
  function extractCandidateTagsFromIncident(inc) {
    const candidates = new Set();
    const raw = `${inc.component || ''} ${inc.code || ''} ${inc.title || ''} ${inc.firstEntry?.message || ''}`;
    const matches = raw.toUpperCase().match(/\b\d{2}[A-Z]{2,3}\d{1,3}\b/g);
    if (matches) {
      matches.forEach((m) => {
        if (!IGNORE_TAGS.has(m)) candidates.add(m);
      });
    }
    return Array.from(candidates);
  }

  /**
   * Extract nearby electrical context on a matched circuit page around a searched tag/keyword.
   */
  function extractContextFromPage(page, needleUpper) {
    const lines = page.lines;
    const hitLines = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toUpperCase().includes(needleUpper)) {
        const start = Math.max(0, i - 3);
        const end = Math.min(lines.length - 1, i + 4);
        const snippet = lines
          .slice(start, end + 1)
          .filter((l) => !/^info@|^Tel:|^AEA\b|^01 02 03|^Pagina/i.test(l))
          .join(' · ');
        hitLines.push(snippet.slice(0, 240));
        if (hitLines.length >= 2) break;
      }
    }

    // Look for notable nearby devices (transducers, fuses, relays, cables, drives, terminals)
    const nearbyNotes = [];
    const interestingRe =
      /(TRASDUTTORE|FUSIB|FUSE|RELE|RELAY|REATTORE|BALLAST|ALIMENTAT|POWER SUPPLY|MOTORE|MOTOR|DRIVER|DRIVE|INVERTER|SENSORE|SENSOR|INTERRUTTORE|PULSANTE|SAFETY|SICUREZZA|VALVOL|CAVO|CABLE|LAMPAD|SHAKER|PRINTER|ROBOT)/i;
    for (const l of lines) {
      if (
        interestingRe.test(l) &&
        l.length >= 5 &&
        l.length <= 75 &&
        !/^info@|^Tel:|PAGINA DESCRIZIONE/i.test(l)
      ) {
        if (!nearbyNotes.includes(l)) {
          nearbyNotes.push(l);
          if (nearbyNotes.length >= 6) break;
        }
      }
    }

    return {
      snippet: hitLines[0] || '',
      nearbyNotes
    };
  }

  /**
   * Look up a technical incident inside a loaded schematic PDF index.
   * Returns { matchedBy, query, exactTagFound, bomMatches, circuitPages, summaryPages }.
   */
  function lookupIncidentInSchematic(schematic, inc) {
    if (!schematic || !inc) return null;

    const candidateTags = extractCandidateTagsFromIncident(inc);
    let exactTagFound = false;
    let matchedTag = '';
    let matchedPagesSet = new Set();
    let bomMatches = [];

    // 1. Exact electrical tag match (highest precision: e.g. 21TA11)
    for (const tag of candidateTags) {
      const idxs = schematic.tagIndex.get(tag);
      if (idxs && idxs.length > 0) {
        exactTagFound = true;
        matchedTag = tag;
        idxs.forEach((idx) => matchedPagesSet.add(idx));
        // Find matching BOM rows containing this tag
        for (const row of schematic.bomEntries) {
          if (row.sef.toUpperCase().includes(tag) || row.description.toUpperCase().includes(tag)) {
            bomMatches.push(row);
          }
        }
        break;
      }
    }

    // 2. Fallback: domain keyword lookup (e.g. SHAKER, PRINTER, ROBOT, UV-C, EMERGENCY)
    let matchedKeyword = '';
    if (matchedPagesSet.size === 0) {
      const hay = `${inc.component || ''} ${inc.code || ''} ${inc.title || ''} ${inc.shortLabel || ''}`;
      let keywordsToTry = [];
      for (const rule of DOMAIN_SEARCH_KEYWORDS) {
        if (rule.match.test(hay)) {
          keywordsToTry = rule.keywords;
          break;
        }
      }

      for (const kw of keywordsToTry) {
        const kwUp = kw.toUpperCase();
        const foundCircuit = [];
        const foundBom = [];
        const foundSummary = [];
        for (let i = 0; i < schematic.pages.length; i++) {
          const pg = schematic.pages[i];
          if (!pg) continue;
          if (pg.upper.includes(kwUp)) {
            if (pg.type === 'circuit') foundCircuit.push(i);
            else if (pg.type === 'bom') foundBom.push(i);
            else if (pg.type === 'summary') foundSummary.push(i);
          }
        }
        if (foundCircuit.length > 0 || foundBom.length > 0 || foundSummary.length > 0) {
          matchedKeyword = kw;
          foundCircuit.slice(0, 6).forEach((i) => matchedPagesSet.add(i));
          foundBom.slice(0, 2).forEach((i) => matchedPagesSet.add(i));
          foundSummary.slice(0, 2).forEach((i) => matchedPagesSet.add(i));
          // Collect up to 3 relevant BOM rows
          for (const row of schematic.bomEntries) {
            if (row.description.toUpperCase().includes(kwUp) || row.sef.toUpperCase().includes(kwUp)) {
              bomMatches.push(row);
              if (bomMatches.length >= 4) break;
            }
          }
          break;
        }
      }
    }

    if (matchedPagesSet.size === 0 && candidateTags.length === 0) {
      return null;
    }

    const needle = matchedTag || matchedKeyword || candidateTags[0] || '';
    const circuitPages = [];
    const bomPages = [];
    const summaryPages = [];

    for (const idx of matchedPagesSet) {
      const pg = schematic.pages[idx];
      if (!pg) continue;
      const ctx = extractContextFromPage(pg, needle.toUpperCase());
      const entry = {
        pageNum: pg.pageNum,
        sheetId: pg.sheetId,
        title: pg.title,
        zone: pg.zone,
        type: pg.type,
        snippet: ctx.snippet,
        nearbyNotes: ctx.nearbyNotes
      };
      if (pg.type === 'circuit') circuitPages.push(entry);
      else if (pg.type === 'bom') bomPages.push(entry);
      else summaryPages.push(entry);
    }

    circuitPages.sort((a, b) => a.pageNum - b.pageNum);
    bomPages.sort((a, b) => a.pageNum - b.pageNum);

    return {
      schematicFileName: schematic.fileName,
      candidateTags,
      exactTagFound,
      matchedTag,
      matchedKeyword,
      query: needle,
      missingExactTag: candidateTags.length > 0 && !exactTagFound,
      bomMatches: bomMatches.slice(0, 5),
      circuitPages: circuitPages.slice(0, 5),
      bomPages: bomPages.slice(0, 3),
      summaryPages: summaryPages.slice(0, 2)
    };
  }

  /**
   * Render a specific page of the loaded schematic PDF onto a <canvas> element.
   */
  async function renderSchematicPageToCanvas(schematic, pageNum, canvas, scale) {
    if (!schematic || !schematic.pdfDoc) throw new Error('Schema PDF non caricato.');
    const safePage = Math.max(1, Math.min(schematic.totalPages, pageNum));
    const page = await schematic.pdfDoc.getPage(safePage);
    const viewport = page.getViewport({ scale: scale || 1.35 });
    const ctx = canvas.getContext('2d');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    return {
      pageNum: safePage,
      meta: schematic.pages[safePage - 1] || null
    };
  }

  global.ApotecaSchematic = {
    loadSchematicPdf,
    lookupIncidentInSchematic,
    renderSchematicPageToCanvas
  };
})(window);
