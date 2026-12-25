import crypto from 'node:crypto';
import { config } from './config.ts';
import { getDb, runInTransaction } from './db.ts';
import { pubsub } from './pubsub.ts';
import {
  TEAM_A,
  TEAM_B,
  calculateRunRate,
  deriveCreaseState,
  formatOvers,
  formatScore,
  generateRealisticDelivery,
  scorePrediction,
  type PredictionBucket,
} from './cricket.ts';
import {
  computeBattingStats,
  computeBowlingStats,
  getCycleBalls,
  getLeaderboard,
  getMatchDetail,
  getMatchRow,
  serializeBallForApi,
} from './matchQueries.ts';
import { generateBallCommentary, generateInningsHighlights } from './ai.ts';
import { logger } from './cloudwatch.ts';

class MatchSimulator {
  private readonly matchId: string;
  private readonly ownerId = `sim-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private paused = false;
  private isStepping = false;
  private lastTickAt: string | null = null;
  private intervalMs = config.simulatorIntervalMs;

  constructor(matchId: string) {
    this.matchId = matchId;
  }

  getStatus() {
    return {
      match_id: this.matchId,
      running: this.running,
      paused: this.paused,
      interval_ms: this.intervalMs,
      last_tick_at: this.lastTickAt,
      owner_id: this.ownerId,
    };
  }

  private broadcastStatus() {
    pubsub.publish(`match:${this.matchId}`, {
      type: 'simulator_status',
      ...this.getStatus(),
    });
  }

  start(): boolean {
    if (this.running) {
      if (this.paused) {
        return this.resume();
      }
      return true;
    }

    const acquired = pubsub.acquireLock(
      `sim-lock:${this.matchId}`,
      this.ownerId,
      this.intervalMs * 4
    );
    if (!acquired) {
      return false;
    }

    this.running = true;
    this.paused = false;

    this.timer = setInterval(() => {
      if (!this.paused) {
        pubsub.renewLock(`sim-lock:${this.matchId}`, this.ownerId, this.intervalMs * 4);
        this.stepOnce().catch((err) => {
          logger.error('simulator_step_error', { match_id: this.matchId, error: err });
        });
      }
    }, this.intervalMs);

    logger.info('simulator_started', { match_id: this.matchId, interval_ms: this.intervalMs });
    this.broadcastStatus();
    return true;
  }

  pause(): boolean {
    if (!this.running) {
      this.paused = true;
      this.broadcastStatus();
      return true;
    }
    this.paused = true;
    this.broadcastStatus();
    return true;
  }

  resume(): boolean {
    if (!this.running) {
      return this.start();
    }
    this.paused = false;
    this.broadcastStatus();
    return true;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
    this.paused = false;
    pubsub.releaseLock(`sim-lock:${this.matchId}`, this.ownerId);
    logger.info('simulator_stopped', { match_id: this.matchId });
    this.broadcastStatus();
  }

  /**
   * Immediately start a fresh demo match cycle while preserving strictly increasing seq.
   */
  startNewCycle(): void {
    const newMatch = runInTransaction((db) => {
      const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(this.matchId) as
        | { cycle_number: number }
        | undefined;
      if (!match) return null;

      const nextCycle = Number(match.cycle_number) + 1;
      db.prepare("DELETE FROM predictions WHERE match_id = ? AND status = 'pending'").run(this.matchId);
      db.prepare(
        `UPDATE matches
         SET status = 'live',
             current_innings = 1,
             total_runs = 0,
             wickets = 0,
             legal_balls = 0,
             target = NULL,
             extras_total = 0,
             cycle_number = ?,
             innings_one_score = NULL,
             result_summary = NULL,
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(nextCycle, this.matchId);

      db.prepare(
        `INSERT INTO match_events (id, match_id, cycle_number, event_type, event_data)
         VALUES (?, ?, ?, 'cycle_started', ?)`
      ).run(
        crypto.randomUUID(),
        this.matchId,
        nextCycle,
        JSON.stringify({ cycle_number: nextCycle, team_a: TEAM_A.name, team_b: TEAM_B.name })
      );

      return nextCycle;
    });

    if (newMatch !== null) {
      logger.info('match_cycle_started', { match_id: this.matchId, cycle_number: newMatch });
      pubsub.publish(`match:${this.matchId}`, {
        type: 'cycle_reset',
        cycle_number: newMatch,
        match: getMatchDetail(this.matchId),
      });
    }
  }

  /**
   * Atomically persist one simulated delivery, broadcast it immediately,
   * score completed overs, handle innings/match transitions, and trigger
   * non-blocking AI commentary generation.
   */
  async stepOnce(options?: { forcedRandom?: number }): Promise<{
    skipped: boolean;
    ball?: ReturnType<typeof serializeBallForApi>;
    match?: ReturnType<typeof getMatchDetail>;
    overScored?: number | null;
    inningsEnded?: number | null;
    matchCompleted?: boolean;
  }> {
    if (this.isStepping) {
      return { skipped: true };
    }
    this.isStepping = true;

    try {
      const existingMatch = getMatchRow(this.matchId);
      if (!existingMatch) return { skipped: true };

      // If match finished, rotate straight into a new cycle if triggered manually
      if (existingMatch.status === 'completed') {
        this.startNewCycle(); // then bowl the first ball on this same tick
      }

      type DeliveryInput = {
        id: string;
        seq: number;
        deliveryNumber: string;
        runsBatter: number;
        extras: number;
        extraType: string | null;
        totalRuns: number;
        wicket: boolean;
        wicketType: string | null;
      };
      type InningsEndSnapshot = {
        cycleNumber: number;
        innings: number;
        battingTeam: string;
        score: string;
        overs: string;
        runRate: number;
        extras: number;
      };
      type TxResult = {
        persistedBall: ReturnType<typeof serializeBallForApi> | null;
        completedOverNumber: number | null;
        scoredCount: number;
        endedInnings: number | null;
        matchCompleted: boolean;
        deliveryInput: DeliveryInput | null;
        inningsEndSnapshot: InningsEndSnapshot | null;
      };

      const txResult = runInTransaction<TxResult>((db) => {
        let persistedBall: ReturnType<typeof serializeBallForApi> | null = null;
        let completedOverNumber: number | null = null;
        let scoredCount = 0;
        let endedInnings: number | null = null;
        let matchCompleted = false;
        let deliveryInput: DeliveryInput | null = null;
        let inningsEndSnapshot: InningsEndSnapshot | null = null;

        const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(this.matchId) as {
          id: string;
          status: string;
          current_innings: number;
          total_runs: number;
          wickets: number;
          legal_balls: number;
          target: number | null;
          extras_total: number;
          cycle_number: number;
          innings_one_score: string | null;
        };

        if (!match || match.status !== 'live') {
          return {
            persistedBall,
            completedOverNumber,
            scoredCount,
            endedInnings,
            matchCompleted,
            deliveryInput,
            inningsEndSnapshot,
          };
        }

        const cycleBalls = db
          .prepare(
            'SELECT * FROM balls WHERE match_id = ? AND cycle_number = ? AND innings = ? ORDER BY seq ASC'
          )
          .all(this.matchId, match.cycle_number, match.current_innings) as Array<{
          over_number: number;
          batsman: string;
          bowler: string;
          runs_batter: number;
          extras: number;
          extra_type: string | null;
          wicket: number;
          is_legal: number;
        }>;

        const crease = deriveCreaseState(match.current_innings, cycleBalls, match.legal_balls);
        const overNumber = Math.floor(match.legal_balls / 6) + 1;
        const outcome = generateRealisticDelivery(overNumber, match.wickets, options?.forcedRandom);

        const isLegal = outcome.isLegal ? 1 : 0;
        const nextLegalBalls = match.legal_balls + isLegal;
        const ballNumber = isLegal ? (match.legal_balls % 6) + 1 : match.legal_balls % 6;
        const nextTotalRuns = match.total_runs + outcome.totalRuns;
        const nextExtrasTotal = match.extras_total + outcome.extras;
        const nextWickets = match.wickets + (outcome.wicket ? 1 : 0);

        const maxSeqRow = db
          .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM balls WHERE match_id = ?')
          .get(this.matchId) as { max_seq: number };
        const nextSeq = Number(maxSeqRow.max_seq) + 1;

        const scoreSnapshot = formatScore(nextTotalRuns, nextWickets);
        const oversSnapshot = formatOvers(nextLegalBalls);
        const rrSnapshot = calculateRunRate(nextTotalRuns, nextLegalBalls);
        const ballId = crypto.randomUUID();
        const deliveryNumber = `${overNumber - 1}.${isLegal ? ballNumber : `${ballNumber}${outcome.extraType === 'wide' ? 'wd' : 'nb'}`}`;

        const immediateCommentary = outcome.wicket
          ? `Wicket! ${outcome.wicketType ?? 'Out'} on ${overNumber - 1}.${ballNumber}.`
          : outcome.extraType
          ? `${outcome.extraType === 'wide' ? 'Wide ball' : outcome.extraType === 'noball' ? 'No-ball' : 'Leg-bye'} — ${outcome.totalRuns} run${outcome.totalRuns === 1 ? '' : 's'} added.`
          : outcome.runsBatter === 6
          ? `Six! Launched high over the boundary.`
          : outcome.runsBatter === 4
          ? `Four! Driven cleanly to the fence.`
          : outcome.runsBatter === 0
          ? `Dot ball.`
          : `${outcome.totalRuns} run${outcome.totalRuns === 1 ? '' : 's'}.`;

        // 1. Persist ball BEFORE any WebSocket broadcast
        db.prepare(
          `INSERT INTO balls (
            id, match_id, seq, cycle_number, innings, over_number, ball_number,
            batsman, bowler, runs_batter, extras, extra_type, total_runs,
            wicket, wicket_type, is_legal, commentary, commentary_source,
            score_snapshot, overs_snapshot, run_rate_snapshot
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
        ).run(
          ballId,
          this.matchId,
          nextSeq,
          match.cycle_number,
          match.current_innings,
          overNumber,
          ballNumber,
          crease.striker,
          crease.bowler,
          outcome.runsBatter,
          outcome.extras,
          outcome.extraType,
          outcome.totalRuns,
          outcome.wicket ? 1 : 0,
          outcome.wicketType,
          isLegal,
          immediateCommentary,
          scoreSnapshot,
          oversSnapshot,
          rrSnapshot
        );

        deliveryInput = {
          id: ballId,
          seq: nextSeq,
          deliveryNumber,
          runsBatter: outcome.runsBatter,
          extras: outcome.extras,
          extraType: outcome.extraType,
          totalRuns: outcome.totalRuns,
          wicket: outcome.wicket,
          wicketType: outcome.wicketType,
        };

        // 2. Check if over completed (6th legal ball)
        const overCompleted = isLegal === 1 && nextLegalBalls > 0 && nextLegalBalls % 6 === 0;
        const maxBalls = config.maxOversPerInnings * 6;
        const allOut = nextWickets >= config.maxWicketsPerInnings;
        const oversExhausted = nextLegalBalls >= maxBalls;
        const chasedTarget =
          match.current_innings === 2 &&
          match.target !== null &&
          nextTotalRuns >= match.target;

        const shouldScoreThisOver = overCompleted || allOut || oversExhausted || chasedTarget;

        if (shouldScoreThisOver) {
          completedOverNumber = overNumber;
          const overSumRow = db
            .prepare(
              `SELECT COALESCE(SUM(total_runs), 0) AS over_runs
               FROM balls
               WHERE match_id = ? AND cycle_number = ? AND innings = ? AND over_number = ?`
            )
            .get(this.matchId, match.cycle_number, match.current_innings, overNumber) as {
            over_runs: number;
          };
          const overRuns = Number(overSumRow.over_runs);

          const pendingPreds = db
            .prepare(
              `SELECT id, bucket
               FROM predictions
               WHERE match_id = ? AND cycle_number = ? AND innings = ? AND over_number = ? AND status = 'pending'`
            )
            .all(this.matchId, match.cycle_number, match.current_innings, overNumber) as Array<{
            id: string;
            bucket: PredictionBucket;
          }>;

          const updateStmt = db.prepare(
            `UPDATE predictions
             SET points = ?, actual_runs = ?, actual_bucket = ?, status = 'scored'
             WHERE id = ? AND status = 'pending'`
          );

          for (const pred of pendingPreds) {
            const scored = scorePrediction(pred.bucket, overRuns);
            updateStmt.run(scored.points, overRuns, scored.actualBucket, pred.id);
            scoredCount += 1;
          }

          if (pendingPreds.length > 0) {
            db.prepare(
              `INSERT INTO match_events (id, match_id, cycle_number, event_type, event_data)
               VALUES (?, ?, ?, 'predictions_scored', ?)`
            ).run(
              crypto.randomUUID(),
              this.matchId,
              match.cycle_number,
              JSON.stringify({
                innings: match.current_innings,
                over_number: overNumber,
                actual_runs: overRuns,
                scored_count: scoredCount,
              })
            );
          }
        }

        // Overs that will never be bowled: drop their pending predictions
        if (allOut || oversExhausted || chasedTarget) {
          db.prepare(
            "DELETE FROM predictions WHERE match_id = ? AND cycle_number = ? AND innings = ? AND status = 'pending'"
          ).run(this.matchId, match.cycle_number, match.current_innings);
        }

        // 3. Handle innings transition & match completion
        if (match.current_innings === 1 && (allOut || oversExhausted)) {
          endedInnings = 1;
          inningsEndSnapshot = {
            cycleNumber: match.cycle_number,
            innings: 1,
            battingTeam: TEAM_A.name,
            score: scoreSnapshot,
            overs: oversSnapshot,
            runRate: rrSnapshot,
            extras: nextExtrasTotal,
          };

          const target = nextTotalRuns + 1;
          db.prepare(
            `UPDATE matches
             SET current_innings = 2,
                 total_runs = 0,
                 wickets = 0,
                 legal_balls = 0,
                 extras_total = 0,
                 target = ?,
                 innings_one_score = ?,
                 updated_at = datetime('now')
             WHERE id = ?`
          ).run(target, `${scoreSnapshot} (${oversSnapshot})`, this.matchId);

          db.prepare(
            `INSERT INTO match_events (id, match_id, cycle_number, event_type, event_data)
             VALUES (?, ?, ?, 'innings_ended', ?)`
          ).run(
            crypto.randomUUID(),
            this.matchId,
            match.cycle_number,
            JSON.stringify({ innings: 1, score: scoreSnapshot, overs: oversSnapshot, target })
          );
        } else if (match.current_innings === 2 && (allOut || oversExhausted || chasedTarget)) {
          endedInnings = 2;
          matchCompleted = true;
          inningsEndSnapshot = {
            cycleNumber: match.cycle_number,
            innings: 2,
            battingTeam: TEAM_B.name,
            score: scoreSnapshot,
            overs: oversSnapshot,
            runRate: rrSnapshot,
            extras: nextExtrasTotal,
          };

          const targetVal = match.target ?? 0;
          const resultSummary = chasedTarget
            ? `${TEAM_B.name} won by ${config.maxWicketsPerInnings - nextWickets} wickets!`
            : nextTotalRuns === targetVal - 1
            ? 'Match tied!'
            : `${TEAM_A.name} won by ${targetVal - 1 - nextTotalRuns} runs!`;

          db.prepare(
            `UPDATE matches
             SET total_runs = ?,
                 wickets = ?,
                 legal_balls = ?,
                 extras_total = ?,
                 status = 'completed',
                 result_summary = ?,
                 updated_at = datetime('now')
             WHERE id = ?`
          ).run(nextTotalRuns, nextWickets, nextLegalBalls, nextExtrasTotal, resultSummary, this.matchId);

          db.prepare(
            `INSERT INTO match_events (id, match_id, cycle_number, event_type, event_data)
             VALUES (?, ?, ?, 'match_completed', ?)`
          ).run(
            crypto.randomUUID(),
            this.matchId,
            match.cycle_number,
            JSON.stringify({ result: resultSummary, score: scoreSnapshot, overs: oversSnapshot })
          );
        } else {
          db.prepare(
            `UPDATE matches
             SET total_runs = ?,
                 wickets = ?,
                 legal_balls = ?,
                 extras_total = ?,
                 updated_at = datetime('now')
             WHERE id = ?`
          ).run(nextTotalRuns, nextWickets, nextLegalBalls, nextExtrasTotal, this.matchId);
        }

        const insertedRow = db.prepare('SELECT * FROM balls WHERE id = ?').get(ballId) as any;
        persistedBall = serializeBallForApi(insertedRow);
        return {
          persistedBall,
          completedOverNumber,
          scoredCount,
          endedInnings,
          matchCompleted,
          deliveryInput,
          inningsEndSnapshot,
        };
      });

      const {
        persistedBall,
        completedOverNumber,
        scoredCount,
        endedInnings,
        matchCompleted,
        deliveryInput,
        inningsEndSnapshot,
      } = txResult;

      this.lastTickAt = new Date().toISOString();

      // 4. Broadcast ball IMMEDIATELY (never blocked by AI commentary!)
      if (persistedBall) {
        pubsub.publish(`match:${this.matchId}`, persistedBall);
      }

      const latestDetail = getMatchDetail(this.matchId);
      if (latestDetail) {
        pubsub.publish(`match:${this.matchId}`, {
          type: 'match_state',
          match: latestDetail,
        });
      }

      if (completedOverNumber !== null && scoredCount > 0) {
        logger.info('over_predictions_scored', {
          match_id: this.matchId,
          over: completedOverNumber,
          scored_count: scoredCount,
        });
        pubsub.publish(`match:${this.matchId}`, {
          type: 'prediction_scored',
          over: completedOverNumber,
          scored_count: scoredCount,
          leaderboard: getLeaderboard(this.matchId),
        });
      }

      if (endedInnings !== null) {
        logger.info('innings_ended', {
          match_id: this.matchId,
          innings: endedInnings,
          score: inningsEndSnapshot?.score,
          overs: inningsEndSnapshot?.overs,
          match_completed: matchCompleted,
        });
      }

      // 5. Async non-blocking AI commentary generation
      if (deliveryInput) {
        const captured = deliveryInput;
        generateBallCommentary({
          deliveryNumber: captured.deliveryNumber,
          runsBatter: captured.runsBatter,
          extras: captured.extras,
          extraType: captured.extraType,
          totalRuns: captured.totalRuns,
          wicket: captured.wicket,
          wicketType: captured.wicketType,
        })
          .then(({ commentary, source }) => {
            const db = getDb();
            db.prepare(
              'UPDATE balls SET commentary = ?, commentary_source = ? WHERE id = ?'
            ).run(commentary, source, captured.id);

            pubsub.publish(`match:${this.matchId}`, {
              type: 'commentary_update',
              id: captured.id,
              seq: captured.seq,
              commentary,
              commentary_source: source,
            });
          })
          .catch((err) => {
            logger.error('commentary_generation_error', {
              match_id: this.matchId,
              seq: captured.seq,
              error: err,
            });
          });
      }

      // 6. Async AI innings summary highlights (3 grounded highlights)
      if (inningsEndSnapshot) {
        const snap = inningsEndSnapshot;
        const cycleBalls = getCycleBalls(this.matchId, snap.cycleNumber);
        const innBalls = cycleBalls.filter((b) => b.innings === snap.innings);
        const batStats = computeBattingStats(innBalls).sort((a, b) => b.runs - a.runs);
        const bowlStats = computeBowlingStats(innBalls).sort(
          (a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded
        );
        const fours = innBalls.filter((b) => b.runs_batter === 4).length;
        const sixes = innBalls.filter((b) => b.runs_batter === 6).length;

        generateInningsHighlights({
          innings: snap.innings,
          battingTeam: snap.battingTeam,
          score: snap.score,
          overs: snap.overs,
          runRate: snap.runRate,
          topBatter: batStats[0]
            ? { name: batStats[0].name, runs: batStats[0].runs, balls: batStats[0].balls }
            : null,
          topBowler: bowlStats[0]
            ? {
                name: bowlStats[0].name,
                wickets: bowlStats[0].wickets,
                runsConceded: bowlStats[0].runsConceded,
                overs: bowlStats[0].overs,
              }
            : null,
          boundaries: { fours, sixes },
          extras: snap.extras,
        })
          .then(({ highlights, source }) => {
            const payload = {
              innings: snap.innings,
              batting_team: snap.battingTeam,
              score: snap.score,
              overs: snap.overs,
              highlights,
              source,
            };
            const db = getDb();
            db.prepare(
              `INSERT INTO match_events (id, match_id, cycle_number, event_type, event_data)
               VALUES (?, ?, ?, 'innings_summary', ?)`
            ).run(crypto.randomUUID(), this.matchId, snap.cycleNumber, JSON.stringify(payload));

            pubsub.publish(`match:${this.matchId}`, {
              type: 'innings_summary',
              ...payload,
            });
          })
          .catch((err) => {
            logger.error('innings_summary_error', {
              match_id: this.matchId,
              innings: snap.innings,
              error: err,
            });
          });
      }

      return {
        skipped: false,
        ball: persistedBall ?? undefined,
        match: latestDetail,
        overScored: completedOverNumber,
        inningsEnded: endedInnings,
        matchCompleted,
      };
    } finally {
      this.isStepping = false;
    }
  }
}

export const demoSimulator = new MatchSimulator(config.demoMatchId);
