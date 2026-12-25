import { getDb } from './db.ts';
import {
  TEAM_A,
  TEAM_B,
  calculateRequiredRunRate,
  calculateRunRate,
  deriveCreaseState,
  formatOvers,
  formatScore,
} from './cricket.ts';
import { config } from './config.ts';

export interface BallRow {
  id: string;
  match_id: string;
  seq: number;
  cycle_number: number;
  innings: number;
  over_number: number;
  ball_number: number;
  batsman: string;
  bowler: string;
  runs_batter: number;
  extras: number;
  extra_type: string | null;
  total_runs: number;
  wicket: number;
  wicket_type: string | null;
  is_legal: number;
  commentary: string;
  commentary_source: string;
  score_snapshot: string;
  overs_snapshot: string;
  run_rate_snapshot: number;
  created_at: string;
}

export interface MatchRow {
  id: string;
  name: string;
  team_a: string;
  team_b: string;
  status: string;
  current_innings: number;
  total_runs: number;
  wickets: number;
  legal_balls: number;
  target: number | null;
  extras_total: number;
  cycle_number: number;
  innings_one_score: string | null;
  result_summary: string | null;
  created_at: string;
  updated_at: string;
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

export function getMatchRow(matchId: string): MatchRow | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId) as MatchRow | undefined;
  return row ?? null;
}

export function getCycleBalls(matchId: string, cycleNumber: number): BallRow[] {
  const db = getDb();
  return db
    .prepare(
      'SELECT * FROM balls WHERE match_id = ? AND cycle_number = ? ORDER BY seq ASC'
    )
    .all(matchId, cycleNumber) as unknown as BallRow[];
}

export function getBallsSince(matchId: string, sinceSeq: number): BallRow[] {
  const db = getDb();
  return db
    .prepare(
      'SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC'
    )
    .all(matchId, sinceSeq) as unknown as BallRow[];
}

export function serializeBallForApi(ball: BallRow) {
  return {
    type: 'ball' as const,
    id: ball.id,
    match_id: ball.match_id,
    seq: ball.seq,
    cycle_number: ball.cycle_number,
    innings: ball.innings,
    over: ball.over_number,
    over_number: ball.over_number,
    ball: ball.ball_number,
    ball_number: ball.ball_number,
    batsman: ball.batsman,
    bowler: ball.bowler,
    runs: ball.runs_batter,
    runs_batter: ball.runs_batter,
    extras: ball.extras,
    extra_type: ball.extra_type,
    total_runs: ball.total_runs,
    wicket: ball.wicket === 1,
    wicket_type: ball.wicket_type,
    is_legal: ball.is_legal === 1,
    score: ball.score_snapshot,
    overs: ball.overs_snapshot,
    run_rate: ball.run_rate_snapshot,
    commentary: ball.commentary,
    commentary_source: ball.commentary_source,
    created_at: ball.created_at,
  };
}

export function computeBattingStats(balls: BallRow[], inningsFilter?: number): BatterStat[] {
  const map = new Map<string, BatterStat>();
  for (const b of balls) {
    if (inningsFilter !== undefined && b.innings !== inningsFilter) continue;
    const key = `${b.innings}:${b.batsman}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        name: b.batsman,
        innings: b.innings,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        strikeRate: 0,
        out: false,
        dismissal: null,
      };
      map.set(key, entry);
    }
    entry.runs += b.runs_batter;
    // Wides do not count as a ball faced by the batter
    if (b.extra_type !== 'wide') {
      entry.balls += 1;
    }
    if (b.runs_batter === 4) entry.fours += 1;
    if (b.runs_batter === 6) entry.sixes += 1;
    if (b.wicket === 1) {
      entry.out = true;
      entry.dismissal = b.wicket_type ? `${b.wicket_type} b ${b.bowler}` : `b ${b.bowler}`;
    }
    entry.strikeRate = entry.balls > 0 ? Math.round((entry.runs / entry.balls) * 1000) / 10 : 0;
  }
  return Array.from(map.values());
}

export function computeBowlingStats(balls: BallRow[], inningsFilter?: number): BowlerStat[] {
  const map = new Map<string, BowlerStat>();
  for (const b of balls) {
    if (inningsFilter !== undefined && b.innings !== inningsFilter) continue;
    const key = `${b.innings}:${b.bowler}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        name: b.bowler,
        innings: b.innings,
        legalBalls: 0,
        overs: '0.0',
        runsConceded: 0,
        wickets: 0,
        economy: 0,
      };
      map.set(key, entry);
    }
    if (b.is_legal === 1) entry.legalBalls += 1;
    // Byes/legbyes don't count against bowler runs conceded
    if (b.extra_type !== 'bye' && b.extra_type !== 'legbye') {
      entry.runsConceded += b.total_runs;
    }
    if (b.wicket === 1 && b.wicket_type !== 'run out') {
      entry.wickets += 1;
    }
    entry.overs = formatOvers(entry.legalBalls);
    entry.economy =
      entry.legalBalls > 0
        ? Math.round(((entry.runsConceded * 6) / entry.legalBalls) * 100) / 100
        : 0;
  }
  return Array.from(map.values());
}

export function getMatchDetail(matchId: string) {
  const match = getMatchRow(matchId);
  if (!match) return null;

  const db = getDb();
  const cycleBalls = getCycleBalls(matchId, match.cycle_number);
  const currentInningsBalls = cycleBalls.filter((b) => b.innings === match.current_innings);
  const battingStatsCurrent = computeBattingStats(cycleBalls, match.current_innings);
  const bowlingStatsCurrent = computeBowlingStats(cycleBalls, match.current_innings);
  const battingStatsAll = computeBattingStats(cycleBalls);
  const bowlingStatsAll = computeBowlingStats(cycleBalls);

  const crease = deriveCreaseState(
    match.current_innings,
    currentInningsBalls.map((b) => ({
      over_number: b.over_number,
      batsman: b.batsman,
      bowler: b.bowler,
      runs_batter: b.runs_batter,
      extras: b.extras,
      extra_type: b.extra_type,
      wicket: b.wicket,
      is_legal: b.is_legal,
    })),
    match.legal_balls
  );

  const strikerStats =
    battingStatsCurrent.find((s) => s.name === crease.striker) ?? {
      name: crease.striker,
      innings: match.current_innings,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      strikeRate: 0,
      out: false,
      dismissal: null,
    };

  const nonStrikerStats =
    battingStatsCurrent.find((s) => s.name === crease.nonStriker) ?? {
      name: crease.nonStriker,
      innings: match.current_innings,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      strikeRate: 0,
      out: false,
      dismissal: null,
    };

  const bowlerStats =
    bowlingStatsCurrent.find((s) => s.name === crease.bowler) ?? {
      name: crease.bowler,
      innings: match.current_innings,
      legalBalls: 0,
      overs: '0.0',
      runsConceded: 0,
      wickets: 0,
      economy: 0,
    };

  const summariesRaw = db
    .prepare(
      `SELECT id, cycle_number, event_type, event_data, created_at
       FROM match_events
       WHERE match_id = ? AND cycle_number = ? AND event_type = 'innings_summary'
       ORDER BY created_at DESC`
    )
    .all(matchId, match.cycle_number) as Array<{
    id: string;
    cycle_number: number;
    event_type: string;
    event_data: string;
    created_at: string;
  }>;

  const inningsSummaries = summariesRaw.map((row) => {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(row.event_data);
    } catch {
      parsed = {};
    }
    return {
      id: row.id,
      created_at: row.created_at,
      ...parsed,
    };
  });

  const maxSeqRow = db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM balls WHERE match_id = ?')
    .get(matchId) as { max_seq: number } | undefined;

  const runRate = calculateRunRate(match.total_runs, match.legal_balls);
  const requiredRunRate = calculateRequiredRunRate(
    match.target,
    match.total_runs,
    match.legal_balls,
    config.maxOversPerInnings
  );

  // Determine batting & bowling team short codes
  const battingTeam = match.current_innings === 1 ? TEAM_A : TEAM_B;
  const bowlingTeam = match.current_innings === 1 ? TEAM_B : TEAM_A;

  // Group runs per over for current innings
  const oversTotals = new Map<number, { over: number; runs: number; wickets: number; legalBalls: number }>();
  for (const b of currentInningsBalls) {
    const existing = oversTotals.get(b.over_number) ?? {
      over: b.over_number,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
    };
    existing.runs += b.total_runs;
    existing.wickets += b.wicket;
    existing.legalBalls += b.is_legal;
    oversTotals.set(b.over_number, existing);
  }

  return {
    id: match.id,
    name: match.name,
    team_a: match.team_a,
    team_a_short: TEAM_A.short,
    team_b: match.team_b,
    team_b_short: TEAM_B.short,
    batting_team: battingTeam.name,
    batting_team_short: battingTeam.short,
    bowling_team: bowlingTeam.name,
    bowling_team_short: bowlingTeam.short,
    status: match.status,
    current_innings: match.current_innings,
    total_runs: match.total_runs,
    wickets: match.wickets,
    legal_balls: match.legal_balls,
    score: formatScore(match.total_runs, match.wickets),
    overs: formatOvers(match.legal_balls),
    run_rate: runRate,
    target: match.target,
    required_run_rate: requiredRunRate,
    extras_total: match.extras_total,
    cycle_number: match.cycle_number,
    innings_one_score: match.innings_one_score,
    result_summary: match.result_summary,
    max_overs: config.maxOversPerInnings,
    latest_seq: Number(maxSeqRow?.max_seq ?? 0),
    current_batsmen: [
      { ...strikerStats, onStrike: true },
      { ...nonStrikerStats, onStrike: false },
    ],
    current_bowler: bowlerStats,
    batting_card: battingStatsCurrent,
    bowling_card: bowlingStatsCurrent,
    batting_all: battingStatsAll,
    bowling_all: bowlingStatsAll,
    recent_balls: cycleBalls.slice(-18).reverse().map(serializeBallForApi),
    overs_breakdown: Array.from(oversTotals.values()).sort((a, b) => a.over - b.over),
    innings_summaries: inningsSummaries,
    updated_at: match.updated_at,
  };
}

function assignCompetitionRanks<
  T extends { total_points: number; exact_predictions: number; correct_predictions: number }
>(rows: T[]): number[] {
  const ranks: number[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (
      i > 0 &&
      rows[i].total_points === rows[i - 1].total_points &&
      rows[i].exact_predictions === rows[i - 1].exact_predictions &&
      rows[i].correct_predictions === rows[i - 1].correct_predictions
    ) {
      ranks.push(ranks[i - 1]);
    } else {
      ranks.push(i + 1);
    }
  }
  return ranks;
}

export function getLeaderboard(matchId: string, limit = 100) {
  const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 500) : 100;
  const db = getDb();
  // Aggregate strictly across persisted, scored predictions for this match.
  // Never expose email, password_hash, or other private user fields.
  const rows = db
    .prepare(
      `SELECT
         u.id AS user_id,
         u.name AS name,
         COALESCE(SUM(p.points), 0) AS total_points,
         COALESCE(SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END), 0) AS exact_predictions,
         COALESCE(SUM(CASE WHEN p.points > 0 THEN 1 ELSE 0 END), 0) AS correct_predictions,
         COUNT(p.id) AS scored_predictions,
         (
           SELECT COUNT(*)
           FROM predictions p_all
           WHERE p_all.user_id = u.id AND p_all.match_id = ?
         ) AS total_predictions
       FROM users u
       INNER JOIN predictions p
         ON p.user_id = u.id
        AND p.match_id = ?
        AND p.status = 'scored'
       GROUP BY u.id, u.name
       ORDER BY
         total_points DESC,
         exact_predictions DESC,
         correct_predictions DESC,
         scored_predictions DESC,
         u.name ASC,
         u.id ASC
       LIMIT ?`
    )
    .all(matchId, matchId, safeLimit) as Array<{
    user_id: string;
    name: string;
    total_points: number;
    exact_predictions: number;
    correct_predictions: number;
    total_predictions: number;
    scored_predictions: number;
  }>;

  if (rows.length === 0) {
    return [];
  }

  // Compute previous ranking excluding the most recently scored over using the
  // exact same competition-rank tie logic so rank_change deltas stay consistent.
  const latestScored = db
    .prepare(
      `SELECT cycle_number, innings, over_number
       FROM predictions
       WHERE match_id = ? AND status = 'scored'
       ORDER BY cycle_number DESC, innings DESC, over_number DESC
       LIMIT 1`
    )
    .get(matchId) as
    | { cycle_number: number; innings: number; over_number: number }
    | undefined;

  const prevRankMap = new Map<string, number>();
  if (latestScored) {
    const prevRows = db
      .prepare(
        `SELECT
           u.id AS user_id,
           COALESCE(SUM(p.points), 0) AS total_points,
           COALESCE(SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END), 0) AS exact_predictions,
           COALESCE(SUM(CASE WHEN p.points > 0 THEN 1 ELSE 0 END), 0) AS correct_predictions,
           COUNT(p.id) AS scored_predictions
         FROM users u
         INNER JOIN predictions p
           ON p.user_id = u.id
          AND p.match_id = ?
          AND p.status = 'scored'
         WHERE NOT (p.cycle_number = ? AND p.innings = ? AND p.over_number = ?)
         GROUP BY u.id, u.name
         ORDER BY
           total_points DESC,
           exact_predictions DESC,
           correct_predictions DESC,
           scored_predictions DESC,
           u.name ASC,
           u.id ASC`
      )
      .all(matchId, latestScored.cycle_number, latestScored.innings, latestScored.over_number) as Array<{
      user_id: string;
      total_points: number;
      exact_predictions: number;
      correct_predictions: number;
      scored_predictions: number;
    }>;

    const prevRanks = assignCompetitionRanks(prevRows);
    prevRows.forEach((r, idx) => {
      prevRankMap.set(r.user_id, prevRanks[idx]);
    });
  }

  const normalizedRows = rows.map((row) => ({
    ...row,
    total_points: Number(row.total_points),
    exact_predictions: Number(row.exact_predictions),
    correct_predictions: Number(row.correct_predictions),
    scored_predictions: Number(row.scored_predictions),
    total_predictions: Number(row.total_predictions),
  }));
  const currentRanks = assignCompetitionRanks(normalizedRows);

  return normalizedRows.map((row, index) => {
    const rank = currentRanks[index];
    const prevRank = prevRankMap.get(row.user_id) ?? null;
    const rankChange = prevRank === null ? 0 : prevRank - rank;
    return {
      rank,
      previous_rank: prevRank,
      rank_change: rankChange,
      user_id: row.user_id,
      name: row.name,
      total_points: row.total_points,
      exact_predictions: row.exact_predictions,
      correct_predictions: row.correct_predictions,
      scored_predictions: row.scored_predictions,
      total_predictions: row.total_predictions,
    };
  });
}

export interface GroundedStatsResult {
  intent: string;
  available: boolean;
  facts: Record<string, unknown>;
  fallbackAnswer: string;
}

/**
 * Validate and execute fixed, parameterized SQL queries for Ask the Match.
 * Never allows LLM-generated or arbitrary SQL.
 */
export function queryGroundedMatchStats(matchId: string, question: string): GroundedStatsResult {
  const match = getMatchRow(matchId);
  if (!match) {
    return {
      intent: 'match_missing',
      available: false,
      facts: {},
      fallbackAnswer: 'The requested match could not be found in the database.',
    };
  }

  const db = getDb();
  const q = question.toLowerCase().trim();
  const cycleBalls = getCycleBalls(matchId, match.cycle_number);
  const currentInningsBalls = cycleBalls.filter((b) => b.innings === match.current_innings);
  const battingAll = computeBattingStats(cycleBalls);
  const bowlingAll = computeBowlingStats(cycleBalls);
  const runRate = calculateRunRate(match.total_runs, match.legal_balls);
  const oversStr = formatOvers(match.legal_balls);
  const scoreStr = formatScore(match.total_runs, match.wickets);

  // Detect clearly unsupported out-of-scope questions first
  const unsupportedKeywords = [
    'weather',
    'rain',
    'temperature',
    'ticket',
    'price',
    'salary',
    'contract',
    'wife',
    'age',
    'birthday',
    'born',
    'height',
    'stadium capacity',
    'umpire',
    'referee',
    'toss',
    'next match',
    'tomorrow',
    'world cup',
    'stock',
    'recipe',
    'capital of',
    'president',
  ];
  const asksForecast = /\b(will|predict|prediction|chances?|going to|likely)\b/.test(q);
  if (asksForecast || unsupportedKeywords.some((kw) => new RegExp(`\\b${kw}\\b`).test(q))) {
    return {
      intent: 'unsupported',
      available: false,
      facts: { matchId, reason: 'requested_statistic_not_stored' },
      fallbackAnswer:
        'The stored match data does not contain enough information to answer that question. I can only answer questions about recorded scores, wickets, run rate, overs, batters, bowlers, boundaries, and extras from this match.',
    };
  }

  // Questions about a specific player
  const roster = [...new Set([TEAM_A, TEAM_B].flatMap((t) => [...t.batters, ...t.bowlers]))];
  const named = roster.filter((n) =>
    new RegExp(`\\b${n.split(' ').pop()!.toLowerCase()}\\b`).test(q)
  );
  const notStored = (): GroundedStatsResult => ({
    intent: 'unknown_player',
    available: false,
    facts: {},
    fallbackAnswer: 'The match data has no record for that player in this match.',
  });
  if (named.length > 0) {
    const bat = battingAll.filter((s) => named.includes(s.name));
    const bowl = bowlingAll.filter((s) => named.includes(s.name));
    if (bat.length + bowl.length === 0) return notStored();
    const lines = [
      ...bat.map((s) => `${s.name} has scored ${s.runs} runs off ${s.balls} balls (${s.fours} fours, ${s.sixes} sixes, SR ${s.strikeRate}).`),
      ...bowl.map((s) => `${s.name} has bowled ${s.overs} overs, taking ${s.wickets} wickets for ${s.runsConceded} runs (economy ${s.economy}).`),
    ];
    return { intent: 'player', available: true, facts: { batting: bat, bowling: bowl }, fallbackAnswer: lines.join(' ') };
  }
  const who =
    q.match(/\b(?:did|has)\s+(.+?)\s+(?:score|scored|hit|take|taken|bowl|bowled|concede|conceded|make|made)\b/)?.[1] ??
    q.match(/\b([a-z]+)['’]s\s+(?:score|runs|strike|economy|wickets)\b/)?.[1];
  if (who && !/\b(the|they|team|any|a|it|he|we|mumbai|mariners|bengaluru|strikers|batter|batsman|bowler|match)\b/.test(who)) {
    return notStored();
  }

  const askedInnings = /\b(first|1st) innings\b/.test(q) ? 1 : /\b(second|2nd) innings\b/.test(q) ? 2 : null;
  const inningsNo = askedInnings ?? match.current_innings;
  const inningsBalls = cycleBalls.filter((b) => b.innings === inningsNo);
  const answer = (intent: string, facts: Record<string, unknown>, text: string): GroundedStatsResult => ({
    intent, available: true, facts, fallbackAnswer: text,
  });
  const noData = (intent: string): GroundedStatsResult => ({
    intent, available: false, facts: {}, fallbackAnswer: 'The match data has no record of that yet.',
  });

  // Most sixes / fours, by batter
  const kind = q.match(/\bmost (six|four|boundar)/)?.[1];
  if (kind) {
    const count = (s: { fours: number; sixes: number }) =>
      kind === 'six' ? s.sixes : kind === 'four' ? s.fours : s.fours + s.sixes;
    const pool = battingAll.filter((s) => askedInnings === null || s.innings === askedInnings);
    const best = Math.max(0, ...pool.map(count));
    const label = kind === 'six' ? 'sixes' : kind === 'four' ? 'fours' : 'boundaries';
    if (best === 0) return answer('most_boundaries', { count: 0, type: label }, `No batter has hit any ${label} yet.`);
    const leaders = pool.filter((s) => count(s) === best).map((s) => s.name);
    return answer('most_boundaries', { leaders, count: best, type: label },
      `Most ${label}: ${leaders.join(', ')} with ${best}${leaders.length > 1 ? ' each' : ''}.`);
  }

  // Runs in a specific over
  const overMatch = q.match(/\bover (?:number )?(\d+)\b/) ?? q.match(/\b(\d+)(?:st|nd|rd|th) over\b/);
  if (overMatch) {
    const over = Number(overMatch[1]);
    const balls = inningsBalls.filter((b) => b.over_number === over);
    if (balls.length === 0) return noData('over_runs');
    const runs = balls.reduce((n, b) => n + b.total_runs, 0);
    const wickets = balls.reduce((n, b) => n + b.wicket, 0);
    const complete = balls.reduce((n, b) => n + b.is_legal, 0) >= 6;
    return answer('over_runs', { innings: inningsNo, over, runs, wickets, is_complete: complete },
      `Over ${over} of innings ${inningsNo}: ${runs} runs, ${wickets} wickets${complete ? '' : ' so far'}.`);
  }

  if (/\bdot ?balls?\b|\bdots\b/.test(q)) {
    const dots = inningsBalls.filter((b) => b.is_legal === 1 && b.total_runs === 0).length;
    return answer('dot_balls', { innings: inningsNo, dot_balls: dots }, `There have been ${dots} dot balls in innings ${inningsNo}.`);
  }

  // Score of a named innings
  if (askedInnings !== null && /\b(score|total|runs)\b/.test(q) && !/scorer|most|top|highest|rate|extra/.test(q)) {
    if (inningsBalls.length === 0) return noData('innings_score');
    const last = inningsBalls[inningsBalls.length - 1];
    const state = askedInnings < match.current_innings || match.status !== 'live' ? 'finished on' : 'is currently';
    return answer('innings_score', { innings: askedInnings, score: last.score_snapshot, overs: last.overs_snapshot },
      `Innings ${askedInnings} ${state} ${last.score_snapshot} after ${last.overs_snapshot} overs.`);
  }

  // Top scorer / highest run scorer
  if (
    q.includes('top scorer') ||
    q.includes('highest scorer') ||
    q.includes('most runs') ||
    q.includes('leading run') ||
    q.includes('best batsman') ||
    q.includes('top batter')
  ) {
    if (battingAll.length === 0) {
      return {
        intent: 'top_scorer',
        available: false,
        facts: {},
        fallbackAnswer: 'The match data does not contain any batting records yet.',
      };
    }
    const sorted = [...battingAll].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
    const top = sorted[0];
    return {
      intent: 'top_scorer',
      available: true,
      facts: {
        top_scorer: top.name,
        runs: top.runs,
        balls: top.balls,
        fours: top.fours,
        sixes: top.sixes,
        strike_rate: top.strikeRate,
        innings: top.innings,
        match_score: scoreStr,
      },
      fallbackAnswer: `${top.name} is the top scorer with ${top.runs} runs off ${top.balls} balls (SR ${top.strikeRate}, ${top.fours} fours, ${top.sixes} sixes) in innings ${top.innings}.`,
    };
  }

  // Most wickets / top bowler
  if (
    q.includes('most wickets') ||
    q.includes('top bowler') ||
    q.includes('leading wicket') ||
    q.includes('best bowler') ||
    q.includes('highest wicket')
  ) {
    if (bowlingAll.length === 0) {
      return {
        intent: 'most_wickets',
        available: false,
        facts: {},
        fallbackAnswer: 'The match data does not contain any bowling figures yet.',
      };
    }
    const sorted = [...bowlingAll].sort(
      (a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded
    );
    const top = sorted[0];
    if (top.wickets === 0) {
      return {
        intent: 'most_wickets',
        available: true,
        facts: { wickets_taken: 0, leader_by_economy: top.name, economy: top.economy, overs: top.overs },
        fallbackAnswer: `No wickets have been credited to a bowler yet. ${top.name} has the figures ${top.wickets}/${top.runsConceded} in ${top.overs} overs.`,
      };
    }
    return {
      intent: 'most_wickets',
      available: true,
      facts: {
        bowler: top.name,
        wickets: top.wickets,
        runs_conceded: top.runsConceded,
        overs: top.overs,
        economy: top.economy,
        innings: top.innings,
      },
      fallbackAnswer: `${top.name} has taken the most wickets with ${top.wickets} wicket${top.wickets === 1 ? '' : 's'} for ${top.runsConceded} runs in ${top.overs} overs (economy ${top.economy}).`,
    };
  }

  // How many wickets have fallen?
  if (q.includes('how many wickets') || q.includes('wickets fallen') || q.includes('wickets down') || q.includes('wickets lost')) {
    const dismissals = currentInningsBalls
      .filter((b) => b.wicket === 1)
      .map((b) => `${b.batsman} (${b.wicket_type || 'out'}, ${b.over_number}.${b.ball_number})`);
    return {
      intent: 'wickets_fallen',
      available: true,
      facts: {
        innings: match.current_innings,
        wickets: match.wickets,
        score: scoreStr,
        overs: oversStr,
        dismissals,
      },
      fallbackAnswer:
        match.wickets === 0
          ? `No wickets have fallen yet in innings ${match.current_innings}. The current score is ${scoreStr} after ${oversStr} overs.`
          : `${match.wickets} wicket${match.wickets === 1 ? '' : 's'} ${match.wickets === 1 ? 'has' : 'have'} fallen in innings ${match.current_innings} (${scoreStr} in ${oversStr} overs). Dismissed: ${dismissals.join(', ')}.`,
    };
  }

  // Current run rate / required run rate
  if (q.includes('run rate') || q.includes('rrr') || q.includes('crr')) {
    const rrr = calculateRequiredRunRate(
      match.target,
      match.total_runs,
      match.legal_balls,
      config.maxOversPerInnings
    );
    return {
      intent: 'run_rate',
      available: true,
      facts: {
        current_run_rate: runRate,
        required_run_rate: rrr,
        target: match.target,
        score: scoreStr,
        overs: oversStr,
        innings: match.current_innings,
      },
      fallbackAnswer:
        rrr !== null && match.target !== null
          ? `The current run rate is ${runRate.toFixed(2)} (${scoreStr} in ${oversStr} overs). Chasing ${match.target}, the required run rate is ${rrr.toFixed(2)}.`
          : `The current run rate is ${runRate.toFixed(2)} based on ${match.total_runs} runs in ${oversStr} overs.`,
    };
  }

  // Last over runs
  if (q.includes('last over') || q.includes('previous over') || q.includes('recent over')) {
    if (currentInningsBalls.length === 0) {
      return {
        intent: 'last_over',
        available: false,
        facts: {},
        fallbackAnswer: 'No deliveries have been bowled in the current innings yet.',
      };
    }
    const maxOver = Math.max(...currentInningsBalls.map((b) => b.over_number));
    const overCounts = new Map<number, BallRow[]>();
    for (const b of currentInningsBalls) {
      const arr = overCounts.get(b.over_number) ?? [];
      arr.push(b);
      overCounts.set(b.over_number, arr);
    }
    // Prefer the most recently completed over if one exists; otherwise report the ongoing over
    const completedOvers = Array.from(overCounts.entries())
      .filter(([, arr]) => arr.reduce((sum, x) => sum + x.is_legal, 0) >= 6)
      .map(([overNum]) => overNum)
      .sort((a, b) => b - a);
    const targetOver = completedOvers[0] ?? maxOver;
    const overBalls = overCounts.get(targetOver) ?? [];
    const overRuns = overBalls.reduce((s, b) => s + b.total_runs, 0);
    const overWickets = overBalls.reduce((s, b) => s + b.wicket, 0);
    const overLegal = overBalls.reduce((s, b) => s + b.is_legal, 0);
    const isComplete = overLegal >= 6;
    return {
      intent: 'last_over',
      available: true,
      facts: {
        over_number: targetOver,
        runs: overRuns,
        wickets: overWickets,
        extras: overBalls.reduce((s, b) => s + b.extras, 0),
        legal_balls: overLegal,
        is_complete: isComplete,
        bowler: overBalls[0]?.bowler ?? 'Unknown',
      },
      fallbackAnswer: isComplete
        ? `In the last completed over (Over ${targetOver}, bowled by ${overBalls[0]?.bowler ?? 'unknown'}), the team scored ${overRuns} run${overRuns === 1 ? '' : 's'} for ${overWickets} wicket${overWickets === 1 ? '' : 's'}.`
        : `Over ${targetOver} is still in progress (${overLegal} legal ball${overLegal === 1 ? '' : 's'} bowled by ${overBalls[0]?.bowler ?? 'unknown'}) with ${overRuns} run${overRuns === 1 ? '' : 's'} and ${overWickets} wicket${overWickets === 1 ? '' : 's'} so far.`,
    };
  }

  // Extras
  if (q.includes('extra') || q.includes('wide') || q.includes('no ball') || q.includes('noball') || q.includes('leg bye')) {
    const extRows = db
      .prepare(
        `SELECT COALESCE(extra_type, 'none') AS t, SUM(extras) AS total, COUNT(*) AS cnt
         FROM balls
         WHERE match_id = ? AND cycle_number = ? AND innings = ? AND extras > 0
         GROUP BY extra_type`
      )
      .all(matchId, match.cycle_number, match.current_innings) as Array<{
      t: string;
      total: number;
      cnt: number;
    }>;
    const totalExtras = extRows.reduce((s, r) => s + Number(r.total), 0);
    return {
      intent: 'extras',
      available: true,
      facts: { total_extras: totalExtras, breakdown: extRows, innings: match.current_innings },
      fallbackAnswer:
        totalExtras === 0
          ? `No extras have been conceded so far in innings ${match.current_innings}.`
          : `There have been ${totalExtras} extras in innings ${match.current_innings}: ${extRows.map((r) => `${r.t} (${r.total})`).join(', ')}.`,
    };
  }

  // Boundaries (4s and 6s)
  if (q.includes('six') || q.includes('four') || q.includes('boundar')) {
    const fours = currentInningsBalls.filter((b) => b.runs_batter === 4).length;
    const sixes = currentInningsBalls.filter((b) => b.runs_batter === 6).length;
    return {
      intent: 'boundaries',
      available: true,
      facts: { fours, sixes, total_boundaries: fours + sixes, innings: match.current_innings },
      fallbackAnswer: `In innings ${match.current_innings}, batters have hit ${fours} four${fours === 1 ? '' : 's'} and ${sixes} six${sixes === 1 ? '' : 'es'} (${fours + sixes} total boundaries).`,
    };
  }

  // Score / match status / target
  if (
    q.includes('score') ||
    q.includes('overs') ||
    q.includes('target') ||
    q.includes('who is winning') ||
    q.includes('status') ||
    q.includes('match') ||
    q.includes('playing') ||
    q.includes('batting') ||
    q.includes('bowling')
  ) {
    const detail = getMatchDetail(matchId);
    const strikers = detail?.current_batsmen.map((b) => `${b.name} (${b.runs}* off ${b.balls})`).join(' and ') ?? '';
    return {
      intent: 'score_status',
      available: true,
      facts: {
        team_a: match.team_a,
        team_b: match.team_b,
        batting_team: detail?.batting_team,
        innings: match.current_innings,
        score: scoreStr,
        overs: oversStr,
        run_rate: runRate,
        target: match.target,
        current_batsmen: detail?.current_batsmen,
        current_bowler: detail?.current_bowler,
        status: match.status,
      },
      fallbackAnswer: `${detail?.batting_team ?? match.team_a} are ${scoreStr} after ${oversStr} overs in innings ${match.current_innings} (RR ${runRate.toFixed(2)})${match.target ? `, chasing ${match.target}` : ''}. At the crease: ${strikers}. Bowling: ${detail?.current_bowler.name ?? 'N/A'}.`,
    };
  }

  // Fallback for unrecognized questions — stay strictly grounded, never fabricate!
  return {
    intent: 'unknown',
    available: false,
    facts: { score: scoreStr, overs: oversStr, innings: match.current_innings },
    fallbackAnswer:
      `The match data does not contain enough information to answer that specific question. Current live snapshot: ${scoreStr} in ${oversStr} overs (RR ${runRate.toFixed(2)}). Try asking about the top scorer, wickets fallen, current run rate, last over runs, or most wickets.`,
  };
}
