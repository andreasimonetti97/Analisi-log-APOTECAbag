/**
 * APOTECAbag Log Parser
 * Supports native Loccioni.ApotecaBag pipe-delimited logs (including header timezone
 * offset calculation, multi-session files, midnight rollover, and multi-line entries)
 * as well as generic text/application log files as fallback.
 */
(function (global) {
  'use strict';

  const APOTECA_HEADER_RE =
    /^Proc:\s*(.+?)\s+Assy:\s*(\S+)\s+User identity:\s*(.+?)\s+Local time:\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\.(\d+))?/i;

  const APOTECA_ROW_RE =
    /^(\d{2}):(\d{2}):(\d{2})\.(\d{3})\s*\|\s*([A-Z]+)\s*\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*(.*)$/;

  const GENERIC_PATTERNS = [
    // ISO 8601: 2026-11-22T13:07:56.648Z [ERROR] Source: msg  OR  2026-11-22 13:07:56,648 ERROR [Source] msg
    /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?(?:Z|[+-]\d{2}:?\d{2})?\s*[\[\(\s|-]*\b(FATAL|CRITICAL|CRIT|ERROR|ERR|WARN|WARNING|INFO|DEBUG|TRACE)\b[\]\)\s:|-]*(.*)$/i,
    // European date: 22/11/2026 13:07:56.648 [ERROR] msg
    /^(\d{2})[\/-](\d{2})[\/-](\d{4})\s+(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?\s*[\[\(\s|-]*\b(FATAL|CRITICAL|CRIT|ERROR|ERR|WARN|WARNING|INFO|DEBUG|TRACE)\b[\]\)\s:|-]*(.*)$/i,
    // Generic ISO with no explicit level
    /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?(?:Z|[+-]\d{2}:?\d{2})?\s+(.*)$/
  ];

  function pad2(n) {
    return n < 10 ? '0' + n : '' + n;
  }

  function pad3(n) {
    if (n < 10) return '00' + n;
    if (n < 100) return '0' + n;
    return '' + n;
  }

  function parseDateYMD(ymd) {
    const parts = ymd.split('-');
    return {
      year: parseInt(parts[0], 10),
      month: parseInt(parts[1], 10),
      day: parseInt(parts[2], 10)
    };
  }

  function extractDateFromFilename(fileName) {
    if (!fileName) return null;
    let m = fileName.match(/(\d{4})[-_](\d{2})[-_](\d{2})/);
    if (m) {
      const y = parseInt(m[1], 10);
      const mo = parseInt(m[2], 10);
      const d = parseInt(m[3], 10);
      if (y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        return `${m[1]}-${m[2]}-${m[3]}`;
      }
    }
    m = fileName.match(/(\d{2})[-_](\d{2})[-_](\d{4})/);
    if (m) {
      const d = parseInt(m[1], 10);
      const mo = parseInt(m[2], 10);
      const y = parseInt(m[3], 10);
      if (y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        return `${m[3]}-${m[2]}-${m[1]}`;
      }
    }
    return null;
  }

  function normalizeLevel(raw) {
    const up = (raw || 'INFO').toUpperCase();
    if (up === 'CRITICAL' || up === 'CRIT' || up === 'FATAL') return 'FATAL';
    if (up === 'ERR' || up === 'ERROR') return 'ERROR';
    if (up === 'WARNING' || up === 'WARN') return 'WARN';
    if (up === 'DEBUG' || up === 'TRACE' || up === 'VERBOSE') return 'DEBUG';
    return 'INFO';
  }

  function formatUtcOffset(offsetMinutes) {
    if (offsetMinutes === null || offsetMinutes === undefined) return 'UTC';
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMinutes);
    const hh = Math.floor(abs / 60);
    const mm = abs % 60;
    return `UTC${sign}${pad2(hh)}:${pad2(mm)}`;
  }

  /**
   * Formats an epoch timestamp (in ms, treated as UTC clock fields) into readable strings.
   */
  function formatClockFromMs(ms) {
    if (ms === null || ms === undefined || Number.isNaN(ms)) {
      return { date: 'Data sconosciuta', dateIT: 'Data sconosciuta', time: '--:--:--', timeShort: '--:--', fullIT: 'Data sconosciuta' };
    }
    const d = new Date(ms);
    const yyyy = d.getUTCFullYear();
    const mm = pad2(d.getUTCMonth() + 1);
    const dd = pad2(d.getUTCDate());
    const hh = pad2(d.getUTCHours());
    const mi = pad2(d.getUTCMinutes());
    const ss = pad2(d.getUTCSeconds());
    const mmm = pad3(d.getUTCMilliseconds());
    return {
      date: `${yyyy}-${mm}-${dd}`,
      dateIT: `${dd}/${mm}/${yyyy}`,
      time: `${hh}:${mi}:${ss}.${mmm}`,
      timeSec: `${hh}:${mi}:${ss}`,
      timeShort: `${hh}:${mi}`,
      fullIT: `${dd}/${mm}/${yyyy} ${hh}:${mi}:${ss}`
    };
  }

  /**
   * Compute offset in minutes (local - utc) rounded to nearest 15 minutes,
   * constrained to [-720, +840] (-12h to +14h).
   */
  function inferOffsetMinutes(localSecOfDay, utcSecOfDay) {
    let diffSec = localSecOfDay - utcSecOfDay;
    if (diffSec < -12 * 3600) diffSec += 24 * 3600;
    if (diffSec > 14 * 3600) diffSec -= 24 * 3600;
    return Math.round(diffSec / 900) * 15;
  }

  /**
   * Parse a single log file text into structured metadata & entries.
   */
  function parseLogFile(text, fileName) {
    const rawLines = text.split(/\r?\n/);
    const totalLines = rawLines.length;
    const fallbackDate = extractDateFromFilename(fileName);

    // Detect format by scanning first 80 non-empty lines
    let apotecaRowHits = 0;
    let apotecaHeaderHits = 0;
    for (let i = 0; i < Math.min(rawLines.length, 80); i++) {
      const l = rawLines[i];
      if (!l) continue;
      if (APOTECA_HEADER_RE.test(l)) apotecaHeaderHits++;
      if (APOTECA_ROW_RE.test(l)) apotecaRowHits++;
    }

    const isApoteca = apotecaHeaderHits > 0 || apotecaRowHits >= 2;
    if (isApoteca) {
      return parseApotecaLog(rawLines, fileName, fallbackDate, totalLines);
    }
    return parseGenericLog(rawLines, fileName, fallbackDate, totalLines);
  }

  function parseApotecaLog(rawLines, fileName, fallbackDate, totalLines) {
    const sessions = [];
    const entries = [];
    const levelCounts = { FATAL: 0, ERROR: 0, WARN: 0, INFO: 0, DEBUG: 0 };

    let currentSession = null;
    let currentEntry = null;
    let currentUtcBaseMs = null; // midnight UTC of current UTC date
    let prevUtcMsOfDay = null;
    let pendingHeaderLocalMs = null;
    let pendingHeaderLocalSec = null;
    let offsetMinutes = 0;
    let hasKnownOffset = false;

    const ensureBaseDate = (ymd) => {
      const p = parseDateYMD(ymd || fallbackDate || '1970-01-01');
      return Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0, 0);
    };

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const lineNo = i + 1;

      if (!line && !currentEntry) continue;

      // Check session header
      if (line.charCodeAt(0) === 80 /* 'P' */ && line.startsWith('Proc:')) {
        const hm = APOTECA_HEADER_RE.exec(line);
        if (hm) {
          const proc = hm[1].trim();
          const assy = hm[2].trim();
          const user = hm[3].trim();
          const localDateStr = hm[4];
          const localTimeParts = hm[5].split(':');
          const lH = parseInt(localTimeParts[0], 10);
          const lM = parseInt(localTimeParts[1], 10);
          const lS = parseInt(localTimeParts[2], 10);
          const lMs = hm[6] ? parseInt(hm[6].slice(0, 3).padEnd(3, '0'), 10) : 0;

          const p = parseDateYMD(localDateStr);
          pendingHeaderLocalMs = Date.UTC(p.year, p.month - 1, p.day, lH, lM, lS, lMs);
          pendingHeaderLocalSec = lH * 3600 + lM * 60 + lS;

          currentSession = {
            lineNo,
            proc,
            assy,
            user,
            localDateStr,
            localTimeStr: hm[5],
            offsetMinutes: null,
            offsetLabel: 'UTC'
          };
          sessions.push(currentSession);
          currentEntry = null;
          prevUtcMsOfDay = null;
          continue;
        }
      }

      // Skip table borders & column headers
      if (
        (line.charCodeAt(0) === 42 /* '*' */ && line.startsWith('*****')) ||
        (line.includes('UTC Time') && line.includes('| Level |'))
      ) {
        currentEntry = null;
        continue;
      }

      // Fast check before full regex: HH:MM:SS.mmm starts with digit and has ':' at index 2
      let m = null;
      if (line.length > 20 && line.charCodeAt(2) === 58 && line.charCodeAt(5) === 58) {
        m = APOTECA_ROW_RE.exec(line);
      }

      if (m) {
        const hh = parseInt(m[1], 10);
        const mi = parseInt(m[2], 10);
        const ss = parseInt(m[3], 10);
        const ms = parseInt(m[4], 10);
        const level = normalizeLevel(m[5]);
        const thread = m[6];
        const source = m[7].trim();
        const method = m[8].trim();
        const message = m[9].trimEnd();

        const utcSecOfDay = hh * 3600 + mi * 60 + ss;
        const utcMsOfDay = utcSecOfDay * 1000 + ms;

        // First row after a Proc: header calibrates UTC base date and timezone offset
        if (pendingHeaderLocalMs !== null) {
          offsetMinutes = inferOffsetMinutes(pendingHeaderLocalSec, utcSecOfDay);
          hasKnownOffset = true;
          const approxUtcMs = pendingHeaderLocalMs - offsetMinutes * 60000;
          const utcDateObj = new Date(approxUtcMs);
          currentUtcBaseMs = Date.UTC(
            utcDateObj.getUTCFullYear(),
            utcDateObj.getUTCMonth(),
            utcDateObj.getUTCDate(),
            0,
            0,
            0,
            0
          );
          if (currentSession) {
            currentSession.offsetMinutes = offsetMinutes;
            currentSession.offsetLabel = formatUtcOffset(offsetMinutes);
          }
          pendingHeaderLocalMs = null;
          pendingHeaderLocalSec = null;
          prevUtcMsOfDay = utcMsOfDay;
        } else {
          if (currentUtcBaseMs === null) {
            currentUtcBaseMs = ensureBaseDate(fallbackDate);
          }
          // Detect midnight rollover (more than 4 hours backwards jump)
          if (prevUtcMsOfDay !== null && utcMsOfDay < prevUtcMsOfDay - 4 * 3600 * 1000) {
            currentUtcBaseMs += 24 * 3600 * 1000;
          }
          prevUtcMsOfDay = utcMsOfDay;
        }

        const utcMs = currentUtcBaseMs + utcMsOfDay;
        const localMs = utcMs + offsetMinutes * 60000;

        levelCounts[level] = (levelCounts[level] || 0) + 1;

        currentEntry = {
          id: entries.length,
          fileName,
          lineNo,
          utcMs,
          localMs,
          offsetMinutes,
          level,
          thread,
          source,
          method,
          message,
          rawTime: `${m[1]}:${m[2]}:${m[3]}.${m[4]}`
        };
        entries.push(currentEntry);
      } else if (currentEntry && line.trim().length > 0) {
        currentEntry.message += '\n' + line.trimEnd();
      }
    }

    const firstEntry = entries[0] || null;
    const lastEntry = entries[entries.length - 1] || null;

    return {
      format: 'apotecabag',
      formatLabel: 'Loccioni APOTECAbag',
      fileName,
      totalLines,
      entryCount: entries.length,
      sessions,
      hasKnownOffset,
      offsetMinutes,
      offsetLabel: hasKnownOffset ? formatUtcOffset(offsetMinutes) : 'UTC (offset non rilevato)',
      levelCounts,
      firstLocalMs: firstEntry ? firstEntry.localMs : null,
      lastLocalMs: lastEntry ? lastEntry.localMs : null,
      firstUtcMs: firstEntry ? firstEntry.utcMs : null,
      lastUtcMs: lastEntry ? lastEntry.utcMs : null,
      entries
    };
  }

  function parseGenericLog(rawLines, fileName, fallbackDate, totalLines) {
    const entries = [];
    const levelCounts = { FATAL: 0, ERROR: 0, WARN: 0, INFO: 0, DEBUG: 0 };
    let currentEntry = null;

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const lineNo = i + 1;
      if (!line.trim()) continue;

      let matched = false;

      // Pattern 0: YYYY-MM-DD HH:MM:SS [LEVEL] msg
      let m = GENERIC_PATTERNS[0].exec(line);
      if (m) {
        const p = parseDateYMD(m[1]);
        const ms = m[5] ? parseInt(m[5].slice(0, 3).padEnd(3, '0'), 10) : 0;
        const tsMs = Date.UTC(
          p.year,
          p.month - 1,
          p.day,
          parseInt(m[2], 10),
          parseInt(m[3], 10),
          parseInt(m[4], 10),
          ms
        );
        const level = normalizeLevel(m[6]);
        const rest = m[7].trim();
        let source = 'Applicazione';
        let message = rest;
        const srcMatch = rest.match(/^\[([^\]]+)\]\s*(.*)$/) || rest.match(/^([A-Za-z0-9_.-]{2,40}):\s+(.*)$/);
        if (srcMatch) {
          source = srcMatch[1];
          message = srcMatch[2];
        }
        levelCounts[level] = (levelCounts[level] || 0) + 1;
        currentEntry = {
          id: entries.length,
          fileName,
          lineNo,
          utcMs: tsMs,
          localMs: tsMs,
          offsetMinutes: 0,
          level,
          thread: '-',
          source,
          method: '-',
          message,
          rawTime: `${m[2]}:${m[3]}:${m[4]}`
        };
        entries.push(currentEntry);
        matched = true;
      }

      // Pattern 1: DD/MM/YYYY HH:MM:SS [LEVEL] msg
      if (!matched) {
        m = GENERIC_PATTERNS[1].exec(line);
        if (m) {
          const ms = m[7] ? parseInt(m[7].slice(0, 3).padEnd(3, '0'), 10) : 0;
          const tsMs = Date.UTC(
            parseInt(m[3], 10),
            parseInt(m[2], 10) - 1,
            parseInt(m[1], 10),
            parseInt(m[4], 10),
            parseInt(m[5], 10),
            parseInt(m[6], 10),
            ms
          );
          const level = normalizeLevel(m[8]);
          const message = m[9].trim();
          levelCounts[level] = (levelCounts[level] || 0) + 1;
          currentEntry = {
            id: entries.length,
            fileName,
            lineNo,
            utcMs: tsMs,
            localMs: tsMs,
            offsetMinutes: 0,
            level,
            thread: '-',
            source: 'Applicazione',
            method: '-',
            message,
            rawTime: `${m[4]}:${m[5]}:${m[6]}`
          };
          entries.push(currentEntry);
          matched = true;
        }
      }

      // Pattern 2: ISO timestamp without explicit level
      if (!matched) {
        m = GENERIC_PATTERNS[2].exec(line);
        if (m) {
          const p = parseDateYMD(m[1]);
          const ms = m[5] ? parseInt(m[5].slice(0, 3).padEnd(3, '0'), 10) : 0;
          const tsMs = Date.UTC(
            p.year,
            p.month - 1,
            p.day,
            parseInt(m[2], 10),
            parseInt(m[3], 10),
            parseInt(m[4], 10),
            ms
          );
          const msg = m[6].trim();
          let level = 'INFO';
          if (/\b(fatal|critical|panic)\b/i.test(msg)) level = 'FATAL';
          else if (/\b(error|exception|failed|fault)\b/i.test(msg)) level = 'ERROR';
          else if (/\b(warn|warning|timeout)\b/i.test(msg)) level = 'WARN';
          levelCounts[level] = (levelCounts[level] || 0) + 1;
          currentEntry = {
            id: entries.length,
            fileName,
            lineNo,
            utcMs: tsMs,
            localMs: tsMs,
            offsetMinutes: 0,
            level,
            thread: '-',
            source: 'Log',
            method: '-',
            message: msg,
            rawTime: `${m[2]}:${m[3]}:${m[4]}`
          };
          entries.push(currentEntry);
          matched = true;
        }
      }

      if (!matched) {
        if (currentEntry) {
          currentEntry.message += '\n' + line.trimEnd();
        } else {
          // Standalone unstructured line
          let level = 'INFO';
          if (/\b(fatal|critical)\b/i.test(line)) level = 'FATAL';
          else if (/\b(error|exception|fault|fail)\b/i.test(line)) level = 'ERROR';
          else if (/\b(warn|warning|timeout)\b/i.test(line)) level = 'WARN';
          const base = fallbackDate ? parseDateYMD(fallbackDate) : null;
          const tsMs = base ? Date.UTC(base.year, base.month - 1, base.day, 0, 0, 0) : null;
          levelCounts[level] = (levelCounts[level] || 0) + 1;
          currentEntry = {
            id: entries.length,
            fileName,
            lineNo,
            utcMs: tsMs,
            localMs: tsMs,
            offsetMinutes: 0,
            level,
            thread: '-',
            source: 'Testo',
            method: '-',
            message: line.trimEnd(),
            rawTime: '--:--:--'
          };
          entries.push(currentEntry);
        }
      }
    }

    const firstEntry = entries.find((e) => e.localMs !== null) || null;
    const lastEntry = [...entries].reverse().find((e) => e.localMs !== null) || null;

    return {
      format: 'generic',
      formatLabel: 'Log testuale generico',
      fileName,
      totalLines,
      entryCount: entries.length,
      sessions: [],
      hasKnownOffset: false,
      offsetMinutes: 0,
      offsetLabel: 'Ora del file',
      levelCounts,
      firstLocalMs: firstEntry ? firstEntry.localMs : null,
      lastLocalMs: lastEntry ? lastEntry.localMs : null,
      firstUtcMs: firstEntry ? firstEntry.utcMs : null,
      lastUtcMs: lastEntry ? lastEntry.utcMs : null,
      entries
    };
  }

  global.ApotecaParser = {
    parseLogFile,
    formatClockFromMs,
    formatUtcOffset
  };
})(window);
