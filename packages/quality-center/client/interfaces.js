// Only metadata from a help probe may reach the component view. Never forward raw CLI output.
const text = value => typeof value === 'string' && value.trim() === value && value.length > 0 &&
  !/[\u0000-\u001f\u007f]/.test(value);
const unique = values => [...new Set(values)].sort();
const names = values => Array.isArray(values) && values.every(text) && new Set(values).size === values.length;

export function normalizeObservation(value, repository) {
  if (value?.schemaVersion !== 1 || !text(repository) || !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
      value.repository !== repository || !Array.isArray(value.interfaces) ||
      !text(value.observedAt) || !Number.isFinite(Date.parse(value.observedAt)) ||
      new Date(value.observedAt).toISOString() !== value.observedAt) {
    throw new Error('接口观测格式、仓库或采集时间不匹配');
  }
  const seen = new Set();
  const interfaces = value.interfaces.map(item => {
    const {id, componentIds, dependency, version, available, flags, required, usage, helpDigest} = item ?? {};
    if (!text(id) || seen.has(id) || !names(componentIds) || !componentIds.length ||
        !componentIds.every(name => /^[\w.-]+$/.test(name)) ||
        (dependency !== undefined && !text(dependency)) ||
        typeof available !== 'boolean' || !names(flags) || !names(required) ||
        !(version === null || text(version)) ||
        (available ? !version || !text(usage) || !text(helpDigest) || !/^[a-f0-9]{64}$/.test(helpDigest)
          : flags.length !== 0 || usage !== '' || helpDigest !== null)) {
      throw new Error('接口观测字段无效或存在重复接口');
    }
    seen.add(id);
    return {id, componentIds: unique(componentIds), ...(dependency ? {dependency} : {}), version, available, flags: unique(flags),
      required: unique(required), usage, helpDigest};
  });
  return {schemaVersion: 1, repository, observedAt: value.observedAt, interfaces};
}

function index(snapshot, repository) {
  const rows = snapshot === null ? [] : normalizeObservation(snapshot, repository).interfaces;
  return new Map(rows.map(row => [row.id, row]));
}

export function compareInterfaces(catalog, previous = null, current = null) {
  const before = index(previous, catalog.repository);
  const after = index(current, catalog.repository);
  const ids = unique([...catalog.behaviors.flatMap(item => item.interfaces), ...before.keys(), ...after.keys()]);
  return ids.map(id => {
    const was = before.get(id);
    const now = after.get(id);
    const behaviors = catalog.behaviors.filter(item => item.interfaces.includes(id));
    const behaviorIds = behaviors.map(item => item.id);
    const caseIds = catalog.cases.filter(item => item.behaviorIds.some(key => behaviorIds.includes(key)))
      .map(item => item.id);
    const componentIds = unique([...behaviors.flatMap(item => item.componentIds),
      ...(now?.componentIds ?? was?.componentIds ?? [])]);
    const comparable = Boolean(was?.available && now?.available);
    const added = comparable ? now.flags.filter(flag => !was.flags.includes(flag)) : [];
    const removed = comparable ? was.flags.filter(flag => !now.flags.includes(flag)) : [];
    const missing = now?.available ? now.required.filter(flag => !now.flags.includes(flag)) : [];
    const helpChanged = comparable && was.helpDigest !== now.helpDigest;
    // Lack of evidence does not establish removal or compatibility.
    let status = 'unknown';
    if (now) {
      if (!now.available) status = 'failed';
      else if (missing.length) status = 'missing';
      else if (!comparable) status = 'first';
      else if (added.length || removed.length || helpChanged) status = 'changed';
      else if (was.version !== now.version) status = 'version-only';
      else status = 'unchanged';
    }
    return {
      id, componentIds, behaviorIds, caseIds, status, added, removed, missing, helpChanged,
      dependency: (now ?? was)?.dependency ?? null,
      version: now?.version ?? null, previousVersion: was?.version ?? null,
      observedAt: now ? current.observedAt : null, previousAt: was ? previous.observedAt : null,
      flags: now?.flags ?? [], required: now?.required ?? [], usage: now?.usage ?? '',
      previousUsage: was?.usage ?? '', helpDigest: now?.helpDigest ?? null,
      previousHelpDigest: was?.helpDigest ?? null,
    };
  });
}
