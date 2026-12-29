import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface SelfSignedCertFixture {
  dir: string;
  certFile: string;
  keyFile: string;
  certPem: Buffer;
  keyPem: Buffer;
  cleanup: () => void;
}

export function createSelfSignedCertFixture(): SelfSignedCertFixture {
  const dir = mkdtempSync(join(tmpdir(), 'signet-sdk-cert-'));
  const certFile = join(dir, 'cert.pem');
  const keyFile = join(dir, 'key.pem');

  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyFile,
      '-out',
      certFile,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=localhost',
    ],
    { stdio: 'ignore' },
  );

  return {
    dir,
    certFile,
    keyFile,
    certPem: readFileSync(certFile),
    keyPem: readFileSync(keyFile),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
