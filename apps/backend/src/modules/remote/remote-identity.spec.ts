/** RH-25. Header negotiation, request binding and rejection of incomplete proofs. */
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { generateKeyPairSync, sign } from 'node:crypto';
import { deviceProof, enrollmentKey, verifyClaim } from './remote-identity';

describe('remote device identity', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ format: 'jwk' }).x!;
  const signature = sign(
    null,
    Buffer.from(JSON.stringify(['chamber.remote.claim.v1', 'code', 'approval', 'token'])),
    privateKey,
  ).toString('base64url');
  const proof = deviceProof({ 'x-chamber-identity': key, 'x-chamber-proof': signature });

  it('keeps legacy headers optional but never accepts partial proofs', () => {
    expect(enrollmentKey()).toBeUndefined();
    expect(deviceProof({})).toBeUndefined();
    verifyClaim(undefined, null, 'code', 'approval', 'token');
    for (const value of [[key], key + '=', '', 'A'.repeat(42) + 'B']) {
      expect(() => enrollmentKey(value)).toThrow(BadRequestException);
    }
    expect(() => deviceProof({ 'x-chamber-identity': key })).toThrow(UnauthorizedException);
    expect(() => deviceProof({ 'x-chamber-proof': signature })).toThrow(UnauthorizedException);
    expect(() =>
      deviceProof({ 'x-chamber-proof': [signature], 'x-chamber-identity': key }),
    ).toThrow(UnauthorizedException);
  });

  it('binds the approved identity, secret, approval and credential together', () => {
    verifyClaim(proof, enrollmentKey(key)!, 'code', 'approval', 'token');
    for (const args of [
      [undefined, key, 'code', 'approval', 'token'],
      [proof, null, 'code', 'approval', 'token'],
      [proof, key, 'code2', 'approval', 'token'],
      [proof, key, 'code', 'approval2', 'token'],
      [proof, key, 'code', 'approval', 'token2'],
      [{ key, signature: signature + '=' }, key, 'code', 'approval', 'token'],
      [{ key, signature: 'A'.repeat(85) + 'B' }, key, 'code', 'approval', 'token'],
    ] as Parameters<typeof verifyClaim>[]) {
      expect(() => verifyClaim(...args)).toThrow(UnauthorizedException);
    }
  });
});
