import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'otlp/index': 'src/otlp/index.ts',
    'tracing/index': 'src/tracing/index.ts',
    'metrics/index': 'src/metrics/index.ts',
    'logging/index': 'src/logging/index.ts',
    'runtime/index': 'src/runtime/index.ts',
    'health/index': 'src/health/index.ts',
    'observable/index': 'src/observable/index.ts',
    'contrib/express/index': 'src/contrib/express/index.ts',
    'contrib/nestjs/index': 'src/contrib/nestjs/index.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: true,
  treeshake: true,
  target: 'node22',
});
