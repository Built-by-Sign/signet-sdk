export {
  DEFAULT_LATENCY_BUCKETS,
  type OpOptions,
  ObservableOp,
  createOp,
} from './op.js';
export {
  ATTR_APP_ERROR_CODE,
  type RecordAppErrorOptions,
  recordAppError,
  endSpan,
  withSpan,
} from './span.js';
