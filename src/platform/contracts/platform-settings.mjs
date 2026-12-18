export const GLOBAL_CONFIG_SCHEMA_VERSION = 1;
export const PROJECT_CONFIG_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_REVIEW_ROUNDS = 3;
export const MIN_MAX_REVIEW_ROUNDS = 1;
export const MAX_MAX_REVIEW_ROUNDS = 20;

export function isValidMaxReviewRounds(value) {
  return Number.isSafeInteger(value) && value >= MIN_MAX_REVIEW_ROUNDS && value <= MAX_MAX_REVIEW_ROUNDS;
}

const OPERATOR_CHANNELS = Object.freeze(['parallel', 'workbench', 'main-agent']);

function operatorChannelConfigField(value, fail) {
  if (!OPERATOR_CHANNELS.includes(value)) fail('须为 parallel、workbench 或 main-agent');
  return value;
}

function freezeFieldDescriptor({
  path, label, kind, group, scopes, editable = true, min, max, options, valueLabels,
}) {
  return Object.freeze({
    path,
    label,
    kind,
    group,
    scopes: Object.freeze([...scopes]),
    editable,
    ...(min !== undefined && {min}),
    ...(max !== undefined && {max}),
    ...(options !== undefined && {options: Object.freeze([...options])}),
    ...(valueLabels !== undefined && {valueLabels: Object.freeze({...valueLabels})}),
  });
}

const globalFieldSpecs = Object.freeze([
  {
    path: 'orca.worktreeDisplayName',
    defaultValue: true,
    validator: booleanConfigField,
    label: '设置 Orca 工作树显示名',
    kind: 'boolean',
    group: 'preferences',
    scopes: ['global'],
    editable: true,
  },
  {
    path: 'interaction.operatorChannel',
    defaultValue: 'parallel',
    validator: operatorChannelConfigField,
    label: '操作员交互入口',
    kind: 'enum',
    group: 'preferences',
    scopes: ['global'],
    editable: false,
    options: OPERATOR_CHANNELS,
    valueLabels: {parallel: '多端并行（工作台 + 主会话）'},
  },
]);

const projectFieldSpecs = Object.freeze([
  {
    path: 'clarification.enabled',
    defaultValue: false,
    validator: booleanConfigField,
    label: '启用需求澄清',
    kind: 'boolean',
    group: 'clarification',
    scopes: ['project'],
    editable: true,
  },
  {
    path: 'guards.stop.enabled',
    defaultValue: true,
    validator: booleanConfigField,
    label: '启用会话停止护栏',
    kind: 'boolean',
    group: 'guards',
    scopes: ['project'],
    editable: true,
  },
  {
    path: 'gitHooks.installationRequested',
    defaultValue: true,
    validator: booleanConfigField,
    label: '请求安装 Git Hook',
    kind: 'boolean',
    group: 'guards',
    scopes: ['project', 'container'],
    editable: true,
  },
  {
    path: 'admission.requireApprovedRevision',
    defaultValue: false,
    validator: booleanConfigField,
    label: '准入要求已批准修订',
    kind: 'boolean',
    group: 'orchestration',
    scopes: ['project', 'container'],
    editable: true,
  },
  {
    path: 'candidates.dualCandidate',
    defaultValue: false,
    validator: booleanConfigField,
    label: '双候选（历史值，已退役）',
    kind: 'boolean',
    group: 'orchestration',
    scopes: ['project', 'container'],
    editable: false,
  },
  {
    path: 'review.dispatchEnabled',
    defaultValue: true,
    validator: booleanConfigField,
    label: '派发候选独立审查（关闭后暂停新派审）',
    kind: 'boolean',
    group: 'orchestration',
    scopes: ['project', 'container'],
    editable: true,
  },
  {
    path: 'review.maxReviewRounds',
    defaultValue: DEFAULT_MAX_REVIEW_ROUNDS,
    validator: reviewRoundsConfigField,
    label: '审查停损轮次上限',
    kind: 'integer',
    min: MIN_MAX_REVIEW_ROUNDS,
    max: MAX_MAX_REVIEW_ROUNDS,
    group: 'orchestration',
    scopes: ['project', 'container'],
    editable: true,
  },
]);

const globalDefaults = Object.fromEntries(globalFieldSpecs.map(spec => [spec.path, spec.defaultValue]));
const projectDefaults = Object.fromEntries(projectFieldSpecs.map(spec => [spec.path, spec.defaultValue]));

const globalSchema = {
  version: GLOBAL_CONFIG_SCHEMA_VERSION,
  code: 'invalid-global-config',
  fields: Object.fromEntries(globalFieldSpecs.map(spec => [spec.path, spec.validator])),
};
const projectSchema = {
  version: PROJECT_CONFIG_SCHEMA_VERSION,
  code: 'invalid-project-config',
  fields: Object.fromEntries(projectFieldSpecs.map(spec => [spec.path, spec.validator])),
};

const globalFieldDescriptors = Object.freeze(globalFieldSpecs.map(freezeFieldDescriptor));
const projectFieldDescriptors = Object.freeze(projectFieldSpecs.map(freezeFieldDescriptor));

export const GLOBAL_CONFIG_PATHS = Object.freeze(Object.keys(globalSchema.fields));
export const PROJECT_CONFIG_PATHS = Object.freeze(Object.keys(projectSchema.fields));
export const PLATFORM_SETTING_FIELDS = Object.freeze(Object.fromEntries(
  [...globalFieldDescriptors, ...projectFieldDescriptors].map(field => [field.path, field]),
));

export function globalConfigFields() {
  return globalFieldDescriptors;
}

export function projectConfigFields() {
  return projectFieldDescriptors;
}

export function platformSettingField(path) {
  return typeof path === 'string' && Object.hasOwn(PLATFORM_SETTING_FIELDS, path)
    ? PLATFORM_SETTING_FIELDS[path] : undefined;
}

export const DEFAULT_GLOBAL_CONFIG = freezeDefaults(Object.entries(globalDefaults));
export const DEFAULT_PROJECT_CONFIG = freezeDefaults(Object.entries(projectDefaults));

export const parseGlobalConfig = document => parseConfigDocument(document, globalSchema);
export const parseProjectConfig = document => parseConfigDocument(document, projectSchema);
export const applyGlobalConfigPatch = (current, patch) => applyConfigPatch(current, patch, globalSchema);
export const applyProjectConfigPatch = (current, patch) => applyConfigPatch(current, patch, projectSchema);

/** Omit the document for defaults. Sources use dotted setting paths. */
export function resolveGlobalConfig(document) {
  const resolved = resolveSettings(document, globalSchema, globalDefaults);
  // 保留旧文档和修订号，所有消费者读取的有效策略始终并行。
  resolved.values.interaction.operatorChannel = DEFAULT_GLOBAL_CONFIG.interaction.operatorChannel;
  return resolved;
}
export const resolveProjectConfig = document => resolveSettings(document, projectSchema, projectDefaults);

function freezeDefaults(entries) {
  function freeze(value) {
    for (const child of Object.values(value)) {
      if (typeof child === 'object') freeze(child);
    }
    return Object.freeze(value);
  }
  return freeze(configValues(entries));
}

function resolveSettings(document, schema, defaults) {
  const fields = currentFields(document, schema);
  return {
    values: configValues(Object.entries(defaults).map(([path, fallback]) => [path, fields.get(path) ?? fallback])),
    sources: Object.fromEntries(Object.keys(defaults).map(path => [path, fields.has(path) ? 'explicit' : 'default'])),
  };
}

// Shared by the settings and container override contracts.
export function configError(code, message) {
  return Object.assign(new Error(message), {status: 422, code});
}

export function configObject(value, code, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw configError(code, `${label} 须为纯对象`);
  }
  const entries = [];
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw configError(code, `${label} 须仅含可枚举的字符串数据字段`);
    }
    entries.push([key, descriptor.value]);
  }
  return Object.fromEntries(entries);
}

export function configArray(value, code, label) {
  if (!Array.isArray(value)) throw configError(code, `${label} 须为数组`);
  const items = [];
  for (let index = 0; index < value.length; index++) {
    const item = Object.getOwnPropertyDescriptor(value, index);
    if (!item || !Object.hasOwn(item, 'value')) throw configError(code, `${label} 须为连续的数据数组`);
    items.push(item.value);
  }
  return items;
}

export function booleanConfigField(value, fail) {
  if (typeof value !== 'boolean') fail('须为布尔值');
  return value;
}

export function projectConfigField(path) {
  return typeof path === 'string' && Object.hasOwn(projectSchema.fields, path)
    ? projectSchema.fields[path] : booleanConfigField;
}

function reviewRoundsConfigField(value, fail) {
  if (!isValidMaxReviewRounds(value)) fail(`须为 ${MIN_MAX_REVIEW_ROUNDS} 至 ${MAX_MAX_REVIEW_ROUNDS} 的安全整数`);
  return value;
}

export function configValue(config, path) {
  return path.split('.').reduce((parent, key) => parent?.[key], config);
}

export function configValues(entries) {
  const config = {};
  for (const [path, value] of entries) {
    // Paths come from the schema, never directly from user-supplied keys.
    const keys = path.split('.');
    const leaf = keys.pop();
    const parent = keys.reduce((node, key) => node[key] ??= {}, config);
    parent[leaf] = value;
  }
  return config;
}

const isPathInSection = (path, section) => path === section || path.startsWith(section + '.');

function readFields(value, {fields, code}, {dotted = false, emptySections} = {}) {
  const parsed = new Map();
  const paths = Object.keys(fields);
  function visit(record, prefix) {
    const entries = Object.entries(configObject(record, code, prefix || '配置字段'));
    if (prefix && entries.length === 0) emptySections?.push(prefix);
    for (const [key, input] of entries) {
      const path = prefix ? prefix + '.' + key : key;
      const fail = message => { throw configError(code, `${path} ${message}`); };
      if (!key || !dotted && key.includes('.')) fail('不是受支持的字段');
      if (Object.hasOwn(fields, path)) {
        if (parsed.has(path)) fail('重复设置');
        parsed.set(path, fields[path](input, fail));
      } else if (paths.some(field => isPathInSection(field, path))) {
        visit(input, path);
      } else {
        fail('不是受支持的字段');
      }
    }
  }
  visit(value, '');
  return parsed;
}

function documentFields(document, schema) {
  const {schemaVersion, ...fields} = configObject(document, schema.code, '配置文档');
  if (!Object.hasOwn(document, 'schemaVersion')) throw configError(schema.code, '配置文档缺少 schemaVersion');
  if (schemaVersion !== schema.version) throw configError('unsupported-config-version', `配置仅支持 schemaVersion ${schema.version}`);
  return readFields(fields, schema);
}

function currentFields(document, schema) {
  return document === undefined ? new Map() : documentFields(document, schema);
}

function configDocument(version, fields) {
  const entries = [...fields.keys()].sort().map(path => [path, fields.get(path)]);
  return {schemaVersion: version, ...configValues(entries)};
}

export function parseConfigDocument(document, schema) {
  return configDocument(schema.version, documentFields(document, schema));
}

/**
 * Use undefined for an absent current document. Set accepts nested fields or dotted setting paths.
 * Unset accepts dotted fields or sections. The result always includes a versioned document.
 */
export function applyConfigPatch(current, patch, schema) {
  const previous = currentFields(current, schema);
  const operations = configObject(patch, schema.code, '配置补丁');
  if (Object.keys(operations).some(key => key !== 'set' && key !== 'unset')) {
    throw configError(schema.code, '配置补丁仅支持 set 和 unset');
  }
  const emptySections = [];
  const set = Object.hasOwn(operations, 'set')
    ? readFields(operations.set, schema, {dotted: true, emptySections}) : new Map();
  const setPaths = [...set.keys(), ...emptySections];
  const unset = Object.hasOwn(operations, 'unset') ? configArray(operations.unset, schema.code, 'unset') : [];

  const next = new Map(previous);
  const paths = Object.keys(schema.fields);
  for (const path of unset) {
    if (typeof path !== 'string' || !path || !paths.some(field => isPathInSection(field, path))) {
      throw configError(schema.code, 'unset 包含不受支持的配置路径');
    }
    if (setPaths.some(field => isPathInSection(field, path) || isPathInSection(path, field))) {
      throw configError(schema.code, `${path} 与 set 路径重叠`);
    }
    for (const field of paths) {
      if (isPathInSection(field, path)) next.delete(field);
    }
  }
  for (const [path, value] of set) next.set(path, value);

  const document = configDocument(schema.version, next);
  return {document, changed: JSON.stringify(document) !== JSON.stringify(configDocument(schema.version, previous))};
}
