import crypto from 'node:crypto';
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

// Keep secrets strictly on the server; fall back to an ephemeral in-memory secret
// in local/preview environments when JWT_SECRET is not provided.
const fallbackJwtSecret = crypto.randomBytes(32).toString('hex');

export function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed === '*') return '*';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export const config = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  databasePath: process.env.DATABASE_PATH
    ? path.resolve(process.env.DATABASE_PATH)
    : path.resolve(process.cwd(), 'data', 'krikbuzz.db'),
  jwtSecret: process.env.JWT_SECRET?.trim() || fallbackJwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN?.trim() || '7d',
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() || '',
  groqApiKey: process.env.GROQ_API_KEY?.trim() || '',
  aiProvider: (process.env.AI_PROVIDER?.trim().toLowerCase() || 'gemini') as 'gemini' | 'groq' | 'fallback',
  adminEmail: process.env.ADMIN_EMAIL?.trim().toLowerCase() || '',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  adminName: process.env.ADMIN_NAME?.trim() || 'Match Admin',
  simulatorIntervalMs: Math.max(1000, Number(process.env.SIMULATOR_INTERVAL_MS || 2500)),
  allowedOrigins: process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(normalizeOrigin).filter(Boolean)
    : [],
  appUrl: process.env.APP_URL ? normalizeOrigin(process.env.APP_URL) : '',
  demoMatchId: 'demo',
  maxOversPerInnings: Number(process.env.MAX_OVERS_PER_INNINGS || 20),
  maxWicketsPerInnings: 10,
  aws: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID?.trim() || '',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY?.trim() || '',
    region: process.env.AWS_REGION?.trim() || '',
    logGroup: process.env.AWS_LOG_GROUP?.trim() || '',
  },
};
