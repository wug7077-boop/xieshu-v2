import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 执行时机按发生顺序排列。provider 只引用表中的时机，页面按它分组。
export const timings = Object.freeze({
  commit: '提交前',
  submit: '交卷前',
  publish: '候选推送前',
  merge: '合并前',
});

// 状态、判定和用例结论的统一用语；CLI 输出与页面共用同一份。
export const vocabulary = Object.freeze({
  status: Object.freeze({
    healthy: 'Verified · 已验证生效',
    pending: 'Pending · 待验证',
    uninstalled: 'Not installed · 未安装',
    disabled: 'Disabled · 已禁用',
    invalid: 'Invalid · 配置失效',
    unavailable: 'Unavailable · 不可用',
    unknown: 'Unknown · 未知',
    error: 'Probe error · 探针故障',
  }),
  catalog: Object.freeze({ready: 'Ready · 可诊断', pending: 'Pending · 待接入', unavailable: 'Unavailable · 不可用'}),
  verdict: Object.freeze({
    passed: 'Passed · 符合预期',
    failed: 'Failed · 不符合预期',
    error: 'Error · 冒烟故障',
    unsupported: 'Unsupported · 不支持冒烟',
  }),
  outcome: Object.freeze({
    'as-expected': 'As expected · 符合预期',
    unexpected: 'Unexpected · 不符合预期',
    'probe-failed': 'Probe failed · 探针故障',
  }),
  expected: Object.freeze({hit: 'Hit · 命中并阻断', miss: 'Allow · 放行', warn: 'Warn and allow · 提示并放行', unknown: 'Unknown · 未知'}),
});

const ID = /^[a-z0-9][a-z0-9-]{1,63}$/;
const text = value => typeof value === 'string' && value.trim().length > 0 && value.trim() === value;
// 多个时机中取最需处理的一个，已验证生效不抵消其他时机的未安装、失效或未知。
const severity = ['error', 'unknown', 'invalid', 'unavailable', 'uninstalled', 'disabled', 'pending', 'healthy'];
export const worstStatus = (...statuses) => statuses.toSorted((a, b) => severity.indexOf(a) - severity.indexOf(b))[0];
// 总健康状态不含按本单配置关闭的门禁（探针以 inactive 标明）：未启用严格白名单的工单不因此降级。
export function overallStatus(results) {
  return worstStatus(...Object.values(results).filter(row => !row.inactive).map(row => row.status)) ?? 'unavailable';
}

function validateGate(gate) {
  if (!gate || !ID.test(gate.id ?? '')) throw new TypeError('门禁 ID 须为小写字母、数字和连字符');
  if (!text(gate.name) || !gate.name.includes(' · ')) throw new TypeError('门禁名称须写作「英文 · 中文」');
  if (!text(gate.purpose)) throw new TypeError('缺少门禁作用说明');
  if (!Array.isArray(gate.timings) || !gate.timings.length) throw new TypeError('门禁须声明至少一个执行时机');
  const seen = new Set();
  for (const use of gate.timings) {
    if (!use || !Object.hasOwn(timings, use.at) || seen.has(use.at) || !text(use.effect) || !text(use.records)) {
      throw new TypeError('执行时机须引用时机表，并提供命中后果和记录落点');
    }
    seen.add(use.at);
  }
  for (const name of ['health', 'smoke']) {
    if (gate[name] !== undefined && typeof gate[name] !== 'function') throw new TypeError(name + ' 须为函数');
  }
  return gate;
}

/**
 * 声明一个门禁。health(context) 只读核对已登记项目的工作树，context 由控制端提供登记、工作树与命令读取器。
 * 探针的返回值不得超出 vocabulary；按本单配置关闭的门禁报 disabled 并另给 inactive: true，不计入总健康状态。
 * smoke({standIns}) 在隔离夹具中执行，standIns 是只含替身脚本的目录。
 */
export function defineGate(declaration) {
  const gate = validateGate(declaration);
  return Object.freeze({
    ...gate,
    timings: Object.freeze(gate.timings.map(use => Object.freeze({at: use.at, effect: use.effect, records: use.records}))),
  });
}

// 可信控制端可用该变量追加 provider 目录；浏览器请求不能提供路径。
export function providerDirectories(value = process.env.XIESHU_GATE_PROVIDER_DIRS) {
  return value ? value.split(path.delimiter).filter(Boolean) : [];
}

/** 内置目录与追加目录按文件名顺序加载。加载失败的条目留在目录中并标记不可用。 */
export async function loadGateProviders(directories = providerDirectories()) {
  const gates = [];
  for (const directory of [fileURLToPath(new URL('./', import.meta.url)), ...directories]) {
    const id = name => name.slice(0, -path.extname(name).length);
    let names;
    try { names = (await readdir(directory)).filter(name => name.endsWith('.mjs') && name !== 'index.mjs').sort(); }
    catch (error) {
      gates.push({id: path.basename(directory), name: path.basename(directory), purpose: '', timings: [], status: 'unavailable',
        reason: 'provider 目录无法读取：' + error.code, source: directory});
      continue;
    }
    for (const name of names) {
      const source = path.join(directory, name);
      const refuse = reason => gates.push({id: id(name), name: id(name), purpose: '', timings: [],
        status: 'unavailable', reason, source});
      try {
        const declaration = (await import(pathToFileURL(source).href)).default;
        if (declaration?.id !== id(name)) throw new TypeError('provider 声明 id 应与文件名一致');
        const gate = validateGate(declaration);
        if (gates.some(other => other.id === gate.id)) throw new TypeError('门禁 ID 与已加载的条目重复');
        gates.push({...gate, source, status: gate.health || gate.smoke ? 'ready' : 'pending', reason: null});
      } catch (error) {
        refuse('provider 加载失败：' + error.message);
      }
    }
  }
  return gates;
}

/** 目录项只含声明与能力，不暴露实现函数和本地路径。 */
export function gateCatalogEntry({health, smoke, source, ...gate}) {
  return {...gate, capabilities: {health: typeof health === 'function', smoke: typeof smoke === 'function'},
    timings: gate.timings.map(use => ({...use, label: timings[use.at]}))};
}
