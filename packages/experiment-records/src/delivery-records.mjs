import { createDeliveryCatalog } from './deliveries.mjs';
import { combineDeliverySources } from './delivery-sources.mjs';
import { createLiveDeliverySource } from './live-deliveries.mjs';

export function mountDeliveryRecords(ctx, { repository, signoffRoot, temporalAddress }) {
  const archive = createDeliveryCatalog({ repository, signoffRoot });
  const live = temporalAddress ? createLiveDeliverySource({ address: temporalAddress }) : null;
  if (live) ctx.effect(() => () => live.close());

  const records = combineDeliverySources(archive, live);
  ctx.provide('deliveryRecords', records);
  return records;
}
