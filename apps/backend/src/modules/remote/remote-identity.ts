/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.34
 * The per-origin Ed25519 key identifies an installation independently of a
 * short-lived approval or rotating bearer. It never authorizes an action on its own.
 */
import { BadRequestException, ConflictException, UnauthorizedException } from '@nestjs/common';
import { createPublicKey, verify } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { Lease, RemoteTransaction } from './remote.store';

export interface DeviceProof {
  key: string;
  signature: string;
}

export function enrollmentKey(value?: string | string[]): string | undefined {
  if (value === undefined) return;
  if (
    typeof value !== 'string' ||
    !/^[\w-]{43}$/.test(value) ||
    Buffer.from(value, 'base64url').toString('base64url') !== value
  )
    throw new BadRequestException('Invalid device identity');
  return value;
}

export function deviceProof(headers: IncomingHttpHeaders): DeviceProof | undefined {
  const key = headers['x-chamber-identity'];
  const signature = headers['x-chamber-proof'];
  if (key === undefined && signature === undefined) return;
  if (typeof key !== 'string' || typeof signature !== 'string') throw invalidProof();
  return { key, signature };
}

function invalidProof() {
  return new UnauthorizedException('Invalid device proof');
}

/** Compact JSON arrays avoid ambiguous concatenation. Never log the signed input. */
function verifyProof({ key, signature }: DeviceProof, fields: string[]) {
  if (!/^[\w-]{43}$/.test(key) || !/^[\w-]{86}$/.test(signature)) throw invalidProof();
  const bytes = Buffer.from(signature, 'base64url');
  if (
    bytes.toString('base64url') !== signature ||
    Buffer.from(key, 'base64url').toString('base64url') !== key
  )
    throw invalidProof();
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' });
  if (!verify(null, Buffer.from(JSON.stringify(fields)), publicKey, bytes)) throw invalidProof();
}

export function verifyClaim(
  proof: DeviceProof | undefined,
  expected: string | null,
  deviceCode: string,
  approvalId: string,
  token: string,
) {
  if (!proof && !expected) return;
  if (!proof || proof.key !== expected) throw invalidProof();
  verifyProof(proof, ['chamber.remote.claim.v1', deviceCode, approvalId, token]);
}

/** Map the partial unique index conflict to a domain error, including concurrent legacy enrollments. */
export async function pinIdentity(tx: RemoteTransaction, endpointId: string, key: string) {
  try {
    const rows = await tx.rows(
      'UPDATE remote_endpoints SET identity_key=$2 WHERE id=$1 AND identity_key IS NULL AND revoked_at IS NULL RETURNING id',
      [endpointId, key],
    );
    if (!rows.length) throw invalidProof();
  } catch (error) {
    if ((error as { constraint?: string }).constraint === 'uq_remote_owner_identity')
      throw new ConflictException('Device already registered');
    throw error;
  }
}

/** Called under the endpoint lock after credential validation. An update can enroll an
 * existing credential once. Only an approved recovery can change the registered key. */
export async function enrollOnHello(
  tx: RemoteTransaction,
  lease: Lease,
  token: string,
  proof: DeviceProof,
) {
  verifyProof(proof, ['chamber.remote.identity.v1', lease.endpointId, token]);
  const [endpoint] = await tx.rows<{ identity_key: string | null }>(
    'SELECT identity_key FROM remote_endpoints WHERE id=$1',
    [lease.endpointId],
  );
  if (endpoint.identity_key === null) await pinIdentity(tx, lease.endpointId, proof.key);
  else if (endpoint.identity_key !== proof.key) throw invalidProof();
}
