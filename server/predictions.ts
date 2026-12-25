import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';
import { getDb, runInTransaction } from './db.ts';
import { scorePrediction, type PredictionBucket } from './cricket.ts';
import type { MatchRow } from './matchQueries.ts';

export class PredictionError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'PredictionError';
    this.status = status;
  }
}

export interface OpenOverState {
  current_innings: number;
  current_over: number;
  next_open_over: number | null;
  balls_remaining_in_over: number;
  max_overs: number;
  match_status: string;
}

/**
 * Compute which over is currently open for predictions using persisted match & ball rows.
 * If ANY delivery (legal or extra such as wide/no-ball) has been bowled in over N,
 * over N is strictly locked and N + 1 is the next open over.
 */
export function getOpenOverState(db: DatabaseSync, match: MatchRow): OpenOverState {
  const maxOvers = Math.max(1, config.maxOversPerInnings);
  const currentOverInProgress = Math.floor(match.legal_balls / 6) + 1;

  const anyBallInCurrentOver = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM balls
       WHERE match_id = ? AND cycle_number = ? AND innings = ? AND over_number = ?`
    )
    .get(match.id, match.cycle_number, match.current_innings, currentOverInProgress) as {
    cnt: number;
  };

  const rawNextOpen =
    Number(anyBallInCurrentOver?.cnt ?? 0) > 0
      ? currentOverInProgress + 1
      : currentOverInProgress;

  const isLive = match.status === 'live';
  const nextOpenOver = isLive && rawNextOpen <= maxOvers ? rawNextOpen : null;
  const ballsRemainingInCurrentOver = isLive && match.legal_balls < maxOvers * 6
    ? 6 - (match.legal_balls % 6)
    : 0;

  return {
    current_innings: match.current_innings,
    current_over: currentOverInProgress,
    next_open_over: nextOpenOver,
    balls_remaining_in_over: ballsRemainingInCurrentOver,
    max_overs: maxOvers,
    match_status: match.status,
  };
}

export interface SubmitPredictionInput {
  innings: number;
  over: number;
  bucket: PredictionBucket;
}

export interface CreatedPrediction {
  id: string;
  user_id: string;
  match_id: string;
  cycle_number: number;
  innings: number;
  over: number;
  over_number: number;
  bucket: PredictionBucket;
  status: 'pending';
  points: null;
}

/**
 * Atomically validate match state, locking deadline, and duplicate constraints
 * inside a BEGIN IMMEDIATE transaction so concurrent ball deliveries cannot race
 * past the lock boundary.
 */
export function submitPredictionAtomic(
  userId: string,
  matchId: string,
  input: SubmitPredictionInput
): CreatedPrediction {
  const { innings, over, bucket } = input;
  const maxOvers = Math.max(1, config.maxOversPerInnings);

  if (!Number.isInteger(innings) || innings < 1 || innings > 2) {
    throw new PredictionError(400, 'Innings must be 1 or 2.');
  }
  if (!Number.isInteger(over) || over < 1 || over > maxOvers) {
    throw new PredictionError(400, `Over must be an integer between 1 and ${maxOvers}.`);
  }

  return runInTransaction((db) => {
    const match = db
      .prepare('SELECT * FROM matches WHERE id = ?')
      .get(matchId) as MatchRow | undefined;

    if (!match) {
      throw new PredictionError(404, 'Match not found.');
    }

    if (match.status !== 'live') {
      throw new PredictionError(409, 'Match is not currently accepting predictions.');
    }

    if (innings < match.current_innings) {
      throw new PredictionError(409, `Innings ${innings} has already concluded.`);
    }

    if (innings === match.current_innings) {
      // Reject if the over has already started (by legal ball count OR any wide/no-ball recorded)
      const startedByLegal = match.legal_balls > (over - 1) * 6;
      const anyBallInOver = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM balls
           WHERE match_id = ? AND cycle_number = ? AND innings = ? AND over_number = ?`
        )
        .get(matchId, match.cycle_number, innings, over) as { cnt: number };

      if (startedByLegal || Number(anyBallInOver?.cnt ?? 0) > 0) {
        throw new PredictionError(
          409,
          `Predictions for Innings ${innings}, Over ${over} are locked because the over has already begun.`
        );
      }
    }

    const openState = getOpenOverState(db, match);
    if (openState.next_open_over === null) {
      throw new PredictionError(
        409,
        `No more overs are open for predictions in Innings ${match.current_innings}.`
      );
    }

    if (innings !== match.current_innings || over !== openState.next_open_over) {
      throw new PredictionError(
        409,
        `Predictions are open only for Innings ${match.current_innings}, Over ${openState.next_open_over}.`
      );
    }

    const id = crypto.randomUUID();
    try {
      db.prepare(
        `INSERT INTO predictions (id, user_id, match_id, cycle_number, innings, over_number, bucket, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`
      ).run(id, userId, matchId, match.cycle_number, innings, over, bucket);
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.includes('UNIQUE')) {
        throw new PredictionError(
          409,
          `You have already locked a prediction for Innings ${innings}, Over ${over}.`
        );
      }
      if (msg.includes('FOREIGN KEY')) {
        throw new PredictionError(404, 'Referenced user or match was not found.');
      }
      throw err;
    }

    return {
      id,
      user_id: userId,
      match_id: matchId,
      cycle_number: match.cycle_number,
      innings,
      over,
      over_number: over,
      bucket,
      status: 'pending' as const,
      points: null,
    };
  });
}

export function getUserPredictions(userId: string, matchId: string, limit = 100) {
  const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 200) : 100;
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, cycle_number, innings, over_number, bucket, points, actual_runs, actual_bucket, status, created_at
       FROM predictions
       WHERE user_id = ? AND match_id = ?
       ORDER BY cycle_number DESC, innings DESC, over_number DESC
       LIMIT ?`
    )
    .all(userId, matchId, safeLimit) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    ...r,
    over: r.over_number,
  }));
}

export interface ScoreOverResult {
  scored: boolean;
  reason: 'scored' | 'already_scored_or_none' | 'over_incomplete' | 'no_balls' | 'match_not_found';
  actualRuns: number | null;
  actualBucket: PredictionBucket | null;
  scoredCount: number;
}

/**
 * Idempotent, transaction-backed scorer for a completed over.
 * Refuses to fabricate scores for unstarted or still-in-progress overs
 * unless the innings/match has ended (all out / overs exhausted / target chased).
 */
export function scoreCompletedOverIdempotent(
  matchId: string,
  cycleNumber: number,
  innings: number,
  overNumber: number
): ScoreOverResult {
  return runInTransaction((db) => {
    const match = db
      .prepare('SELECT * FROM matches WHERE id = ?')
      .get(matchId) as MatchRow | undefined;

    if (!match) {
      return {
        scored: false,
        reason: 'match_not_found',
        actualRuns: null,
        actualBucket: null,
        scoredCount: 0,
      };
    }

    const ballSummary = db
      .prepare(
        `SELECT
           COUNT(*) AS total_balls,
           COALESCE(SUM(is_legal), 0) AS legal_balls,
           COALESCE(SUM(total_runs), 0) AS over_runs,
           COALESCE(SUM(wicket), 0) AS wickets
         FROM balls
         WHERE match_id = ? AND cycle_number = ? AND innings = ? AND over_number = ?`
      )
      .get(matchId, cycleNumber, innings, overNumber) as {
      total_balls: number;
      legal_balls: number;
      over_runs: number;
      wickets: number;
    };

    const totalBalls = Number(ballSummary?.total_balls ?? 0);
    const legalBalls = Number(ballSummary?.legal_balls ?? 0);
    const overRuns = Number(ballSummary?.over_runs ?? 0);

    if (totalBalls === 0) {
      return {
        scored: false,
        reason: 'no_balls',
        actualRuns: null,
        actualBucket: null,
        scoredCount: 0,
      };
    }

    const inningsAlreadyFinished =
      match.cycle_number > cycleNumber ||
      (match.cycle_number === cycleNumber &&
        (match.current_innings > innings || match.status === 'completed'));

    if (legalBalls < 6 && !inningsAlreadyFinished) {
      return {
        scored: false,
        reason: 'over_incomplete',
        actualRuns: null,
        actualBucket: null,
        scoredCount: 0,
      };
    }

    const pendingPreds = db
      .prepare(
        `SELECT id, bucket
         FROM predictions
         WHERE match_id = ? AND cycle_number = ? AND innings = ? AND over_number = ? AND status = 'pending'`
      )
      .all(matchId, cycleNumber, innings, overNumber) as Array<{
      id: string;
      bucket: PredictionBucket;
    }>;

    const { actualBucket } = scorePrediction('0-5', overRuns);
    if (pendingPreds.length === 0) {
      return {
        scored: false,
        reason: 'already_scored_or_none',
        actualRuns: overRuns,
        actualBucket,
        scoredCount: 0,
      };
    }

    const updateStmt = db.prepare(
      `UPDATE predictions
       SET points = ?, actual_runs = ?, actual_bucket = ?, status = 'scored'
       WHERE id = ? AND status = 'pending'`
    );

    let scoredCount = 0;
    for (const pred of pendingPreds) {
      const outcome = scorePrediction(pred.bucket, overRuns);
      const info = updateStmt.run(outcome.points, overRuns, outcome.actualBucket, pred.id);
      if (Number(info.changes ?? 0) === 1) {
        scoredCount += 1;
      }
    }

    if (scoredCount > 0) {
      db.prepare(
        `INSERT INTO match_events (id, match_id, cycle_number, event_type, event_data)
         VALUES (?, ?, ?, 'predictions_scored', ?)`
      ).run(
        crypto.randomUUID(),
        matchId,
        cycleNumber,
        JSON.stringify({
          innings,
          over_number: overNumber,
          actual_runs: overRuns,
          scored_count: scoredCount,
        })
      );
    }

    return {
      scored: scoredCount > 0,
      reason: scoredCount > 0 ? 'scored' : 'already_scored_or_none',
      actualRuns: overRuns,
      actualBucket,
      scoredCount,
    };
  });
}
