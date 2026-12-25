import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { config } from './config.ts';
import { logger } from './cloudwatch.ts';
import {
  TEAM_A,
  TEAM_B,
  calculateRunRate,
  formatOvers,
  formatScore,
  generateRealisticDelivery,
  deriveCreaseState,
} from './cricket.ts';

let dbInstance: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;

  const dir = path.dirname(config.databasePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(config.databasePath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');

  migrate(db);
  seedBootstrap(db);
  dbInstance = db;
  logger.info('db_initialized', { database: path.basename(config.databasePath) });
  return db;
}

export function resetDbForTests(customPath: string): DatabaseSync {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // ignore close errors during test teardown
    }
    dbInstance = null;
  }
  config.databasePath = customPath;
  return getDb();
}

export function runInTransaction<T>(fn: (db: DatabaseSync) => T): T {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn(db);
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback errors
    }
    throw error;
  }
}

function migrate(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('fan', 'admin')) DEFAULT 'fan',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      team_a TEXT NOT NULL,
      team_b TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'live',
      current_innings INTEGER NOT NULL DEFAULT 1,
      total_runs INTEGER NOT NULL DEFAULT 0,
      wickets INTEGER NOT NULL DEFAULT 0,
      legal_balls INTEGER NOT NULL DEFAULT 0,
      target INTEGER,
      extras_total INTEGER NOT NULL DEFAULT 0,
      cycle_number INTEGER NOT NULL DEFAULT 1,
      innings_one_score TEXT,
      result_summary TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS balls (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      cycle_number INTEGER NOT NULL DEFAULT 1,
      innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL,
      ball_number INTEGER NOT NULL,
      batsman TEXT NOT NULL,
      bowler TEXT NOT NULL,
      runs_batter INTEGER NOT NULL DEFAULT 0,
      extras INTEGER NOT NULL DEFAULT 0,
      extra_type TEXT,
      total_runs INTEGER NOT NULL DEFAULT 0,
      wicket INTEGER NOT NULL DEFAULT 0,
      wicket_type TEXT,
      is_legal INTEGER NOT NULL DEFAULT 1,
      commentary TEXT NOT NULL DEFAULT '',
      commentary_source TEXT NOT NULL DEFAULT 'pending',
      score_snapshot TEXT NOT NULL DEFAULT '0/0',
      overs_snapshot TEXT NOT NULL DEFAULT '0.0',
      run_rate_snapshot REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
      UNIQUE (match_id, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls (match_id, seq);
    CREATE INDEX IF NOT EXISTS idx_balls_match_cycle_innings_over ON balls (match_id, cycle_number, innings, over_number);

    CREATE TABLE IF NOT EXISTS predictions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      match_id TEXT NOT NULL,
      cycle_number INTEGER NOT NULL DEFAULT 1,
      innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL,
      bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
      points INTEGER,
      actual_runs INTEGER,
      actual_bucket TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'scored')) DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
      UNIQUE (user_id, match_id, cycle_number, innings, over_number)
    );

    CREATE INDEX IF NOT EXISTS idx_predictions_match_lookup ON predictions (match_id, cycle_number, innings, over_number, status);
    CREATE INDEX IF NOT EXISTS idx_predictions_user ON predictions (user_id, match_id);
    CREATE INDEX IF NOT EXISTS idx_predictions_leaderboard ON predictions (match_id, status, user_id);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      match_id TEXT NOT NULL,
      text TEXT NOT NULL,
      moderation_status TEXT NOT NULL CHECK (moderation_status IN ('approved', 'flagged', 'blocked')) DEFAULT 'approved',
      moderation_reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_chat_match_created ON chat_messages (match_id, created_at);

    CREATE TABLE IF NOT EXISTS match_events (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      cycle_number INTEGER NOT NULL DEFAULT 1,
      event_type TEXT NOT NULL,
      event_data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_match_events_match ON match_events (match_id, created_at);

    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function seedBootstrap(db: DatabaseSync) {
  // Secure env-based admin bootstrap (never hardcode plaintext passwords).
  if (config.adminEmail && config.adminPassword) {
    const existing = db.prepare('SELECT id, role FROM users WHERE email = ?').get(config.adminEmail) as
      | { id: string; role: string }
      | undefined;
    if (!existing) {
      const hash = bcrypt.hashSync(config.adminPassword, 10);
      db.prepare(
        'INSERT INTO users (id, name, email, password_hash, role) VALUES (?, ?, ?, ?, ?)'
      ).run(crypto.randomUUID(), config.adminName, config.adminEmail, hash, 'admin');
    } else if (existing.role !== 'admin') {
      const hash = bcrypt.hashSync(config.adminPassword, 10);
      db.prepare('UPDATE users SET role = ?, password_hash = ? WHERE id = ?').run(
        'admin',
        hash,
        existing.id
      );
    }
  }

  // Ensure primary demo match exists immediately with id = 'demo'.
  const demoMatch = db.prepare('SELECT id FROM matches WHERE id = ?').get(config.demoMatchId) as
    | { id: string }
    | undefined;

  if (!demoMatch) {
    db.prepare(
      `INSERT INTO matches (id, name, team_a, team_b, status, current_innings, total_runs, wickets, legal_balls, target, extras_total, cycle_number)
       VALUES (?, ?, ?, ?, 'live', 1, 0, 0, 0, NULL, 0, 1)`
    ).run(
      config.demoMatchId,
      'Krikbuzz Champions Trophy — Match 1',
      TEAM_A.name,
      TEAM_B.name
    );

    // Seed 5 initial legal deliveries so the match centre immediately has live context
    // while Over 2 remains completely open for predictions right on arrival.
    const initialSeeds = [0.65, 0.25, 0.90, 0.35, 0.45];
    let totalRuns = 0;
    let wickets = 0;
    let legalBalls = 0;
    let extrasTotal = 0;
    let seq = 0;
    const seededBalls: Array<{
      over_number: number;
      batsman: string;
      bowler: string;
      runs_batter: number;
      extras: number;
      extra_type: string | null;
      wicket: number;
      is_legal: number;
    }> = [];

    for (const r of initialSeeds) {
      seq += 1;
      const crease = deriveCreaseState(1, seededBalls, legalBalls);
      const outcome = generateRealisticDelivery(1, wickets, r);
      const isLegal = outcome.isLegal ? 1 : 0;
      const nextLegal = legalBalls + isLegal;
      const overNumber = Math.floor(legalBalls / 6) + 1;
      const ballNumber = isLegal ? (legalBalls % 6) + 1 : (legalBalls % 6);

      totalRuns += outcome.totalRuns;
      extrasTotal += outcome.extras;
      if (outcome.wicket) wickets += 1;
      legalBalls = nextLegal;

      const scoreSnapshot = formatScore(totalRuns, wickets);
      const oversSnapshot = formatOvers(legalBalls);
      const rrSnapshot = calculateRunRate(totalRuns, legalBalls);
      const fallbackText =
        outcome.wicket
          ? `Wicket! ${crease.striker} departs (${outcome.wicketType}).`
          : outcome.runsBatter === 6
          ? `Massive six off ${crease.bowler}! Clean strike over long-on.`
          : outcome.runsBatter === 4
          ? `Cracking boundary off ${crease.bowler}, timed neatly through the gap.`
          : outcome.runsBatter === 0 && outcome.extras === 0
          ? `Tight dot ball from ${crease.bowler}, right on the money.`
          : `${outcome.totalRuns} run${outcome.totalRuns === 1 ? '' : 's'} taken to keep the board ticking.`;

      db.prepare(
        `INSERT INTO balls (
          id, match_id, seq, cycle_number, innings, over_number, ball_number,
          batsman, bowler, runs_batter, extras, extra_type, total_runs,
          wicket, wicket_type, is_legal, commentary, commentary_source,
          score_snapshot, overs_snapshot, run_rate_snapshot
        ) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'fallback', ?, ?, ?)`
      ).run(
        crypto.randomUUID(),
        config.demoMatchId,
        seq,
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
        fallbackText,
        scoreSnapshot,
        oversSnapshot,
        rrSnapshot
      );

      seededBalls.push({
        over_number: overNumber,
        batsman: crease.striker,
        bowler: crease.bowler,
        runs_batter: outcome.runsBatter,
        extras: outcome.extras,
        extra_type: outcome.extraType,
        wicket: outcome.wicket ? 1 : 0,
        is_legal: isLegal,
      });
    }

    db.prepare(
      `UPDATE matches
       SET total_runs = ?, wickets = ?, legal_balls = ?, extras_total = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(totalRuns, wickets, legalBalls, extrasTotal, config.demoMatchId);

    db.prepare(
      `INSERT INTO match_events (id, match_id, cycle_number, event_type, event_data)
       VALUES (?, ?, 1, 'match_started', ?)`
    ).run(
      crypto.randomUUID(),
      config.demoMatchId,
      JSON.stringify({ team_a: TEAM_A.name, team_b: TEAM_B.name, format: 'T20' })
    );
  }
}

export function getMaxSeqForMatch(matchId: string): number {
  const db = getDb();
  const row = db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM balls WHERE match_id = ?')
    .get(matchId) as { max_seq: number } | undefined;
  return row ? Number(row.max_seq) : 0;
}

export function hasAnyAdmin(): boolean {
  const db = getDb();
  const row = db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'").get() as
    | { cnt: number }
    | undefined;
  return (row?.cnt ?? 0) > 0;
}
