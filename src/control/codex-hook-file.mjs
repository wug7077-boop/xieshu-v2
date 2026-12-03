// Codex 0.172 deserializes HooksFile and HookEventsToml before discovering any handlers.
// Only the document root rejects extra fields. Other event names and extra handler fields are ignored.
const events = new Set([
  'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'PermissionRequest', 'PostToolUse',
  'PreCompact', 'PostCompact', 'SessionStart', 'SessionEnd', 'UserPromptSubmit',
  'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt',
]);

const maxU64 = (1n << 64n) - 1n;
const maxI64 = (1n << 63n) - 1n;
class RepeatedField {
  constructor(first, second) { this.values = [first, second]; }
  get lastValue() { return this.values.at(-1); }
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  !(value instanceof RepeatedField);

// Preserve a leading BOM so the JSON parser rejects it as Codex does.
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

function parseHookFile(contents) {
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
      if (fields[key] instanceof RepeatedField) fields[key].values.push(field);
      else fields[key] = Object.hasOwn(fields, key) ? new RepeatedField(fields[key], field) : field;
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
function wellFormedStrings(value) {
  if (typeof value === 'string') return value.isWellFormed();
  if (value instanceof RepeatedField) return value.values.every(wellFormedStrings);
  if (Array.isArray(value)) return value.every(wellFormedStrings);
  return !object(value) || Object.entries(value).every(([key, field]) => key.isWellFormed() && wellFormedStrings(field));
}

function validHandler(handler) {
  if (!object(handler) || !wellFormedStrings(handler)) return false;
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

function validGroup(group) {
  return object(group) && Object.keys(group).every(key => key.isWellFormed()) && optionalString(group.matcher) &&
    (group.hooks === undefined || (Array.isArray(group.hooks) && group.hooks.every(validHandler)));
}

export function validCodexHookEvents(value) {
  return object(value) && Object.entries(value).every(([event, groups]) =>
    event.isWellFormed() && (!events.has(event) || (Array.isArray(groups) && groups.every(validGroup))));
}

export function validCodexHookFile(contents) {
  let config;
  try { config = parseHookFile(contents); } catch { return false; }
  if (!object(config) || !optionalString(config.description) ||
      Object.keys(config).some(key => key !== 'description' && key !== 'hooks')) return false;
  return !Object.hasOwn(config, 'hooks') || validCodexHookEvents(config.hooks);
}
