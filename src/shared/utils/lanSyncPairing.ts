import { isPrivateLanIPv4 } from './privateLanIp.ts';

function parseLanAddress(value: string): string {
  const match = /^https:\/\/([0-9.]+):([1-9]\d{0,4})$/.exec(value);
  if (
    !match ||
    !isPrivateLanIPv4(match[1]) ||
    Number(match[2]) > 65535 ||
    match[1].split('.').some((part) => String(Number(part)) !== part)
  ) {
    throw new Error('Адрес должен быть адресом ПК в локальной сети.');
  }
  const address = new URL(value);
  return address.origin;
}

export function createLanPairingPayload(
  address: string,
  code: string,
  fingerprint: string,
): string {
  const safe = parseLanAddress(address);
  if (!/^[a-f0-9]{32}$/.test(code) || !/^[a-f0-9]{64}$/.test(fingerprint))
    throw new Error('Неверный код сопряжения.');
  return ['SM2', safe, code, fingerprint].join('|');
}
