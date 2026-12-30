import type { Meter } from '@opentelemetry/api';

export const HEARTBEAT_METRIC_NAME = 'service_heartbeat_unix_seconds';

export interface HeartbeatHandle {
  stop(): void;
}

/**
 * Registers the Signet liveness heartbeat gauge (`service_heartbeat_unix_seconds`)
 * reporting the current Unix timestamp in seconds.
 */
export function registerHeartbeat(meter: Meter): HeartbeatHandle {
  const gauge = meter.createObservableGauge(HEARTBEAT_METRIC_NAME, {
    description: 'Unix timestamp of the latest heartbeat from this service instance',
    unit: 's',
  });

  const callback = (result: { observe: (value: number) => void }) => {
    result.observe(Math.floor(Date.now() / 1000));
  };

  gauge.addCallback(callback);

  let stopped = false;
  return {
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      gauge.removeCallback(callback);
    },
  };
}
