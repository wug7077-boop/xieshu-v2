// Codex 0.172 deserializes HooksFile and HookEventsToml before discovering any handlers.
// Only the document root rejects extra fields. Other event names and extra handler fields are ignored.
// Serde also accepts these structs as sequences in their Rust declaration order.
const eventNames = [
  'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'PermissionRequest', 'PostToolUse',
  'PreCompact', 'PostCompact', 'SessionStart', 'SessionEnd', 'UserPromptSubmit',
  'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt',
];
const fileFields = ['description', 'hooks'];
const groupFields = ['matcher', 'hooks'];
// Serde JSON allows 127 open containers. Before a handler it has opened the
// file, event table, group list, matcher group and handler list.
const jsonHandlerDepthBudget = 127 - 5;

const maxU64 = (1n << 64n) - 1n;
const maxI64 = (1n << 63n) - 1n;
class RepeatedField {
  constructor(first, second) { this.values = [first, second]; }
  get lastValue() { return this.values.at(-1); }
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  !(value instanceof RepeatedField);

function structFields(value, names) {
  if (object(value)) return value;
  if (!Array.isArray(value) || value.length > names.length) return null;
  return Object.fromEntries(value.map((field, index) => [names[index], field]));
}

export const codexHookFileFields = value => structFields(value, fileFields);
export const codexHookEventFields = value => structFields(value, eventNames);
export const codexHookGroupFields = value => structFields(value, groupFields);

// Preserve a leading BOM so the JSON parser rejects it as Codex does.
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

function parseHookFile(contents, sourceInfo) {
  const text = typeof contents === 'string' ? contents : utf8.decode(contents);
  // JSON.parse normally collapses duplicate keys before the reviver sees them. Give each key
  // a unique prefix, preserving JSON string escapes and keeping string values untouched.
  let index = 0;
  const keyed = text.replace(/"(?:[^"\\]|\\.)*"(\s*:)?/g, (token, colon) =>
    colon ? '"' + index++ + ':' + token.slice(1) : token);
  return JSON.parse(keyed, (_key, value, {source}) => {
    if (typeof value === 'number' && /^-?\d{1,20}$/.test(source)) return BigInt(source);
    if (!object(value)) return value;
    const fields = Object.create(null);
    for (const [prefixed, field] of Object.entries(value)) {
      const key = prefixed.slice(prefixed.indexOf(':') + 1);
      if (Object.hasOwn(fields, key)) {
        sourceInfo.lossless = false;
        if (fields[key] instanceof RepeatedField) fields[key].values.push(field);
        else fields[key] = new RepeatedField(fields[key], field);
      } else fields[key] = field;
    }
    return fields;
  });
}
const optionalString = value => value == null || (typeof value === 'string' && value.isWellFormed());
const optionalCount = value => value == null || (typeof value === 'bigint' && value >= 0n && value <= maxU64);

function tomlInputValue(value) {
  // Free-form JSON input uses the last map value. Codex's TOML conversion rejects u64
  // integers above i64::MAX. Other numeric tokens are accepted by its arbitrary-precision JSON parser.
  if (value instanceof RepeatedField) return tomlInputValue(value.lastValue);
  if (Array.isArray(value)) return value.every(tomlInputValue);
  if (object(value)) return Object.values(value).every(tomlInputValue);
  if (typeof value === 'bigint') return value <= maxI64 || value > maxU64;
  if (typeof value === 'number') return true;
  return typeof value === 'boolean' || typeof value === 'string';
}

// Serde buffers the entire internally tagged handler before selecting its variant.
// Even strings in ignored fields and earlier occurrences of duplicate keys must decode.
function validBufferedValue(value, remainingDepth) {
  if (typeof value === 'string') return value.isWellFormed();
  if (value instanceof RepeatedField) return value.values.every(field => validBufferedValue(field, remainingDepth));
  if (value === null || typeof value !== 'object') return true;
  if (remainingDepth === 0) return false;
  if (Array.isArray(value)) return value.every(field => validBufferedValue(field, remainingDepth - 1));
  return Object.entries(value).every(([key, field]) => key.isWellFormed() && validBufferedValue(field, remainingDepth - 1));
}

function validHandler(handler, remainingDepth) {
  if (!object(handler) || !validBufferedValue(handler, remainingDepth)) return false;
  switch (handler.type) {
    case 'prompt':
    case 'agent':
      return true;
    case 'command':
      return typeof handler.command === 'string' &&
        (handler.async === undefined || typeof handler.async === 'boolean') &&
        optionalString(handler.commandWindows) && optionalString(handler.command_windows) &&
        !(Object.hasOwn(handler, 'commandWindows') && Object.hasOwn(handler, 'command_windows')) &&
        optionalCount(handler.timeout) && optionalCount(handler.additionalContextLimit) &&
        optionalString(handler.statusMessage);
    case 'mcp_tool':
      return typeof handler.server === 'string' && typeof handler.tool === 'string' &&
        optionalCount(handler.timeout) && optionalString(handler.statusMessage) &&
        (handler.input === undefined || (object(handler.input) && tomlInputValue(handler.input)));
    default:
      return false;
  }
}

function validGroup(value, handlerDepthBudget) {
  const group = codexHookGroupFields(value);
  if (!group || !Object.keys(group).every(key => key.isWellFormed()) || !optionalString(group.matcher)) return false;
  return group.hooks === undefined ||
    (Array.isArray(group.hooks) && group.hooks.every(handler => validHandler(handler, handlerDepthBudget)));
}

export function validCodexHookEvents(value, handlerDepthBudget = Infinity) {
  const events = codexHookEventFields(value);
  return events !== null && Object.entries(events).every(([event, groups]) => {
    if (!event.isWellFormed()) return false;
    return !eventNames.includes(event) ||
      (Array.isArray(groups) && groups.every(group => validGroup(group, handlerDepthBudget)));
  });
}

export function inspectCodexHookFile(contents) {
  const source = {lossless: true};
  let config;
  try { config = codexHookFileFields(parseHookFile(contents, source)); }
  catch { return {compatible: false, validDeclarations: false, lossless: false}; }
  const validDeclarations = config !== null && optionalString(config.description) &&
    (!Object.hasOwn(config, 'hooks') || validCodexHookEvents(config.hooks, jsonHandlerDepthBudget));
  // Legacy top-level metadata can be preserved while removing well-formed handlers.
  const compatible = validDeclarations && Object.keys(config).every(key => fileFields.includes(key));
  return {compatible, validDeclarations, lossless: source.lossless};
}

export function validCodexHookFile(contents) {
  return inspectCodexHookFile(contents).compatible;
}
