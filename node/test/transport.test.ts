import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildGRPCExporterOptions,
  parseEndpoint,
  resolveHeaders,
  resolveTLS,
} from '../src/otlp/transport.js';
import { tlsConfigFromFiles, tlsConfigFromPEM } from '../src/config.js';
import { createSelfSignedCertFixture, type SelfSignedCertFixture } from './helpers.js';

describe('otlp/transport', () => {
  let certFixture: SelfSignedCertFixture;

  beforeAll(() => {
    certFixture = createSelfSignedCertFixture();
  });

  afterAll(() => {
    certFixture.cleanup();
  });

  describe('parseEndpoint', () => {
    it('parses grpc, grpcs, http, and https endpoints', () => {
      expect(parseEndpoint('grpc://localhost:4317')).toEqual({
        host: 'localhost:4317',
        basePath: '',
        http: false,
        secure: false,
      });
      expect(parseEndpoint('grpcs://collector.internal:4317/')).toEqual({
        host: 'collector.internal:4317',
        basePath: '',
        http: false,
        secure: true,
      });
      expect(parseEndpoint('http://127.0.0.1:4318/otlp/')).toEqual({
        host: '127.0.0.1:4318',
        basePath: '/otlp',
        http: true,
        secure: false,
      });
      expect(parseEndpoint('https://otel.example.com/ingest')).toEqual({
        host: 'otel.example.com',
        basePath: '/ingest',
        http: true,
        secure: true,
      });
    });

    it('rejects invalid schemes, paths on gRPC, credentials, query, fragment, and bad ports', () => {
      const invalid = [
        '',
        'localhost:4317',
        'ftp://localhost:4317',
        'grpc://localhost:4317/v1/traces',
        'grpcs://user:pass@localhost:4317',
        'http://localhost:4318?foo=bar',
        'http://localhost:4318#frag',
        'http://localhost:',
        'http://localhost:0',
        'http://localhost:70000',
        'http://',
      ];
      for (const raw of invalid) {
        expect(() => parseEndpoint(raw), `expected "${raw}" to fail`).toThrow();
      }
    });
  });

  describe('resolveHeaders', () => {
    it('preserves undefined and allows explicit empty map', () => {
      expect(resolveHeaders(undefined)).toBeUndefined();
      expect(resolveHeaders({})).toEqual({});
    });

    it('normalizes header names to lowercase and copies values', () => {
      const input = { Authorization: 'Bearer tok-123', 'X-Tenant_Id.1': 'acme' };
      const resolved = resolveHeaders(input);
      expect(resolved).toEqual({
        authorization: 'Bearer tok-123',
        'x-tenant_id.1': 'acme',
      });
      input.Authorization = 'mutated';
      expect(resolved?.authorization).toBe('Bearer tok-123');
    });

    it('rejects invalid names, case-insensitive duplicates, and non-printable values without leaking secrets', () => {
      expect(() => resolveHeaders({ '': 'v' })).toThrow();
      expect(() => resolveHeaders({ 'bad header': 'v' })).toThrow();
      expect(() =>
        resolveHeaders({ Authorization: 'Bearer a', authorization: 'Bearer b' }),
      ).toThrow();

      const secret = 'Bearer super-secret\r\nInjected: 1';
      let errMessage = '';
      try {
        resolveHeaders({ Authorization: secret });
      } catch (err) {
        errMessage = err instanceof Error ? err.message : String(err);
      }
      expect(errMessage).toContain('printable ASCII');
      expect(errMessage).not.toContain('super-secret');
    });
  });

  describe('resolveTLS & tlsConfigFromFiles', () => {
    it('rejects TLS without endpoint or with plaintext scheme', () => {
      expect(() => resolveTLS(undefined, { ca: certFixture.certPem })).toThrow();
      expect(() =>
        resolveTLS('grpc://localhost:4317', { ca: certFixture.certPem }),
      ).toThrow();
      expect(() =>
        resolveTLS('http://localhost:4318', { ca: certFixture.certPem }),
      ).toThrow();
    });

    it('uses system CA by default for secure schemes, validates explicit CA, and clones config', () => {
      const defaultGrpcTls = resolveTLS('grpcs://localhost:4317', undefined);
      expect(defaultGrpcTls).toEqual({ minVersion: 'TLSv1.2' });

      const insecureHttpsTls = resolveTLS('https://localhost:4318', {
        rejectUnauthorized: false,
      });
      expect(insecureHttpsTls).toEqual({ minVersion: 'TLSv1.2', rejectUnauthorized: false });

      const defaultGrpcOpts = buildGRPCExporterOptions(
        parseEndpoint('grpcs://localhost:4317'),
        undefined,
        defaultGrpcTls,
      );
      expect(defaultGrpcOpts.credentials._isSecure()).toBe(true);

      const insecureGrpcOpts = buildGRPCExporterOptions(
        parseEndpoint('grpcs://localhost:4317'),
        undefined,
        { rejectUnauthorized: false },
      );
      expect(insecureGrpcOpts.credentials._isSecure()).toBe(true);

      // Explicit empty or invalid CA is still rejected
      expect(() => resolveTLS('https://localhost:4318', { ca: '' })).toThrow();
      expect(() =>
        resolveTLS('https://localhost:4318', { ca: certFixture.keyPem }),
      ).toThrow();

      const input = {
        ca: Buffer.from(certFixture.certPem),
        cert: Buffer.from(certFixture.certPem),
        key: Buffer.from(certFixture.keyPem),
        servername: 'collector.internal',
      };
      const cloned = resolveTLS('https://localhost:4318', input);
      expect(cloned).toBeDefined();
      expect(cloned).not.toBe(input);
      expect(cloned?.ca).not.toBe(input.ca);
      expect(cloned?.servername).toBe('collector.internal');

      // gRPC rejects servername (SNI override is unsupported by OTel gRPC exporter)
      expect(() => resolveTLS('grpcs://localhost:4317', input)).toThrow(/servername/);

      // gRPC supports minVersion via createFromSecureContext
      const grpcTls = resolveTLS('grpcs://localhost:4317', {
        ca: Buffer.from(certFixture.certPem),
        cert: Buffer.from(certFixture.certPem),
        key: Buffer.from(certFixture.keyPem),
        minVersion: 'TLSv1.3',
      });
      expect(grpcTls?.minVersion).toBe('TLSv1.3');
      const grpcOpts = buildGRPCExporterOptions(
        parseEndpoint('grpcs://localhost:4317'),
        { authorization: 'Bearer tok' },
        grpcTls,
      );
      expect(grpcOpts.credentials._isSecure()).toBe(true);
      expect(grpcOpts.metadata?.get('authorization')).toEqual(['Bearer tok']);
      expect(() =>
        buildGRPCExporterOptions(parseEndpoint('grpcs://localhost:4317'), undefined, input),
      ).toThrow(/servername/);
    });

    it('loads server CA and optional mTLS cert/key from files', () => {
      const serverTls = tlsConfigFromFiles(certFixture.certFile);
      expect(serverTls.ca).toBeInstanceOf(Buffer);
      expect(serverTls.cert).toBeUndefined();
      expect(serverTls.key).toBeUndefined();

      const mtls = tlsConfigFromFiles({
        caFile: certFixture.certFile,
        certFile: certFixture.certFile,
        keyFile: certFixture.keyFile,
      });
      expect(mtls.ca).toBeInstanceOf(Buffer);
      expect(mtls.cert).toBeInstanceOf(Buffer);
      expect(mtls.key).toBeInstanceOf(Buffer);

      expect(() => tlsConfigFromFiles('')).toThrow();
      expect(() => tlsConfigFromFiles(certFixture.certFile, certFixture.certFile)).toThrow();
      expect(() => tlsConfigFromFiles(certFixture.certFile, '', certFixture.keyFile)).toThrow();
      expect(() => tlsConfigFromFiles(certFixture.keyFile)).toThrow();
      expect(() => tlsConfigFromFiles(`${certFixture.certFile}.missing`)).toThrow();
    });

    it('loads server CA and optional mTLS cert/key from inline PEM or base64 via tlsConfigFromPEM', () => {
      const rawCert = certFixture.certPem.toString('utf8');
      const rawKey = certFixture.keyPem.toString('utf8');

      const serverTls = tlsConfigFromPEM(rawCert);
      expect(serverTls.ca).toBeInstanceOf(Buffer);
      expect(serverTls.cert).toBeUndefined();
      expect(serverTls.key).toBeUndefined();

      const escapedMtLs = tlsConfigFromPEM({
        ca: rawCert.replace(/\r?\n/g, '\\n'),
        cert: Buffer.from(rawCert, 'utf8').toString('base64'),
        key: Buffer.from(rawKey, 'utf8').toString('base64'),
      });
      expect(escapedMtLs.ca).toBeInstanceOf(Buffer);
      expect(escapedMtLs.cert).toBeInstanceOf(Buffer);
      expect(escapedMtLs.key).toBeInstanceOf(Buffer);

      expect(() => tlsConfigFromPEM('')).toThrow();
      expect(() => tlsConfigFromPEM(rawCert, rawCert)).toThrow();
      expect(() => tlsConfigFromPEM(rawCert, '', rawKey)).toThrow();
      expect(() => tlsConfigFromPEM(rawKey)).toThrow();
    });

    it('rejects PEM-framed corrupt CA inputs and accepts multi-certificate CA bundles', () => {
      const corruptPem = '-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----\n';
      expect(() => resolveTLS('https://localhost:4318', { ca: corruptPem })).toThrow();

      const corruptFile = join(certFixture.dir, 'corrupt-ca.pem');
      writeFileSync(corruptFile, corruptPem);
      expect(() => tlsConfigFromFiles(corruptFile)).toThrow();

      // Multi-certificate bundle where one block is corrupt must also fail
      const mixedBundle = `${certFixture.certPem.toString('utf8')}\n${corruptPem}`;
      expect(() => resolveTLS('https://localhost:4318', { ca: mixedBundle })).toThrow();

      // Valid multi-certificate CA bundle (2 certs) succeeds in both resolveTLS and tlsConfigFromFiles
      const secondCert = createSelfSignedCertFixture();
      try {
        const validBundle = `${certFixture.certPem.toString('utf8')}\n${secondCert.certPem.toString('utf8')}`;
        const resolved = resolveTLS('https://localhost:4318', { ca: validBundle });
        expect(resolved?.ca).toBe(validBundle);

        const bundleFile = join(certFixture.dir, 'bundle-ca.pem');
        writeFileSync(bundleFile, validBundle);
        const fromFile = tlsConfigFromFiles(bundleFile);
        expect(fromFile.ca).toBeInstanceOf(Buffer);
      } finally {
        secondCert.cleanup();
      }
    });
  });
});
