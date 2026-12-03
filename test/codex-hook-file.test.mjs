import assert from 'node:assert/strict';
import test from 'node:test';
import { validCodexHookFile } from '../src/control/codex-hook-file.mjs';

const managed = [{hooks: [{type: 'command', command: 'echo hello', enabled: false}]}];
const document = stop => ({hooks: {UserPromptSubmit: managed, Stop: stop}});
const sibling = handler => document([{hooks: [handler]}]);

test('Codex validates known sibling events and ignores unknown event or handler fields', () => {
  assert.equal(validCodexHookFile({description: null, hooks: {UserPromptSubmit: managed, NewEvent: false}}), true);
  assert.equal(validCodexHookFile(document('invalid')), false);
  assert.equal(validCodexHookFile(document([{matcher: 3, hooks: []}])), false);
  assert.equal(validCodexHookFile(document([{hooks: null}])), false);
  assert.equal(validCodexHookFile({...document([]), disableAllHooks: true}), false);
  assert.equal(validCodexHookFile({hooks: null}), false);
});

test('Codex checks the supported handler variants, including nested MCP inputs', () => {
  for (const handler of [
    {type: 'prompt'}, {type: 'agent'}, {type: 'command', command: '', command_windows: 'cmd', timeout: 2},
    {type: 'mcp_tool', server: 's', tool: 't', input: {items: [false, 1, 2.5, {value: 'x'}]}},
  ]) assert.equal(validCodexHookFile(sibling(handler)), true);

  for (const handler of [
    {type: 'unknown'}, {type: 'command'}, {type: 'command', command: 'ok', async: null},
    {type: 'command', command: 'ok', additionalContextLimit: -1},
    {type: 'command', command: 'ok', commandWindows: null, command_windows: null},
    {type: 'mcp_tool', server: 's', tool: 't', input: {nested: [null]}},
  ]) assert.equal(validCodexHookFile(sibling(handler)), false);
});
