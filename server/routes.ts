import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { config } from './config.ts';
import { getDb, hasAnyAdmin } from './db.ts';
import { hashPassword, requireAdmin, requireAuth, signToken, verifyPassword, type AuthedRequest } from './auth.ts';
import { pubsub } from './pubsub.ts';
import { formatGroundedMatchAnswer, moderateChatMessage } from './ai.ts';
import {
  getBallsSince,
  getLeaderboard,
  getMatchDetail,
  getMatchRow,
  queryGroundedMatchStats,
  serializeBallForApi,
} from './matchQueries.ts';
import { getConnectedClientCount } from './ws.ts';
import { demoSimulator } from './simulator.ts';
import { logger } from './cloudwatch.ts';
import {
  PredictionError,
  getOpenOverState,
  getUserPredictions,
  submitPredictionAtomic,
} from './predictions.ts';
import { ClimateError, climateService } from './climate.ts';

export const apiRouter = Router();

const signupSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address.').max(180),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(128),
  name: z.string().trim().min(2, 'Display name must be at least 2 characters.').max(64),
});

const loginSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address.').max(180),
  password: z.string().min(1, 'Password is required.').max(128),
});

const predictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1),
  bucket: z.enum(['0-5', '6-10', '11+']),
});

const chatSchema = z.object({
  text: z.string().trim().min(1, 'Message cannot be empty.').max(400, 'Message must be 400 characters or fewer.'),
});

const askSchema = z.object({
  question: z.string().trim().min(2, 'Please enter a question.').max(300, 'Question is too long.'),
});

const simulateActionSchema = z
  .object({
    action: z.enum(['step', 'start', 'pause', 'resume', 'reset_cycle']).optional(),
  })
  .optional();

// Health check
apiRouter.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok' });
});

// Check whether an admin account has been configured (for safe first-run claim UX)
apiRouter.get('/auth/admin-status', (_req: Request, res: Response) => {
  res.json({
    hasAdmin: hasAnyAdmin(),
    envConfigured: Boolean(config.adminEmail && config.adminPassword),
  });
});

// Auth: Signup (ALWAYS role = 'fan')
apiRouter.post('/auth/signup', (req: Request, res: Response) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid signup data.' });
    return;
  }

  const email = parsed.data.email.toLowerCase();
  const db = getDb();
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    res.status(409).json({ error: 'An account with this email already exists.' });
    return;
  }

  const id = crypto.randomUUID();
  const passwordHash = hashPassword(parsed.data.password);
  db.prepare(
    "INSERT INTO users (id, name, email, password_hash, role) VALUES (?, ?, ?, ?, 'fan')"
  ).run(id, parsed.data.name, email, passwordHash);

  const user = { id, name: parsed.data.name, email, role: 'fan' as const };
  const token = signToken(user);
  logger.info('auth_signup', { user_id: user.id, role: user.role });
  res.status(201).json({ token, user });
});

// Auth: Login
apiRouter.post('/auth/login', (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid login data.' });
    return;
  }

  const email = parsed.data.email.toLowerCase();
  const db = getDb();
  const row = db
    .prepare('SELECT id, name, email, password_hash, role FROM users WHERE email = ?')
    .get(email) as
    | { id: string; name: string; email: string; password_hash: string; role: 'fan' | 'admin' }
    | undefined;

  if (!row || !verifyPassword(parsed.data.password, row.password_hash)) {
    logger.warn('auth_login_failed', { reason: 'invalid_credentials' });
    res.status(401).json({ error: 'Invalid email or password.' });
    return;
  }

  const user = { id: row.id, name: row.name, email: row.email, role: row.role };
  const token = signToken(user);
  logger.info('auth_login_success', { user_id: user.id, role: user.role });
  res.json({ token, user });
});

// Auth: Current user profile + prediction stats
apiRouter.get('/auth/me', requireAuth, (req: AuthedRequest, res: Response) => {
  const user = req.user!;
  const db = getDb();
  const stats = db
    .prepare(
      `SELECT
         COUNT(*) AS total_predictions,
         COALESCE(SUM(CASE WHEN status = 'scored' THEN 1 ELSE 0 END), 0) AS scored_predictions,
         COALESCE(SUM(CASE WHEN status = 'scored' AND points = 10 THEN 1 ELSE 0 END), 0) AS exact_predictions,
         COALESCE(SUM(CASE WHEN status = 'scored' AND points = 3 THEN 1 ELSE 0 END), 0) AS adjacent_predictions,
         COALESCE(SUM(CASE WHEN status = 'scored' AND points > 0 THEN 1 ELSE 0 END), 0) AS correct_predictions,
         COALESCE(SUM(CASE WHEN status = 'scored' THEN points ELSE 0 END), 0) AS total_points
       FROM predictions
       WHERE user_id = ? AND match_id = ?`
    )
    .get(user.id, config.demoMatchId) as Record<string, number>;

  const board = getLeaderboard(config.demoMatchId);
  const myRank = board.find((e) => e.user_id === user.id)?.rank ?? null;

  res.json({
    user,
    stats: {
      total_predictions: Number(stats.total_predictions ?? 0),
      scored_predictions: Number(stats.scored_predictions ?? 0),
      exact_predictions: Number(stats.exact_predictions ?? 0),
      adjacent_predictions: Number(stats.adjacent_predictions ?? 0),
      correct_predictions: Number(stats.correct_predictions ?? 0),
      total_points: Number(stats.total_points ?? 0),
      rank: myRank,
    },
  });
});

// List matches
apiRouter.get('/matches', (_req: Request, res: Response) => {
  const db = getDb();
  const rows = db.prepare('SELECT id FROM matches ORDER BY created_at ASC').all() as Array<{ id: string }>;
  const matches = rows.map((r) => getMatchDetail(r.id)).filter(Boolean);
  res.json({ matches });
});

// Match detail
apiRouter.get('/matches/:id', (req: Request, res: Response) => {
  const matchId = String(req.params.id);
  const detail = getMatchDetail(matchId);
  if (!detail) {
    res.status(404).json({ error: 'Match not found.' });
    return;
  }
  res.json({
    ...detail,
    simulator: matchId === config.demoMatchId ? demoSimulator.getStatus() : null,
    connected_clients: getConnectedClientCount(matchId),
  });
});

// Balls replay endpoint: GET /api/matches/:id/balls?since=0
apiRouter.get('/matches/:id/balls', (req: Request, res: Response) => {
  const matchId = String(req.params.id);
  if (!getMatchRow(matchId)) {
    res.status(404).json({ error: 'Match not found.' });
    return;
  }
  const sinceRaw = req.query.since;
  const since = typeof sinceRaw === 'string' ? Number.parseInt(sinceRaw, 10) : 0;
  const safeSince = Number.isFinite(since) && since >= 0 ? since : 0;
  const balls = getBallsSince(matchId, safeSince).map(serializeBallForApi);
  res.json({ balls });
});

// Predictions: list user's predictions + current over lock info
apiRouter.get('/matches/:id/predictions', requireAuth, (req: AuthedRequest, res: Response) => {
  const matchId = String(req.params.id);
  const match = getMatchRow(matchId);
  if (!match) {
    res.status(404).json({ error: 'Match not found.' });
    return;
  }

  const limitRaw = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 100;
  const db = getDb();
  const predictions = getUserPredictions(req.user!.id, matchId, limitRaw);
  const openState = getOpenOverState(db, match);

  res.json({
    predictions,
    cycle_number: match.cycle_number,
    current_innings: openState.current_innings,
    current_over: openState.current_over,
    next_open_over: openState.next_open_over,
    balls_remaining_in_over: openState.balls_remaining_in_over,
    match_status: openState.match_status,
  });
});

// Predictions: create prediction (POST /api/matches/:id/predictions)
// Predictions are strictly immutable once locked (no PUT/PATCH/DELETE route).
apiRouter.post('/matches/:id/predictions', requireAuth, (req: AuthedRequest, res: Response) => {
  const matchId = String(req.params.id);

  const parsed = predictionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid prediction payload.' });
    return;
  }

  try {
    const prediction = submitPredictionAtomic(req.user!.id, matchId, parsed.data);
    logger.info('prediction_created', {
      match_id: matchId,
      user_id: req.user!.id,
      cycle_number: prediction.cycle_number,
      innings: prediction.innings,
      over: prediction.over,
      bucket: prediction.bucket,
    });
    res.status(201).json({ prediction });
  } catch (err) {
    if (err instanceof PredictionError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    throw err;
  }
});

// Leaderboard
apiRouter.get('/matches/:id/leaderboard', (req: Request, res: Response) => {
  const matchId = String(req.params.id);
  if (!getMatchRow(matchId)) {
    res.status(404).json({ error: 'Match not found.' });
    return;
  }
  const limitRaw = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 100;
  res.json({ leaderboard: getLeaderboard(matchId, limitRaw) });
});

// Chat messages history
apiRouter.get('/matches/:id/chat', (req: Request, res: Response) => {
  const matchId = String(req.params.id);
  if (!getMatchRow(matchId)) {
    res.status(404).json({ error: 'Match not found.' });
    return;
  }
  const db = getDb();
  const limitRaw = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 50;
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, limitRaw), 100) : 50;

  const rows = db
    .prepare(
      `SELECT c.id, c.user_id, u.name AS user_name, u.role AS user_role, c.text, c.moderation_status, c.created_at
       FROM chat_messages c
       INNER JOIN users u ON u.id = c.user_id
       WHERE c.match_id = ? AND c.moderation_status = 'approved'
       ORDER BY c.created_at DESC
       LIMIT ?`
    )
    .all(matchId, limit) as Array<Record<string, unknown>>;

  res.json({ messages: rows.reverse() });
});

// Post chat message (protected, rate-limited 5 / 10s, moderated -> HTTP 422 if blocked)
apiRouter.post('/matches/:id/chat', requireAuth, async (req: AuthedRequest, res: Response) => {
  const matchId = String(req.params.id);
  if (!getMatchRow(matchId)) {
    res.status(404).json({ error: 'Match not found.' });
    return;
  }

  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid message.' });
    return;
  }

  // Sliding-window rate limit: 5 messages per user per 10 seconds
  const limit = pubsub.checkRateLimit(`chat:${req.user!.id}`, 5, 10000);
  if (!limit.allowed) {
    const retrySec = Math.ceil(limit.retryAfterMs / 1000);
    logger.warn('chat_rate_limited', {
      match_id: matchId,
      user_id: req.user!.id,
      retry_after_seconds: retrySec,
    });
    res.setHeader('Retry-After', String(retrySec));
    res.status(429).json({
      error: `Rate limit reached: maximum 5 messages per 10 seconds. Please wait ${retrySec}s.`,
      retry_after_seconds: retrySec,
    });
    return;
  }

  // Moderate BEFORE saving or broadcasting
  const moderation = await moderateChatMessage(parsed.data.text);
  if (!moderation.allowed) {
    // Log blocked attempt internally without broadcasting
    const db = getDb();
    db.prepare(
      `INSERT INTO chat_messages (id, user_id, match_id, text, moderation_status, moderation_reason)
       VALUES (?, ?, ?, ?, 'blocked', ?)`
    ).run(crypto.randomUUID(), req.user!.id, matchId, parsed.data.text, moderation.reason);

    logger.warn('chat_message_blocked', {
      match_id: matchId,
      user_id: req.user!.id,
      reason: moderation.reason,
      source: moderation.source,
    });

    res.status(422).json({
      error: moderation.reason || 'Message blocked by moderation.',
      moderation_status: 'blocked',
      source: moderation.source,
    });
    return;
  }

  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const db = getDb();
  db.prepare(
    `INSERT INTO chat_messages (id, user_id, match_id, text, moderation_status, created_at)
     VALUES (?, ?, ?, ?, 'approved', ?)`
  ).run(id, req.user!.id, matchId, parsed.data.text, createdAt);

  const payload = {
    type: 'chat',
    id,
    match_id: matchId,
    user_id: req.user!.id,
    user_name: req.user!.name,
    user_role: req.user!.role,
    text: parsed.data.text,
    moderation_status: 'approved',
    created_at: createdAt,
  };

  pubsub.publish(`match:${matchId}`, payload);
  res.status(201).json({ message: payload });
});

// Ask the Match (grounded SQL + LLM natural-language formatter)
apiRouter.post('/matches/:id/ask', async (req: Request, res: Response) => {
  const matchId = String(req.params.id);
  if (!getMatchRow(matchId)) {
    res.status(404).json({ error: 'Match not found.' });
    return;
  }

  const parsed = askSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid question.' });
    return;
  }

  const stats = queryGroundedMatchStats(matchId, parsed.data.question);
  const formatted = await formatGroundedMatchAnswer(parsed.data.question, stats);

  logger.info('ask_match_query', {
    match_id: matchId,
    intent: stats.intent,
    grounded: stats.available,
    source: formatted.source,
  });

  res.json({
    answer: formatted.answer,
    grounded: stats.available,
    intent: stats.intent,
    source: formatted.source,
    facts: stats.available ? stats.facts : undefined,
  });
});

// Simulator manual trigger & controls (ADMIN ONLY)
apiRouter.post('/matches/:id/simulate', requireAdmin, async (req: AuthedRequest, res: Response) => {
  const matchId = String(req.params.id);
  if (matchId !== config.demoMatchId) {
    res.status(404).json({ error: 'Simulator is only configured for match "demo".' });
    return;
  }

  const parsed = simulateActionSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid simulator action.' });
    return;
  }

  const action = parsed.data?.action ?? 'step';
  logger.info('admin_simulator_action', {
    match_id: matchId,
    admin_id: req.user!.id,
    action,
  });
  if (action === 'start') {
    demoSimulator.start();
    res.json({ status: demoSimulator.getStatus(), match: getMatchDetail(matchId) });
    return;
  }
  if (action === 'pause') {
    demoSimulator.pause();
    res.json({ status: demoSimulator.getStatus(), match: getMatchDetail(matchId) });
    return;
  }
  if (action === 'resume') {
    demoSimulator.resume();
    res.json({ status: demoSimulator.getStatus(), match: getMatchDetail(matchId) });
    return;
  }
  if (action === 'reset_cycle') {
    demoSimulator.startNewCycle();
    res.json({ status: demoSimulator.getStatus(), match: getMatchDetail(matchId) });
    return;
  }

  const result = await demoSimulator.stepOnce();
  res.json({
    simulated: !result.skipped,
    ball: result.ball ?? null,
    match: result.match ?? getMatchDetail(matchId),
    over_scored: result.overScored ?? null,
    innings_ended: result.inningsEnded ?? null,
    match_completed: result.matchCompleted ?? false,
    status: demoSimulator.getStatus(),
  });
});

// Admin overview endpoint (ADMIN ONLY)
apiRouter.get('/matches/:id/admin', requireAdmin, (req: AuthedRequest, res: Response) => {
  const matchId = String(req.params.id);
  const match = getMatchDetail(matchId);
  if (!match) {
    res.status(404).json({ error: 'Match not found.' });
    return;
  }

  const db = getDb();
  const counts = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM users) AS users_count,
         (SELECT COUNT(*) FROM balls WHERE match_id = ?) AS balls_count,
         (SELECT COUNT(*) FROM predictions WHERE match_id = ?) AS predictions_count,
         (SELECT COUNT(*) FROM chat_messages WHERE match_id = ? AND moderation_status = 'approved') AS approved_messages,
         (SELECT COUNT(*) FROM chat_messages WHERE match_id = ? AND moderation_status = 'blocked') AS blocked_messages`
    )
    .get(matchId, matchId, matchId, matchId) as Record<string, number>;

  const events = db
    .prepare(
      `SELECT id, cycle_number, event_type, event_data, created_at
       FROM match_events
       WHERE match_id = ?
       ORDER BY created_at DESC
       LIMIT 20`
    )
    .all(matchId) as Array<{
    id: string;
    cycle_number: number;
    event_type: string;
    event_data: string;
    created_at: string;
  }>;

  res.json({
    match,
    simulator: demoSimulator.getStatus(),
    connected_clients: getConnectedClientCount(matchId),
    counts: {
      users: Number(counts.users_count ?? 0),
      balls: Number(counts.balls_count ?? 0),
      predictions: Number(counts.predictions_count ?? 0),
      approved_messages: Number(counts.approved_messages ?? 0),
      blocked_messages: Number(counts.blocked_messages ?? 0),
    },
    ai_provider: {
      configured: config.aiProvider,
      gemini_key_present: Boolean(config.geminiApiKey),
      groq_key_present: Boolean(config.groqApiKey),
    },
    events: events.map((ev) => {
      let data: unknown = {};
      try {
        data = JSON.parse(ev.event_data);
      } catch {
        data = {};
      }
      return { ...ev, event_data: data };
    }),
  });
});

// =============================================================================
// Krikbuzz Climate Insights — Public Anonymous Amazon S3 (CSIRO CAFE60)
// =============================================================================

apiRouter.get('/climate/status', async (req: Request, res: Response) => {
  try {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const status = await climateService.getStatus(refresh);
    res.json(status);
  } catch (err) {
    logger.warn('climate_status_route_error', {
      message: err instanceof Error ? err.message : 'unknown_error',
    });
    res.status(503).json({
      connected: false,
      status: 'unavailable',
      list_objects_permitted: false,
      anonymous_access: true,
      credentials_required: false,
      error: 'Unable to verify Amazon S3 connectivity right now.',
    });
  }
});

apiRouter.get('/climate/dataset', async (req: Request, res: Response) => {
  try {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const dataset = await climateService.getDataset(refresh);
    res.json(dataset);
  } catch (err) {
    logger.warn('climate_dataset_route_error', {
      message: err instanceof Error ? err.message : 'unknown_error',
    });
    res.status(503).json({
      error: 'Unable to load CAFE60 dataset metadata right now.',
    });
  }
});

apiRouter.get('/climate/objects', async (req: Request, res: Response) => {
  try {
    const data = await climateService.listObjects(req.query as Record<string, unknown>);
    res.json(data);
  } catch (err) {
    if (err instanceof ClimateError) {
      res.status(err.httpStatus).json({
        error: err.message,
        code: err.code,
        s3_http_status: err.s3HttpStatus,
        request_id: err.requestId,
      });
      return;
    }
    logger.warn('climate_objects_route_error', {
      message: err instanceof Error ? err.message : 'unknown_error',
    });
    res.status(503).json({
      error: 'Unable to retrieve objects from the public Amazon S3 bucket right now.',
      code: 'unavailable',
    });
  }
});
