import type {
  AdminOverview,
  BallEvent,
  ChatMessage,
  ClimateDatasetResponse,
  ClimateObjectsResponse,
  ClimateStatusResponse,
  LeaderboardEntry,
  MatchDetail,
  PredictionBucket,
  PredictionRecord,
  User,
  UserStats,
} from '../types';

const OFFLINE_MATCH_CACHE_KEY = 'krikbuzz_offline_match_demo';

export class ApiError extends Error {
  status: number;
  retryAfterSeconds?: number;

  constructor(message: string, status: number, retryAfterSeconds?: number) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function request<T>(
  path: string,
  options: RequestInit & { token?: string | null } = {}
): Promise<T> {
  const { token, headers, ...rest } = options;
  const reqHeaders = new Headers(headers);
  if (rest.body && !reqHeaders.has('Content-Type')) {
    reqHeaders.set('Content-Type', 'application/json');
  }
  if (token) {
    reqHeaders.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(path, { ...rest, headers: reqHeaders });
  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const errMsg =
      typeof data?.error === 'string'
        ? data.error
        : `Request failed with status ${res.status}`;
    throw new ApiError(errMsg, res.status, data?.retry_after_seconds);
  }
  return data as T;
}

export function cacheOfflineMatch(match: MatchDetail) {
  try {
    localStorage.setItem(OFFLINE_MATCH_CACHE_KEY, JSON.stringify({ match, savedAt: Date.now() }));
  } catch {
    // ignore storage quota errors
  }
}

export function readOfflineMatch(): { match: MatchDetail; savedAt: number } | null {
  try {
    const raw = localStorage.getItem(OFFLINE_MATCH_CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as { match: MatchDetail; savedAt: number };
  } catch {
    return null;
  }
}

export const api = {
  health: () => request<{ status: string }>('/api/health'),

  adminStatus: () =>
    request<{ hasAdmin: boolean; envConfigured: boolean }>('/api/auth/admin-status'),


  signup: (body: { name: string; email: string; password: string }) =>
    request<{ token: string; user: User }>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  login: (body: { email: string; password: string }) =>
    request<{ token: string; user: User }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  me: (token: string) => request<{ user: User; stats: UserStats }>('/api/auth/me', { token }),

  listMatches: () => request<{ matches: MatchDetail[] }>('/api/matches'),

  getMatch: async (id: string) => {
    const match = await request<MatchDetail>(`/api/matches/${encodeURIComponent(id)}`);
    if (id === 'demo') cacheOfflineMatch(match);
    return match;
  },

  getBalls: (id: string, since = 0) =>
    request<{ balls: BallEvent[] }>(`/api/matches/${encodeURIComponent(id)}/balls?since=${since}`),

  getPredictions: (id: string, token: string) =>
    request<{
      predictions: PredictionRecord[];
      cycle_number: number;
      current_innings: number;
      current_over: number;
      next_open_over: number | null;
      balls_remaining_in_over: number;
      match_status: string;
    }>(`/api/matches/${encodeURIComponent(id)}/predictions`, { token }),

  submitPrediction: (
    id: string,
    token: string,
    body: { innings: number; over: number; bucket: PredictionBucket }
  ) =>
    request<{ prediction: PredictionRecord }>(
      `/api/matches/${encodeURIComponent(id)}/predictions`,
      {
        method: 'POST',
        token,
        body: JSON.stringify(body),
      }
    ),

  getLeaderboard: (id: string) =>
    request<{ leaderboard: LeaderboardEntry[] }>(
      `/api/matches/${encodeURIComponent(id)}/leaderboard`
    ),

  getChat: (id: string, limit = 50) =>
    request<{ messages: ChatMessage[] }>(
      `/api/matches/${encodeURIComponent(id)}/chat?limit=${limit}`
    ),

  sendChat: (id: string, token: string, text: string) =>
    request<{ message: ChatMessage }>(`/api/matches/${encodeURIComponent(id)}/chat`, {
      method: 'POST',
      token,
      body: JSON.stringify({ text }),
    }),

  askMatch: (id: string, question: string) =>
    request<{
      answer: string;
      grounded: boolean;
      intent: string;
      source: string;
      facts?: Record<string, unknown>;
    }>(`/api/matches/${encodeURIComponent(id)}/ask`, {
      method: 'POST',
      body: JSON.stringify({ question }),
    }),

  getAdminOverview: (id: string, token: string) =>
    request<AdminOverview>(`/api/matches/${encodeURIComponent(id)}/admin`, { token }),

  simulate: (
    id: string,
    token: string,
    action: 'step' | 'start' | 'pause' | 'resume' | 'reset_cycle' = 'step'
  ) =>
    request<{
      simulated?: boolean;
      ball?: BallEvent | null;
      match: MatchDetail;
      status: AdminOverview['simulator'];
    }>(`/api/matches/${encodeURIComponent(id)}/simulate`, {
      method: 'POST',
      token,
      body: JSON.stringify({ action }),
    }),

  getClimateStatus: (refresh = false) =>
    request<ClimateStatusResponse>(`/api/climate/status${refresh ? '?refresh=1' : ''}`),

  getClimateDataset: (refresh = false) =>
    request<ClimateDatasetResponse>(`/api/climate/dataset${refresh ? '?refresh=1' : ''}`),

  getClimateObjects: (params: {
    limit?: number;
    prefix?: string;
    delimiter?: '/' | '';
    continuationToken?: string | null;
    refresh?: boolean;
  } = {}) => {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.prefix) qs.set('prefix', params.prefix);
    if (params.delimiter) qs.set('delimiter', params.delimiter);
    if (params.continuationToken) qs.set('continuationToken', params.continuationToken);
    if (params.refresh) qs.set('refresh', '1');
    const queryString = qs.toString();
    return request<ClimateObjectsResponse>(
      `/api/climate/objects${queryString ? `?${queryString}` : ''}`
    );
  },
};
