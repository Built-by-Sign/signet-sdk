import {
  monitorEventLoopDelay,
  performance,
  type EventLoopUtilization,
} from 'node:perf_hooks';
import type { Meter } from '@opentelemetry/api';

export interface RuntimeCollectorHandle {
  stop(): void;
}

/**
 * Registers Node.js runtime observable gauges on the given Meter:
 * - process.runtime.nodejs.mem.heap_used (By)
 * - process.runtime.nodejs.mem.heap_total (By)
 * - process.runtime.nodejs.mem.rss (By)
 * - process.runtime.nodejs.mem.external (By)
 * - process.runtime.nodejs.eventloop.delay.p99 (s)
 * - process.runtime.nodejs.eventloop.utilization (1)
 *
 * Call `handle.stop()` during shutdown to disable the event-loop delay monitor.
 */
export function registerRuntimeMetrics(meter: Meter): RuntimeCollectorHandle {
  const heapUsed = meter.createObservableGauge('process.runtime.nodejs.mem.heap_used', {
    description: 'Bytes of used V8 heap memory',
    unit: 'By',
  });
  const heapTotal = meter.createObservableGauge('process.runtime.nodejs.mem.heap_total', {
    description: 'Total bytes of allocated V8 heap memory',
    unit: 'By',
  });
  const rss = meter.createObservableGauge('process.runtime.nodejs.mem.rss', {
    description: 'Resident Set Size memory of the Node.js process',
    unit: 'By',
  });
  const external = meter.createObservableGauge('process.runtime.nodejs.mem.external', {
    description: 'Bytes of memory used by C++ objects bound to JavaScript objects',
    unit: 'By',
  });
  const eventLoopDelayP99 = meter.createObservableGauge(
    'process.runtime.nodejs.eventloop.delay.p99',
    {
      description: 'Event loop delay 99th percentile in seconds',
      unit: 's',
    },
  );
  const eventLoopUtilization = meter.createObservableGauge(
    'process.runtime.nodejs.eventloop.utilization',
    {
      description: 'Event loop utilization ratio in [0, 1]',
      unit: '1',
    },
  );

  const delayMonitor = monitorEventLoopDelay({ resolution: 20 });
  delayMonitor.enable();
  let lastElu: EventLoopUtilization = performance.eventLoopUtilization();

  const callback = (result: {
    observe: (instrument: typeof heapUsed, value: number) => void;
  }) => {
    const mem = process.memoryUsage();
    result.observe(heapUsed, mem.heapUsed);
    result.observe(heapTotal, mem.heapTotal);
    result.observe(rss, mem.rss);
    result.observe(external, mem.external);

    const p99Ns = delayMonitor.percentile(99);
    const p99Sec = Number.isFinite(p99Ns) && p99Ns >= 0 ? p99Ns / 1e9 : 0;
    result.observe(eventLoopDelayP99, p99Sec);
    delayMonitor.reset();

    const currentElu = performance.eventLoopUtilization();
    const deltaElu = performance.eventLoopUtilization(currentElu, lastElu);
    lastElu = currentElu;
    result.observe(
      eventLoopUtilization,
      Number.isFinite(deltaElu.utilization) ? deltaElu.utilization : 0,
    );
  };

  meter.addBatchObservableCallback(callback, [
    heapUsed,
    heapTotal,
    rss,
    external,
    eventLoopDelayP99,
    eventLoopUtilization,
  ]);

  let stopped = false;
  return {
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      meter.removeBatchObservableCallback(callback, [
        heapUsed,
        heapTotal,
        rss,
        external,
        eventLoopDelayP99,
        eventLoopUtilization,
      ]);
      delayMonitor.disable();
    },
  };
}
