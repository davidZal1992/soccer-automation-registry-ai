// Client for TeamsBuilder's bot service API (/api/bot-link/**).
// TeamsBuilder runs on Render's free tier and may be asleep: every call has a timeout,
// and callers on the registration path must treat failures as "not available now".

export interface TbPlayer {
  id: number;
  name: string;
  position: string;
  rating: number;
  whatsappId?: string | null;
  aliases: string[];
  needsReview: boolean;
}

/** The rest of the code relies on aliases being a list. */
export function withAliases(player: TbPlayer): TbPlayer {
  return { ...player, aliases: player.aliases ?? [] };
}

export interface TbTeam {
  teamId: number;
  players: TbPlayer[];
  averageRating: number;
  shirtColor?: string | null;
}

export interface TbTeamsResponse {
  teams: TbTeam[];
}

export class TeamsBuilderError extends Error {
  constructor(
    message: string,
    readonly status: number | null, // null = network error / timeout / unusable answer
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'TeamsBuilderError';
  }

  /** Worth retrying: network failure, timeout, cold start (502/503/504) or 5xx. */
  get retryable(): boolean {
    return this.status === null || this.status >= 500;
  }
}

export interface TeamsBuilderClientOptions {
  baseUrl: string; // e.g. https://teamsbuilder-app.onrender.com
  serviceKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class TeamsBuilderClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: TeamsBuilderClientOptions) {
    if (!opts.baseUrl || !opts.serviceKey) throw new Error('TeamsBuilder baseUrl and serviceKey are required');
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async listPlayers(): Promise<TbPlayer[]> {
    const players = await this.request<TbPlayer[]>('GET', '/players');
    if (!Array.isArray(players)) throw new TeamsBuilderError('Unexpected response: no player list', null);
    return players.map(withAliases);
  }

  async findByWhatsappId(whatsappId: string): Promise<TbPlayer | null> {
    try {
      return await this.request('GET', `/players/by-whatsapp/${encodeURIComponent(whatsappId)}`);
    } catch (e) {
      if (e instanceof TeamsBuilderError && e.status === 404) return null;
      throw e;
    }
  }

  link(playerId: number, whatsappId: string, alias?: string): Promise<TbPlayer> {
    return this.request('POST', `/players/${playerId}/link`, { whatsappId, alias });
  }

  addAlias(playerId: number, alias: string): Promise<TbPlayer> {
    return this.request('POST', `/players/${playerId}/aliases`, { alias });
  }

  createPending(name: string, whatsappId?: string): Promise<TbPlayer> {
    return this.request('POST', '/players/pending', { name, whatsappId });
  }

  getByIds(playerIds: number[]): Promise<{ players: TbPlayer[]; missingIds: number[] }> {
    return this.request('POST', '/players/by-ids', { playerIds });
  }

  async generateTeams(playerIds: number[], numberOfTeams: number): Promise<TbTeamsResponse> {
    const response = await this.request<TbTeamsResponse>('POST', '/teams/generate', { playerIds, numberOfTeams });
    if (!Array.isArray(response?.teams)) throw new TeamsBuilderError('Unexpected response: no teams', null);
    return response;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/bot-link${path}`, {
        method,
        headers: { 'X-Bot-Key': this.opts.serviceKey, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new TeamsBuilderError(`TeamsBuilder unreachable: ${(e as Error).message}`, null);
    }
    const text = await res.text();
    let json: unknown = undefined;
    let notJson = false;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      notJson = true; // e.g. Render's cold-start page
    }
    if (!res.ok) {
      const errBody = json && typeof json === 'object' ? (json as Record<string, unknown>) : {};
      throw new TeamsBuilderError(String(errBody.error ?? `HTTP ${res.status}`), res.status, errBody);
    }
    if (notJson) throw new TeamsBuilderError('TeamsBuilder did not answer with JSON', null);
    return json as T;
  }
}

/** Retry retryable failures with exponential backoff (cold starts take ~30-60s on Render). */
export async function withRetry<T>(
  fn: () => Promise<T>,
  { attempts = 4, baseDelayMs = 5_000, sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms)) } = {},
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      const retryable = !(e instanceof TeamsBuilderError) || e.retryable;
      if (!retryable || i === attempts - 1) break;
      await sleep(baseDelayMs * 2 ** i);
    }
  }
  throw lastError;
}
