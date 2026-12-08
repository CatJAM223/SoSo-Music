import accountDomains from './googleAccountDomains.json' with { type: 'json' };

const ACCOUNT_HOSTS = new Set(accountDomains.map((domain) => 'accounts.' + domain));
ACCOUNT_HOSTS.add('accounts.youtube.com');

const LOGIN_HOSTS = new Set([
  'www.youtube.com',
  'music.youtube.com',
  'accounts.youtube.com',
  ...ACCOUNT_HOSTS,
  'consent.youtube.com',
  'consent.google.com',
  'myaccount.google.com',
]);

export function isYouTubeLoginAccountHost(host: string): boolean {
  return ACCOUNT_HOSTS.has(host);
}

/** Google finishes sign-in through accounts.youtube.com/accounts/SetSID. */
export function allowedYouTubeLoginUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      LOGIN_HOSTS.has(url.hostname)
    );
  } catch {
    return false;
  }
}

/** Login URLs can contain credentials and challenge tokens; diagnostics record only the host. */
export function youtubeLoginHost(value: string): string {
  try {
    return new URL(value).hostname;
  } catch {
    return 'invalid-url';
  }
}
