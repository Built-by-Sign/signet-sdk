export {
  type TracingProviderConfig,
  type ResolvedTracingProviderConfig,
  createTracerProvider,
  createTracerProviderWithConfig,
} from './provider.js';
export {
  type IncomingHeadersLike,
  type HeaderSetterLike,
  type PlainHeadersRecord,
  type MutableHeadersLike,
  type AxiosBeforeRedirectOptionsLike,
  type AxiosBeforeRedirectResponseLike,
  type AxiosBeforeRedirectRequestLike,
  type AxiosBeforeRedirectFn,
  type AxiosRequestConfigLike,
  type AxiosTraceInterceptorOptions,
  extractTraceContext,
  injectTraceHeaders,
  createAxiosTraceInterceptor,
} from './propagation.js';
