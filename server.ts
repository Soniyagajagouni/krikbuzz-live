import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { config } from './server/config.ts';
import { getDb } from './server/db.ts';
import { apiRouter } from './server/routes.ts';
import { attachWebSocketServer } from './server/ws.ts';
import { demoSimulator } from './server/simulator.ts';

async function bootstrap() {
  // Initialize DB schema & demo match immediately on boot
  getDb();

  const app = express();
  app.set('trust proxy', 1);

  // Explicit CORS configuration (avoid wildcard origin on authenticated endpoints)
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (config.allowedOrigins.length === 0) {
          // Same-origin / local preview flexibility when ALLOWED_ORIGINS is not pinned
          return callback(null, true);
        }
        if (config.allowedOrigins.includes(origin) || origin === config.appUrl) {
          return callback(null, true);
        }
        return callback(new Error('Origin not allowed by CORS'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    })
  );

  app.use(express.json({ limit: '256kb' }));

  // Mount API routes
  app.use('/api', apiRouter);

  // Central API error handler
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[server] unhandled error:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'An unexpected server error occurred.' });
    }
  });

  const server = http.createServer(app);
  attachWebSocketServer(server);

  const isProd = config.nodeEnv === 'production';
  const distDir = path.resolve(process.cwd(), 'dist');

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: {
          server,
          path: '/__vite_hmr',
        },
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
        return next();
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(config.port, '0.0.0.0', () => {
    console.log(
      JSON.stringify({
        event: 'server_started',
        port: config.port,
        env: config.nodeEnv,
        demo_match: config.demoMatchId,
        simulator_interval_ms: config.simulatorIntervalMs,
      })
    );
    // Start always-live background simulator independently of HTTP clients
    if (process.env.DISABLE_SIMULATOR !== 'true') {
      demoSimulator.start();
    }
  });

  const shutdown = () => {
    demoSimulator.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('[server] fatal startup error:', err);
  process.exit(1);
});
