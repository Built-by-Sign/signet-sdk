import { describe, expect, it } from 'vitest';
import { SpanStatusCode } from '@opentelemetry/api';
import { MeterProvider, MetricReader, type CollectionResult } from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { createOp, withSpan } from '../src/observable/index.js';

class ManualMetricReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

describe('observable', () => {
  it('records full attributes on span and only whitelisted labels + status on metrics', async () => {
    const spanExporter = new InMemorySpanExporter();
    const tracerProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
    });
    const metricReader = new ManualMetricReader();
    const meterProvider = new MeterProvider({ readers: [metricReader] });

    const op = createOp(
      meterProvider.getMeter('test'),
      tracerProvider.getTracer('test'),
      'order_create',
      { metricLabels: ['region'] },
    );

    const okResult = await op.observe(
      'biz.order.create',
      { region: 'us-east', order_id: 'ord-999' },
      async () => 'created',
    );
    expect(okResult).toBe('created');

    await expect(
      op.observe('biz.order.create', { region: 'eu-west', order_id: 'ord-1000' }, async () => {
        throw new Error('insufficient balance');
      }),
    ).rejects.toThrow('insufficient balance');

    const spans = spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    expect(spans[0]!.attributes['order_id']).toBe('ord-999');
    expect(spans[0]!.attributes['region']).toBe('us-east');
    expect(spans[1]!.status.code).toBe(SpanStatusCode.ERROR);
    expect(spans[1]!.status.message).toBe('insufficient balance');

    const collected: CollectionResult = await metricReader.collect();
    const metrics = collected.resourceMetrics.scopeMetrics.flatMap((sm) => sm.metrics);
    const total = metrics.find((m) => m.descriptor.name === 'order_create_total');
    const latency = metrics.find((m) => m.descriptor.name === 'order_create_seconds');

    expect(total).toBeDefined();
    expect(latency).toBeDefined();

    for (const dp of total!.dataPoints) {
      expect(dp.attributes['order_id']).toBeUndefined();
      expect(['ok', 'error']).toContain(dp.attributes['status']);
      expect(['us-east', 'eu-west']).toContain(dp.attributes['region']);
    }

    await meterProvider.shutdown();
    await tracerProvider.shutdown();
  });

  it('withSpan records errors and ends spans automatically', async () => {
    const spanExporter = new InMemorySpanExporter();
    const tracerProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
    });
    const tracer = tracerProvider.getTracer('test');

    const value = await withSpan(tracer, 'ok.op', async (span) => {
      span.setAttribute('step', 1);
      return 42;
    });
    expect(value).toBe(42);

    await expect(
      withSpan(tracer, 'fail.op', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const spans = spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    expect(spans[0]!.name).toBe('ok.op');
    expect(spans[0]!.attributes['step']).toBe(1);
    expect(spans[1]!.name).toBe('fail.op');
    expect(spans[1]!.status.code).toBe(SpanStatusCode.ERROR);
    expect(spans[1]!.status.message).toBe('boom');

    await tracerProvider.shutdown();
  });
});
