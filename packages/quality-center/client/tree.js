// The hierarchy is a browsing path. A case can occur on several paths, while
// each node counts its own set of cases, scoped to the reporting repository.
function branch(kind, path, title, behaviors, children, extra = {}) {
  const cases = [...new Map(behaviors.flatMap(row => row.cases.map(item => [item.id, item]))).values()];
  return {kind, key: JSON.stringify(path), title, behaviors, children, cases, ...extra};
}

function caseLeaves(path, behaviors) {
  const items = new Map(behaviors.flatMap(row => row.cases.map(item => [item.id, item])));
  return [...items.values()].map(item => ({
    kind: 'case', title: item.id, key: JSON.stringify([...path, 'case', item.id]), children: [],
    behaviors: behaviors.filter(row => item.behaviorIds.includes(row.id)), cases: [item],
  }));
}

function componentBranch(path, component, behaviors, leaves = [], project = null) {
  return branch('component', path, component.title, behaviors, leaves, {component, project});
}

function references(path, component, groups) {
  const leaf = (prefix, item) => branch('interface', [...prefix, 'interface', item.id], item.id,
    component.behaviors.filter(b => item.behaviorIds.includes(b.id)), [], {probe: item, component});
  const attached = new Set();
  const dependencies = groups.filter(group => group.projects[0]?.components.has(component.id)).map(group => {
    const prefix = [...path, 'dependency', group.key];
    const probes = component.interfaces.filter(item => group.kind === 'CLI' && item.dependency === group.name);
    for (const item of probes) attached.add(item.id);
    return branch('reference', prefix, group.name, [], probes.map(item => leaf(prefix, item)), {group});
  });
  // A declared interface without a matching observation belongs to the
  // component. Never infer which package provides it from a similar name.
  return [...dependencies, ...component.interfaces.filter(item => !attached.has(item.id)).map(item => leaf(path, item))];
}

// The four branches share a component, but tests are scoped to the current
// feature. A service reference is a leaf, never a recursive component edge.
const field = (path, id, title, value) => branch('field', [...path,'field',id], title, [], [], {value});
const runtimeLabels = {loaded:'已加载', failed:'加载失败', unloaded:'已卸载', unknown:'待验证'};

function hostBranches(path, component, assemblies) {
  return assemblies.flatMap(assembly => {
    const member = assembly.members.find(m => m.componentId === component.id);
    if (!member) return [];
    const prefix = [...path,'assembly',assembly.id];
    const statusLabel = runtimeLabels[member.status] + (member.source === 'local-cordis' ? ' · 本机临时装配' : '');
    return [branch('assembly', prefix, assembly.host + ' · ' + assembly.profile, [], [
      field(prefix,'config','装配配置',assembly.paths.join('\n') || '未登记'),
      field(prefix,'status','实际加载状态',statusLabel),
    ], {assembly,member,statusLabel})];
  });
}

function serviceBranches(path, component, contracts, names, refs) {
  return contracts.flatMap(contract => {
    const consumer = contract.consumers.find(c => c.componentId === component.id);
    if (!consumer) return [];
    const prefix = [...path,'contract',contract.id];
    const provider = contract.providerId ? names.get(contract.providerId) : contract.external ? '外部提供' : '待确认';
    const fields = [
      field(prefix,'interface','接口',contract.id),
      field(prefix,'provider','提供方',provider),
      field(prefix,'consumer','消费方',component.title),
    ];
    // The old interface link still resolves when an unobserved declaration
    // moves under its service. Keep independently observed probes separate.
    const declared = refs.find(row => row.kind === 'interface' && row.probe.id === contract.id &&
      row.probe.status === 'unknown' && !row.probe.observedAt && !row.probe.previousAt);
    const linked = component.behaviors.filter(b => b.interfaces.includes(contract.id));
    return [branch('service', prefix, contract.title ?? contract.id, linked, fields,
      {contract, consumer, interfaceKey:declared?.key})];
  });
}

function scenarios(path, behaviors) {
  return behaviors.map(b => {
    const prefix = [...path,'scenario',b.id];
    return branch('scenario',prefix,b.title ?? b.expect,[b],caseLeaves(prefix,[b]));
  });
}

function componentSections(path, component, behaviors, context, byFeature = false) {
  const {assemblies, contracts, names, localGroups} = context;
  const version = component.version ?? (component.attributes?.包版本 ? '包版本 ' + component.attributes.包版本 : '未登记');
  const info = [
    field(path,'version','版本',version),
    field(path,'responsibility','职责定义',component.responsibility ?? '未登记'),
    field(path,'source','源代码位置',component.sourcePaths.join('\n') || '未登记'),
  ];
  const referencesForComponent = references(path, component, localGroups);
  const services = serviceBranches(path, component, contracts, names, referencesForComponent);
  const providers = new Set(services.map(row => row.contract.providerId));
  const merged = new Set(services.map(row => row.interfaceKey));
  const internal = component.dependsOn.filter(id => !providers.has(id)).map(id =>
    branch('internal',[...path,'internal',id],names.get(id) ?? id,[],[],{targetId:id}));
  const refs = referencesForComponent.filter(item => !merged.has(item.key));
  const tests = byFeature ? [...Map.groupBy(behaviors, b => b.feature)].map(([name, rows]) =>
    branch('feature', [...path, name], name, rows, scenarios([...path,name],rows))) : scenarios(path,behaviors);
  const section = (id,title,children,rows = []) => branch('section',[...path,'section',id],title,
    rows,children,{section:id,component});
  return [
    section('info','组件信息',info),
    section('hosts','宿主与装配',hostBranches(path,component,assemblies)),
    section('dependencies','依赖',[...services,...internal,...refs]),
    section('tests','测试用例',tests,behaviors),
  ];
}

function featureRoots(view, context) {
  return [...Map.groupBy(view.behaviors, b => b.feature)].map(([name, behaviors]) => {
    const ids = new Set(behaviors.flatMap(row => row.componentIds));
    const components = view.components.filter(c => ids.has(c.id)).map(component => {
      const path = [name, component.id];
      const linked = behaviors.filter(row => row.componentIds.includes(component.id));
      return componentBranch(path, component, linked,
        componentSections(path, component, linked, context));
    });
    return branch('feature', [name], name, behaviors, components);
  });
}

function componentRoots(view, context) {
  return view.components.map(component => {
    const path = [component.id];
    return componentBranch(path, component, component.behaviors,
      componentSections(path, component, component.behaviors, context, true));
  }).sort((a, b) => b.cases.length - a.cases.length);
}

function dependencyRoots(groups, projectView) {
  return groups.map(group => {
    const projects = group.projects.map(project => {
      const path = [group.key, project.repository];
      const components = projectView(project).components.filter(c => project.components.has(c.id));
      const behaviors = [...new Map(components.flatMap(c => c.behaviors.map(b => [b.id, b]))).values()];
      const children = components.map(c => componentBranch([...path, c.id], c, c.behaviors, [], project));
      return branch('project', path, project.repository, behaviors, children, {group, project});
    });
    // Keep equal case ids in distinct projects separate.
    return branch('dependency', [group.key], group.name, [], projects,
      {group, cases: projects.flatMap(p => p.cases)});
  });
}

function matchesTreeRow(item, query) {
  const {component, group, title, kind} = item;
  const parts = [title, item.value, item.contract?.id, item.assembly?.id, component?.id, component?.type, component?.version, component?.responsibility, component?.architectureLayer,
    ...component?.sourcePaths ?? [], group?.kind, group?.name, ...item.project?.versions ?? []];
  if (kind === 'case') parts.push(item.cases[0].file, item.cases[0].name);
  if (kind === 'component') {
    parts.push(...Object.entries(component.attributes ?? {}).flat());
    if (item.project) for (const c of item.cases) parts.push(c.id, c.name, c.file);
  }
  // Match scenarios where they are rendered. A match on the parent would
  // expand every sibling too. Dependency-tree components have no children.
  if (kind === 'scenario' || (kind === 'component' && item.project)) {
    for (const b of item.behaviors) parts.push(b.id, b.title, b.expect, ...b.interfaces);
  }
  return parts.join(' ').toLowerCase().includes(query);
}

// Searching prunes navigation only. Results, linked behavior and counts in
// the detail panel must still describe the whole node.
export function qualityTree({mode, view, groups, projectView, repository, contracts = [], assemblies = [],
  query = '', selected}) {
  const localGroups = groups.filter(row => row.projects[0]?.repository === repository);
  const context = {localGroups, contracts, assemblies, names:new Map(view.components.map(c => [c.id,c.title]))};
  const roots = mode === 'dependency' ? dependencyRoots(groups, projectView)
    : mode === 'component' ? componentRoots(view, context) : featureRoots(view, context);
  const needle = query.trim().toLowerCase();
  let active;
  const visit = (row, inheritedMatch, parent) => {
    const ownMatch = inheritedMatch || !needle || matchesTreeRow(row, needle);
    const visible = row.children.map(child => visit(child, ownMatch, row)).filter(Boolean);
    if (!ownMatch && !visible.length) return null;
    const focused = !['case','reference'].includes(row.kind) &&
      (row.key === selected || (!!selected && row.interfaceKey === selected));
    if (focused) active = {...row, parent};
    const selectedComponent = row.kind === 'section' && parent.key === selected;
    return {...row, visible, expanded: !!needle || focused || selectedComponent || visible.some(child => child.expanded)};
  };
  const visible = roots.map(row => visit(row, false)).filter(Boolean);
  const missing = !!selected && !active;
  if (!active && visible.length) {
    active = visible[0];
    active.expanded = true;
  }
  return {roots: visible, active, missing};
}
