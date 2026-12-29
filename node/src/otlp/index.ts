export {
  type Endpoint,
  type TLSConfig,
  parseEndpoint,
  cloneTLSConfig,
  resolveTLS,
  resolveHeaders,
  buildHTTPExporterOptions,
  buildGRPCExporterOptions,
} from './transport.js';
