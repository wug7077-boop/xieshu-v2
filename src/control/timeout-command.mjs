import { constants } from 'node:os';

function duration(value) {
  return typeof value === 'string' && /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[smhd]?$/.test(value) &&
    Number.isFinite(Number.parseFloat(value));
}

function signal(value) {
  if (typeof value !== 'string' || !value) return false;
  if (/^\d+$/.test(value)) return Number(value) === 0 || Object.values(constants.signals).includes(Number(value));
  return Object.hasOwn(constants.signals, 'SIG' + value.toUpperCase().replace(/^SIG/, ''));
}

// For a verified system timeout, only the words after [OPTION]... DURATION
// form the child invocation. Unrecognized syntax cannot establish independence.
export function timeoutChildIndex(words, index) {
  while (typeof words[index] === 'string' && words[index].startsWith('-')) {
    const option = words[index++];
    if (option === '--') break;
    if (['--foreground', '--preserve-status', '--verbose'].includes(option) || /^-v+$/.test(option)) continue;
    const long = /^--(signal|kill-after)(?:=(.*))?$/.exec(option);
    const short = /^-v*([sk])(.*)$/.exec(option);
    if (!long && !short) return -1;
    const kind = long ? long[1] : short[1];
    const inline = long ? long[2] : short[2] || undefined;
    const argument = inline ?? words[index++];
    const valid = kind === 's' || kind === 'signal' ? signal(argument) : duration(argument);
    if (!valid) return -1;
  }
  return duration(words[index]) && index + 1 < words.length ? index + 1 : -1;
}
