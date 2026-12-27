export function buildYouTubeCookieHeader(
  cookies: { name: string; value: string; expirationDate?: number }[],
  now = Date.now() / 1000,
): string {
  const values = new Map<string, string>();
  for (const cookie of cookies) {
    if (!/^[A-Za-z0-9_-]+$/.test(cookie.name) || !cookie.value || /[;\r\n\0]/.test(cookie.value))
      continue;
    if (cookie.expirationDate && cookie.expirationDate <= now) continue;
    values.set(cookie.name, cookie.value);
  }
  // YouTube.js signs web requests with SAPISID; a secure account cookie can supply it.
  if (!values.has('SAPISID')) {
    const secureSid = values.get('__Secure-3PAPISID') || values.get('__Secure-1PAPISID');
    if (secureSid) values.set('SAPISID', secureSid);
  }
  if (
    !values.has('SAPISID') ||
    !['SID', '__Secure-3PSID', '__Secure-1PSID'].some((name) => values.has(name))
  )
    return '';
  return [...values].map(([name, value]) => name + '=' + value).join('; ');
}
