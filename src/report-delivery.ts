import { setTimeout as sleep } from 'node:timers/promises';
import type { Store } from './store.js';

export function configureReportDelivery(store: Store, env = process.env) {
  const rawUrl = env.PERPETUAL_REPORT_WEBHOOK_URL;
  if (!rawUrl) return undefined;
  const endpoint = new URL(rawUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (!(endpoint.protocol === 'https:' || local && endpoint.protocol === 'http:') ||
    endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
    throw new Error('Report delivery requires HTTPS or loopback HTTP without embedded credentials');
  }
  const token = env.PERPETUAL_REPORT_WEBHOOK_TOKEN;
  return async (signal: AbortSignal): Promise<void> => {
    while (!signal.aborted) {
      const job = store.claimReportDelivery();
      if (!job) {
        await sleep(1_000, undefined, {signal});
        continue;
      }
      let delivered = false;
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          headers: {'Content-Type':'application/json', 'Idempotency-Key':job.deliveryKey,
            ...(token ? {Authorization:'Bearer ' + token} : {})},
          body: JSON.stringify({kind:'report.generated', sequence:job.sequence, report:JSON.parse(job.detail)}),
        });
        delivered = response.ok;
        void response.body?.cancel().catch(() => {});
      } catch {
        // An unacknowledged delivery keeps its idempotency key on retry.
      }
      store.settleReportDelivery(job.sequence, job.claimToken, delivered);
    }
  };
}
