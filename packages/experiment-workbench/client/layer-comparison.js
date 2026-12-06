(function exposeLayerComparator(global) {
  const CHILD_KEYS = ['children', 'substeps', 'subSteps', 'steps', 'details', 'checks', 'observations'];
  const LAYER_KEYS = ['workflow', 'engine', 'pattern', 'domain'];
  const TIMING_NOISE_KEY = /^(?:timestamp|time|date|elapsed(?:_ms|_seconds|_time)?|latency(?:_ms|_seconds)?|wait(?:_ms|_seconds|_duration|_time)?|duration(?:|_ms|_seconds)?|wallclock|started_at|completed_at|event_time)$/i;
  const CONFIG_TIMING_KEY = /(?:timer|interval|scheduleToStart|startToClose|timeout|maximumAttempts|maxRepairs).*seconds|^(?:timerSeconds|intervalSeconds|scheduleToStartSeconds|startToCloseSeconds|timeoutSeconds|maximumAttempts|maxRepairs)$/i;
  const PATH_KEY = /^(?:path|.*Path|repository|repo|worktree|workspace|checkout|cwd|root)$/i;
  const RUN_NOISE_KEY = /^(?:attempt|attempt_number|retry|retry_count|retry_attempt|sequence|activity_sequence|activity_index|activity_number|build_id|worker_version|check_url|url)$/i;
  const TRUSTED_COVERAGE = new Set(['history', 'summary', 'adapter', 'simulation', 'scenario', 'writer']);

  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

  function coverageOf(trace, rows) {
    const raw = trace?.coverage ?? trace?.coverageMode ?? trace?.source;
    const globalCoverage = normalizeCoverage(raw);
    if (globalCoverage) return globalCoverage;
    const kinds = [...new Set(rows.map(row => normalizeCoverage(row?.evidence ?? row?.coverage)).filter(Boolean))].sort();
    return kinds.length ? kinds.join('+') : null;
  }

  function normalizeCoverage(value) {
    if (typeof value === 'string') {
      const text = value.toLowerCase();
      if (['writer', 'writer-cli', 'writer-ledger'].includes(text)) return 'writer';
      if (text === 'intake') return 'history';
      if (text === 'slice-collection' || text === 'slice-pr-delivery') return 'scenario';
      return /^(history|summary|adapter|simulation|scenario|unknown)$/.test(text) ? text : 'other';
    }
    if (Array.isArray(value)) return [...new Set(value.map(normalizeCoverage).filter(Boolean))].sort().join('+') || null;
    if (isObject(value)) {
      const labels = Object.entries(value).filter(([, enabled]) => enabled).map(([name]) => normalizeCoverage(name)).filter(Boolean);
      return labels.length ? [...new Set(labels)].sort().join('+') : null;
    }
    return null;
  }

  function isTrustedCoverage(value) {
    return typeof value === 'string' && value.split('+').every(item => TRUSTED_COVERAGE.has(item));
  }

  function rowsFor(trace) {
    if (Array.isArray(trace)) return trace;
    if (!isObject(trace)) return null;
    if (Array.isArray(trace.rows)) return trace.rows;
    if (Array.isArray(trace.steps)) return trace.steps;
    if (Array.isArray(trace.layers)) {
      return trace.layers.flatMap(group => {
        if (Array.isArray(group)) return group;
        if (!isObject(group)) return [];
        const name = typeof group.layer === 'string' ? group.layer : undefined;
        const items = group.rows ?? group.steps ?? group.events;
        return Array.isArray(items) ? items.map(row => ({ ...row, layer: row?.layer ?? name })) : [];
      });
    }
    if (isObject(trace.layers)) {
      const grouped = [];
      for (const [name, group] of Object.entries(trace.layers)) {
        const items = Array.isArray(group) ? group : group?.rows ?? group?.steps ?? group?.events;
        if (Array.isArray(items)) grouped.push(...items.map(row => ({ ...row, layer: row?.layer ?? name })));
      }
      if (grouped.length) return grouped;
    }
    const rows = [];
    for (const layer of LAYER_KEYS) {
      const values = trace[layer];
      if (Array.isArray(values)) rows.push(...values.map(row => ({ ...row, layer: row?.layer ?? layer })));
    }
    return rows.length ? rows : null;
  }

  function ignoredKey(key) {
    const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase();
    if (/(?:^|_)(?:id|ids|identity|identities|uuid)$/.test(normalized)) return true;
    if (['run_fingerprint', 'operation_key'].includes(normalized) || PATH_KEY.test(key) || RUN_NOISE_KEY.test(normalized)) return true;
    if (TIMING_NOISE_KEY.test(normalized) && !CONFIG_TIMING_KEY.test(key)) return true;
    if (/^(?:related_event_ids?|event_ids?|scheduled_event_ids?|started_event_ids?)$/.test(normalized)) return true;
    return false;
  }

  function cleanValue(value, key, showTechnical) {
    if (key && ignoredKey(key)) return undefined;
    if (Array.isArray(value)) return value.map(item => cleanValue(item, '', showTechnical)).filter(item => item !== undefined);
    if (isObject(value)) {
      if (value.technical === true && !showTechnical) return undefined;
      const output = {};
      for (const name of Object.keys(value).sort()) {
        if (name === 'technical' || ignoredKey(name)) continue;
        const clean = cleanValue(value[name], name, showTechnical);
        if (clean !== undefined) output[name] = clean;
      }
      return output;
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (!text || /https?:\/\/|file:/i.test(text) || /(?:^|\s)(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(text)) return undefined;
      if (/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/i.test(text) || /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/.test(text)) return undefined;
      return text;
    }
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value === 'boolean' || value === null) return value;
    return undefined;
  }

  function normalizeRow(row, showTechnical) {
    if (!isObject(row) || (row.technical === true && !showTechnical)) return null;
    const output = {};
    for (const key of ['layer', 'stage', 'outcome', 'verdict', 'decision', 'input', 'output']) {
      const stable = key === 'input' ? row.stableInput : key === 'output' ? row.stableOutput : undefined;
      const value = cleanValue(stable ?? row[key], key, showTechnical);
      if (value !== undefined) output[key] = value;
    }
    for (const key of CHILD_KEYS) {
      if (row[key] === undefined) continue;
      const value = cleanValue(row[key], key, showTechnical);
      if (value !== undefined) output[key] = value;
    }
    return output;
  }

  function rawSelectedRows(trace, layer, showTechnical) {
    let rows = rowsFor(trace);
    if (!rows) return null;
    if (!showTechnical && Array.isArray(trace?.comparisonEventIds)) {
      const byId = new Map(rows.map(row => [row?.eventId, row]));
      const ordered = trace.comparisonEventIds.map(id => byId.get(id));
      if (!ordered.length || ordered.some(row => !row)) return null;
      rows = ordered;
    }
    return rows.filter(row => (layer === 'all' || row?.layer === layer) && (showTechnical || row?.technical !== true));
  }

  function canCompareGlobalEndState(layer) {
    return layer === 'all' || layer === 'engine';
  }

  function semanticEqual(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  function detailDifference(left, right) {
    for (const key of CHILD_KEYS) {
      const a = left?.[key];
      const b = right?.[key];
      if (semanticEqual(a, b)) continue;
      if (!Array.isArray(a) || !Array.isArray(b)) return { key, index: 0 };
      const length = Math.max(a.length, b.length);
      for (let i = 0; i < length; i++) if (!semanticEqual(a[i], b[i])) return { key, index: i };
      return { key, index: 0 };
    }
    return null;
  }

  function result(status, index = null, left = null, right = null, extra = {}) {
    return { status, index, left, right, ...extra };
  }

  function compareExperimentLayer(leftTrace, rightTrace, layer = 'all', showTechnical = false) {
    layer = layer === 'workflow' ? 'engine' : layer === 'business' ? 'domain' : layer;
    const leftSources = rawSelectedRows(leftTrace, layer, showTechnical);
    const rightSources = rawSelectedRows(rightTrace, layer, showTechnical);
    const leftRows = leftSources?.map(row => normalizeRow(row, showTechnical)) ?? null;
    const rightRows = rightSources?.map(row => normalizeRow(row, showTechnical)) ?? null;
    const leftCoverage = leftTrace ? coverageOf(leftTrace, rowsFor(leftTrace) ?? []) : 'missing';
    const rightCoverage = rightTrace ? coverageOf(rightTrace, rowsFor(rightTrace) ?? []) : 'missing';
    if (!leftRows || !rightRows) {
      return result('incomparable', null, null, null, { coverageChanged: { left: leftRows ? leftCoverage ?? 'unknown' : 'missing', right: rightRows ? rightCoverage ?? 'unknown' : 'missing' } });
    }
    if (!leftCoverage || !rightCoverage || !isTrustedCoverage(leftCoverage) || !isTrustedCoverage(rightCoverage)) {
      return result('incomparable', null, null, null, { coverageChanged: { left: leftCoverage ?? 'missing', right: rightCoverage ?? 'missing' } });
    }
    if (leftCoverage !== rightCoverage) {
      return result('incomparable', null, null, null, { coverageChanged: { left: leftCoverage, right: rightCoverage } });
    }
    if (!leftRows.length || !rightRows.length) {
      // The writer ledger supplies only domain evidence.
      if (leftCoverage === 'writer' && (layer === 'pattern' || layer === 'engine') &&
          !leftRows.length && !rightRows.length && rowsFor(leftTrace).length && rowsFor(rightTrace).length) return result('same');
      return result('incomparable', null, null, null, { coverageChanged: { left: leftRows.length ? leftCoverage : 'no-layer-evidence', right: rightRows.length ? rightCoverage : 'no-layer-evidence' } });
    }

    for (let i = 0; i < Math.min(leftRows.length, rightRows.length); i++) {
      const a = leftRows[i];
      const b = rightRows[i];
      if (a.stage === b.stage) {
        const aRaw = leftSources[i];
        const bRaw = rightSources[i];
        const evidenceA = normalizeCoverage(aRaw?.evidence ?? aRaw?.coverage);
        const evidenceB = normalizeCoverage(bRaw?.evidence ?? bRaw?.coverage);
        if (Boolean(evidenceA) !== Boolean(evidenceB) ||
            (evidenceA && !isTrustedCoverage(evidenceA)) || (evidenceB && !isTrustedCoverage(evidenceB)) ||
            (evidenceA && evidenceB && evidenceA !== evidenceB)) {
          return result('incomparable', i, aRaw, bRaw, { coverageChanged: { left: evidenceA ?? 'missing', right: evidenceB ?? 'missing', index: i } });
        }
      }
      if (!semanticEqual(a, b)) {
        const details = detailDifference(a, b);
        return result('changed', i, leftSources[i], rightSources[i], details ? { detailIndex: details.index } : {});
      }
    }
    if (leftRows.length !== rightRows.length) {
      const index = Math.min(leftRows.length, rightRows.length);
      return result('changed', index, leftSources[index] ?? null, rightSources[index] ?? null);
    }

    if (!canCompareGlobalEndState(layer)) return result('same');
    const leftVerdict = cleanValue(leftTrace?.verdict, 'verdict', showTechnical);
    const rightVerdict = cleanValue(rightTrace?.verdict, 'verdict', showTechnical);
    const leftPhase = cleanValue(leftTrace?.phase, 'phase', showTechnical);
    const rightPhase = cleanValue(rightTrace?.phase, 'phase', showTechnical);
    if (!semanticEqual([leftVerdict, leftPhase], [rightVerdict, rightPhase])) {
      return result('changed', leftRows.length, { verdict: leftVerdict, phase: leftPhase }, { verdict: rightVerdict, phase: rightPhase });
    }
    return result('same');
  }

  global.compareExperimentLayer = compareExperimentLayer;
})(globalThis);
