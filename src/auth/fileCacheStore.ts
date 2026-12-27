import { readFile } from 'fs/promises';
import writeFile from 'write-file-atomic';
import type { CacheStore } from '@whiskeysockets/baileys';

type Entry = { value: unknown; expiresAt: number };

/** A small key-value cache kept in one JSON file, so its entries survive restarts. Values must be JSON-safe. */
export class FileCacheStore implements CacheStore {
  private entries: Promise<Map<string, Entry>>;

  constructor(private readonly path: string, private readonly ttlMs: number) {
    this.entries = readFile(path, 'utf-8')
      .then(json => new Map(Object.entries(JSON.parse(json) as Record<string, Entry>)))
      .catch(() => new Map());
  }

  async get<T>(key: string): Promise<T> {
    const entry = (await this.entries).get(key);
    return (entry && entry.expiresAt > Date.now() ? entry.value : undefined) as T;
  }

  async set<T>(key: string, value: T): Promise<void> {
    (await this.entries).set(key, { value, expiresAt: Date.now() + this.ttlMs });
    await this.save();
  }

  async del(key: string): Promise<void> {
    if ((await this.entries).delete(key)) await this.save();
  }

  async flushAll(): Promise<void> {
    (await this.entries).clear();
    await this.save();
  }

  private async save(): Promise<void> {
    const entries = await this.entries;
    for (const [key, entry] of entries) if (entry.expiresAt <= Date.now()) entries.delete(key);
    await writeFile(this.path, JSON.stringify(Object.fromEntries(entries)), 'utf-8');
  }
}
