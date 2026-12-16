import { createDeliveryCatalog } from './deliveries.mjs';
import { combineDeliverySources } from './delivery-sources.mjs';
import { createLiveDeliverySource } from './live-deliveries.mjs';

export function mountDeliveryRecords(ctx, { repository, signoffRoot, statePath }) {
  const archive = createDeliveryCatalog({ repository, signoffRoot, statePath });
  const live = createLiveDeliverySource({ repository, signoffRoot, statePath });
  ctx.effect(() => () => live.close());

  const records = combineDeliverySources(archive, live);
  ctx.provide('deliveryRecords', records);
  return records;
}
