import test from 'node:test';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { createLanPairingPayload } from '../src/shared/utils/lanSyncPairing.ts';
import { parseLanPairingPayload } from './helpers/lanPairing.mjs';

const address = 'https://192.168.1.25:43210';
const code = '0123456789abcdef'.repeat(2);
const fingerprint = 'fedcba9876543210'.repeat(4);
test('SM2 QR round trips HTTPS, a session token and the SHA-256 certificate pin', () => {
  const payload = createLanPairingPayload(address, code, fingerprint);
  const symbol = QRCode.create(payload, { errorCorrectionLevel: 'H' });
  const scale = 8;
  const size = (symbol.modules.size + 8) * scale;
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const row = Math.floor(y / scale) - 4;
      const col = Math.floor(x / scale) - 4;
      const dark =
        row >= 0 &&
        col >= 0 &&
        row < symbol.modules.size &&
        col < symbol.modules.size &&
        symbol.modules.get(row, col);
      const offset = (y * size + x) * 4;
      pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = dark ? 0 : 255;
      pixels[offset + 3] = 255;
    }
  }
  const decoded = jsQR(pixels, size, size);
  assert.ok(decoded);
  assert.deepEqual(parseLanPairingPayload(decoded.data), { address, code, fingerprint });
});

test('Secure pairing rejects downgrade, non-private addresses, missing pins and malformed invitations', () => {
  for (const invalid of [
    'http://192.168.1.25:43210',
    'https://8.8.8.8:8080',
    'https://10.0.0.1:8080/path',
    'https://10.0.0.1:8080?x',
    'https://192.168.0.256:1234',
    'https://010.0.0.1:8080',
    'https://10.0.0.1:65536',
  ]) {
    assert.throws(() => createLanPairingPayload(invalid, code, fingerprint));
  }
  assert.throws(() => createLanPairingPayload(address, '12345678', fingerprint));
  assert.throws(() => createLanPairingPayload(address, code, ''));
  assert.throws(() =>
    parseLanPairingPayload(createLanPairingPayload(address, code, fingerprint) + '|extra'),
  );
  assert.throws(() => parseLanPairingPayload('SM1|192.168.1.25|43210|12345678'));
});

test('Legacy unencrypted pairing links are rejected', () => {
  const legacy = 'sosomusic://pair?address=http%3A%2F%2F192.168.1.25%3A43210&code=12345678';
  assert.throws(() => parseLanPairingPayload(legacy));
});
