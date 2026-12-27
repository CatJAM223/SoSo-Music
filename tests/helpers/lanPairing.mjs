import { createLanPairingPayload } from '../../src/shared/utils/lanSyncPairing.ts';

// Simulate the receiving client when checking a decoded desktop QR code.
export function parseLanPairingPayload(value) {
  const [version, address, code, fingerprint] = value.split('|');
  if (version !== 'SM2' || createLanPairingPayload(address, code, fingerprint) !== value)
    throw new Error('Invalid SM2 pairing payload');
  return { address, code, fingerprint };
}
