export type AppView =
  | 'landing'
  | 'match'
  | 'predictions'
  | 'leaderboard'
  | 'chat'
  | 'ask'
  | 'profile'
  | 'admin';

export type PredictionBucket = '0-5' | '6-10' | '11+';

export interface User {
  id: string;
  name: string;
  email: string;
  role: 'fan' | 'admin';
}

export interface UserStats {
  total_predictions: number;
  scored_predictions: number;
  exact_predictions: number;
  adjacent_predictions: number;
  correct_predictions: number;
  total_points: number;
  rank: number | null;
}

export interface BallEvent {
  type: 'ball';
  id: string;
  match_id?: string;
  seq: number;
  cycle_number: number;
  innings: number;
  over: number;
  over_number: number;
  ball: number;
  ball_number: number;
  batsman: string;
  bowler: string;
  runs: number;
  runs_batter: number;
  extras: number;
  extra_type: string | null;
  total_runs: number;
  wicket: boolean;
  wicket_type: string | null;
  is_legal: boolean;
  score: string;
  overs: string;
  run_rate: number;
  commentary: string;
  commentary_source: string;
  created_at: string;
}

export interface BatterStat {
  name: string;
  innings: number;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  out: boolean;
  dismissal: string | null;
  onStrike?: boolean;
}

export interface BowlerStat {
  name: string;
  innings: number;
  legalBalls: number;
  overs: string;
  runsConceded: number;
  wickets: number;
  economy: number;
}

export interface InningsSummary {
  id?: string;
  innings: number;
  batting_team: string;
  score: string;
  overs: string;
  highlights: string[];
  source: string;
  created_at?: string;
}

export interface SimulatorStatus {
  match_id: string;
  running: boolean;
  paused: boolean;
  interval_ms: number;
  last_tick_at: string | null;
  owner_id: string;
}

export interface MatchDetail {
  id: string;
  name: string;
  team_a: string;
  team_a_short: string;
  team_b: string;
  team_b_short: string;
  batting_team: string;
  batting_team_short: string;
  bowling_team: string;
  bowling_team_short: string;
  status: 'live' | 'completed' | string;
  current_innings: number;
  total_runs: number;
  wickets: number;
  legal_balls: number;
  score: string;
  overs: string;
  run_rate: number;
  target: number | null;
  required_run_rate: number | null;
  extras_total: number;
  cycle_number: number;
  innings_one_score: string | null;
  result_summary: string | null;
  max_overs: number;
  latest_seq: number;
  current_batsmen: BatterStat[];
  current_bowler: BowlerStat;
  batting_card: BatterStat[];
  bowling_card: BowlerStat[];
  recent_balls: BallEvent[];
  overs_breakdown: Array<{ over: number; runs: number; wickets: number; legalBalls: number }>;
  innings_summaries: InningsSummary[];
  simulator?: SimulatorStatus | null;
  connected_clients?: number;
  updated_at: string;
}

export interface PredictionRecord {
  id: string;
  cycle_number: number;
  innings: number;
  over: number;
  over_number: number;
  bucket: PredictionBucket;
  points: number | null;
  actual_runs: number | null;
  actual_bucket: PredictionBucket | null;
  status: 'pending' | 'scored';
  created_at: string;
}

export interface LeaderboardEntry {
  rank: number;
  previous_rank: number | null;
  rank_change: number;
  user_id: string;
  name: string;
  total_points: number;
  exact_predictions: number;
  correct_predictions: number;
  scored_predictions: number;
  total_predictions: number;
}

export interface ChatMessage {
  id: string;
  user_id: string;
  user_name: string;
  user_role: 'fan' | 'admin';
  text: string;
  moderation_status: 'approved';
  created_at: string;
}

export interface AdminOverview {
  match: MatchDetail;
  simulator: SimulatorStatus;
  connected_clients: number;
  counts: {
    users: number;
    balls: number;
    predictions: number;
    approved_messages: number;
    blocked_messages: number;
  };
  ai_provider: {
    configured: string;
    gemini_key_present: boolean;
    groq_key_present: boolean;
  };
  events: Array<{
    id: string;
    cycle_number: number;
    event_type: string;
    event_data: Record<string, unknown>;
    created_at: string;
  }>;
}
