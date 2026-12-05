export const DEFAULT_DELIVERY_ENGINE = 'v2';

export function validateDeliveryEngine(value) {
  if (value === undefined || value === '') return undefined;
  if (value === 'v1' || value === 'v2') return value;
  throw new Error(`不支持的交付引擎版本：${value}（仅支持 v1 或 v2）`);
}
