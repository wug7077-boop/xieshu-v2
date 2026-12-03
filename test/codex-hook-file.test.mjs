import assert from 'node:assert/strict';
import test from 'node:test';
import { validCodexHookFile } from '../src/control/codex-hook-file.mjs';

const validConfig = config => validCodexHookFile(JSON.stringify(config));
const managed = [{hooks: [{type: 'command', command: 'echo hello', enabled: false}]}];
const document = stop => ({hooks: {UserPromptSubmit: managed, Stop: stop}});
const sibling = handler => document([{hooks: [handler]}]);

test('Codex validates known sibling events and ignores unknown event or handler fields', () => {
  assert.equal(validConfig({description: null, hooks: {UserPromptSubmit: managed, NewEvent: false}}), true);
  assert.equal(validConfig(document('invalid')), false);
  assert.equal(validConfig(document([{matcher: 3, hooks: []}])), false);
  assert.equal(validConfig(document([{hooks: null}])), false);
  assert.equal(validConfig({...document([]), disableAllHooks: true}), false);
  assert.equal(validConfig({hooks: null}), false);
});

test('Codex checks the supported handler variants, including nested MCP inputs', () => {
  for (const handler of [
    {type: 'prompt'}, {type: 'agent'}, {type: 'command', command: '', command_windows: 'cmd', timeout: 2},
    {type: 'mcp_tool', server: 's', tool: 't', input: {items: [false, 1, 2.5, {value: 'x'}]}},
  ]) assert.equal(validConfig(sibling(handler)), true);

  for (const handler of [
    {type: 'unknown'}, {type: 'command'}, {type: 'command', command: 'ok', async: null},
    {type: 'command', command: 'ok', additionalContextLimit: -1},
    {type: 'command', command: 'ok', commandWindows: null, command_windows: null},
    {type: 'mcp_tool', server: 's', tool: 't', input: {nested: [null]}},
  ]) assert.equal(validConfig(sibling(handler)), false);
});

const withStopHandler = fields => '{"hooks":{"Stop":[{"hooks":[{' + fields + '}]}]}}';

test('Codex uses the original JSON token for optional u64 fields', () => {
  for (const field of ['timeout', 'additionalContextLimit']) {
    const accepts = value => validCodexHookFile(withStopHandler('"type":"command","command":"s","' + field + '":' + value));
    for (const value of ['0', '-0', '1', '9007199254740993', '18446744073709551615', 'null']) {
      assert.equal(accepts(value), true, field + '=' + value);
    }
    for (const value of ['1.0', '1e0', '1.0000000000000001', '-1', '18446744073709551616']) {
      assert.equal(accepts(value), false, field + '=' + value);
    }
  }
  assert.equal(validCodexHookFile(withStopHandler('"type":"mcp_tool","server":"s","tool":"t","timeout":1e0')), false);
});

test('Codex preserves the numeric representation of free-form MCP input', () => {
  const accepts = value => validCodexHookFile(withStopHandler('"type":"mcp_tool","server":"s","tool":"t","input":{"x":' + value + '}'));
  for (const value of ['9223372036854775807', '-9223372036854775809', '18446744073709551616', '1e100', '1e999']) {
    assert.equal(accepts(value), true, value);
  }
  for (const value of ['9223372036854775808', '18446744073709551615']) {
    assert.equal(accepts(value), false, value);
  }
});

test('Codex rejects duplicate typed fields and permits repeats in ignored fields or free-form input maps', () => {
  assert.equal(validCodexHookFile('{"hooks":{},"hooks":{}}'), false);
  assert.equal(validCodexHookFile('{"hooks":{"Stop":[],"Stop":[]}}'), false);
  assert.equal(validCodexHookFile('{"hooks":{"Stop":[{"hooks":[],"hooks":[]}]}}'), false);
  assert.equal(validCodexHookFile(withStopHandler(String.raw`"type":"command","command":"x","c\u006fmmand":"y"`)), false);
  assert.equal(validCodexHookFile('{"hooks":{"extra":null,"extra":1}}'), true);
  const field = String.raw`"type":"command","command":"echo \"x\":","extra":1,"extra":2`;
  assert.equal(validCodexHookFile(withStopHandler(field)), true);
  assert.equal(validCodexHookFile(withStopHandler('"type":"mcp_tool","server":"s","tool":"t","input":{"x":null,"x":1}')), true);
});
