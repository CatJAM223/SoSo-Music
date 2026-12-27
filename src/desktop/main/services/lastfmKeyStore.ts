import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function normalizeLastFmApiKey(value: unknown): string {
  if (typeof value !== 'string' || (value.trim() && !/^[a-f0-9]{32}$/i.test(value.trim())))
    throw new Error('Invalid Last.fm API key');
  return value.trim();
}

type Protection = (
  operation: 'lastfm:protect' | 'lastfm:unprotect',
  value: string,
) => Promise<string>;

/** Replacing the legacy file atomically avoids leaving a second plaintext copy. */
export class LastFmKeyStore {
  private filename: string;
  private directory: string;
  private protection: Protection | null;
  private writes = Promise.resolve();
  constructor(directory: string, protection: Protection | null) {
    if (process.platform === 'win32' && !protection) throw Error('Windows key protection required');
    this.directory = directory;
    this.protection = protection;
    this.filename = path.join(directory, 'lastfm-api-key.json');
  }
  async read(): Promise<string> {
    if (!fs.existsSync(this.filename)) return '';
    const stored = JSON.parse(fs.readFileSync(this.filename, 'utf8'));
    if ('dpapi' in stored) {
      if (!this.protection || typeof stored.dpapi !== 'string') throw Error('Invalid key storage');
      return normalizeLastFmApiKey(await this.protection('lastfm:unprotect', stored.dpapi));
    }
    const key = normalizeLastFmApiKey(stored.apiKey);
    return this.protection ? this.save(key) : key;
  }
  save(value: unknown): Promise<string> {
    const task = this.writes.then(() => this.write(value));
    this.writes = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  private async write(value: unknown): Promise<string> {
    const apiKey = normalizeLastFmApiKey(value);
    if (!apiKey) {
      fs.rmSync(this.filename, { force: true });
      return '';
    }
    const record = this.protection
      ? { dpapi: await this.protection('lastfm:protect', apiKey) }
      : { apiKey };
    fs.mkdirSync(this.directory, { recursive: true });
    const temporary = this.filename + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.filename);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return apiKey;
  }
}
