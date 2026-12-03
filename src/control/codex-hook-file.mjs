// Codex 0.172 deserializes HooksFile and HookEventsToml before discovering any handlers.
// Only the document root rejects extra fields. Other event names and extra handler fields are ignored.
const events = new Set([
  'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'PermissionRequest', 'PostToolUse',
  'PreCompact', 'PostCompact', 'SessionStart', 'SessionEnd', 'UserPromptSubmit',
  'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt',
]);

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const optionalString = value => value == null || typeof value === 'string';
const optionalCount = value => value == null || (Number.isSafeInteger(value) && value >= 0);

function tomlInputValue(value) {
  if (Array.isArray(value)) return value.every(tomlInputValue);
  if (object(value)) return Object.values(value).every(tomlInputValue);
  if (typeof value === 'number') {
    // JSON.parse cannot certify the original integer beyond the safe range.
    return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  }
  return typeof value === 'boolean' || typeof value === 'string';
}

function validHandler(handler) {
  if (!object(handler)) return false;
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
  return object(group) && optionalString(group.matcher) &&
    (group.hooks === undefined || (Array.isArray(group.hooks) && group.hooks.every(validHandler)));
}

export function validCodexHookFile(config) {
  if (!object(config) || !optionalString(config.description) ||
      Object.keys(config).some(key => key !== 'description' && key !== 'hooks')) return false;
  if (!Object.hasOwn(config, 'hooks')) return true;
  return object(config.hooks) && Object.entries(config.hooks).every(([event, groups]) =>
    !events.has(event) || (Array.isArray(groups) && groups.every(validGroup)));
}
