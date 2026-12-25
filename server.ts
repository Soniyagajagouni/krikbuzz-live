import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { config, normalizeOrigin } from './server/config.ts';
import { logger } from './server/cloudwatch.ts';
import { getDb } from './server/db.ts';
import { apiRouter } from './server/routes.ts';
import { attachWebSocketServer } from './server/ws.ts';
import { demoSimulator } from './server/simulator.ts';

async function bootstrap() {
  // Initialize DB schema & demo match immediately on boot
  getDb();

  const app = express();
  app.set('trust proxy', 1);

  const corsBaseOptions = {
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  };

  // Explicit CORS configuration: allow same-origin (including reverse-proxied hosts),
  // configured ALLOWED_ORIGINS / APP_URL, and deny unknown cross-origin requests
  // cleanly instead of throwing an unhandled 500 error.
  app.use(
    cors((req, callback) => {
      const originHeader = req.headers.origin;
      if (!originHeader) {
        return callback(null, { ...corsBaseOptions, origin: true, credentials: true });
      }

      const normalizedOrigin = normalizeOrigin(originHeader);
      const isWildcard = config.allowedOrigins.includes('*');
      const isExplicitlyAllowed =
        config.allowedOrigins.length === 0 ||
        config.allowedOrigins.includes(normalizedOrigin) ||
        (Boolean(config.appUrl) && normalizedOrigin === config.appUrl);

      let isSameOrigin = false;
      try {
        const originHost = new URL(normalizedOrigin).host.toLowerCase();
        const forwardedHostHeader = req.headers['x-forwarded-host'];
        const forwardedHosts = (
          Array.isArray(forwardedHostHeader) ? forwardedHostHeader : [forwardedHostHeader || '']
        )
          .flatMap((h) => h.split(','))
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean);
        const directHost = (req.headers.host || '').trim().toLowerCase();
        isSameOrigin = originHost === directHost || forwardedHosts.includes(originHost);
      } catch {
        isSameOrigin = false;
      }

      if (isExplicitlyAllowed || isSameOrigin) {
        return callback(null, { ...corsBaseOptions, origin: true, credentials: true });
      }

      if (isWildcard) {
        return callback(null, { ...corsBaseOptions, origin: '*', credentials: false });
      }

      logger.warn('cors_origin_denied', {
        origin: normalizedOrigin,
        method: req.method,
        path: req.originalUrl?.split('?')[0] || req.url,
      });
      return callback(null, { ...corsBaseOptions, origin: false });
    })
  );

  app.use(express.json({ limit: '256kb' }));

  // Log API errors (4xx/5xx) without recording request bodies or auth headers
  app.use('/api', (req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
      if (res.statusCode >= 400) {
        const level = res.statusCode >= 500 ? 'error' : 'warn';
        logger[level]('api_error_response', {
          method: req.method,
          path: req.originalUrl?.split('?')[0] || req.path,
          status_code: res.statusCode,
          duration_ms: Date.now() - startedAt,
        });
      }
    });
    next();
  });

  // Mount API routes
  app.use('/api', apiRouter);

  // Central API error handler
  app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    logger.error('server_unhandled_error', {
      method: req.method,
      path: req.originalUrl?.split('?')[0] || req.path,
      error: err,
    });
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
    const cw = logger.getStatus();
    logger.info('server_started', {
      port: config.port,
      demo_match: config.demoMatchId,
      simulator_interval_ms: config.simulatorIntervalMs,
      cloudwatch_enabled: cw.enabled,
      cloudwatch_region: cw.region,
      cloudwatch_log_group: cw.log_group,
    });
    // Start always-live background simulator independently of HTTP clients
    if (process.env.DISABLE_SIMULATOR !== 'true') {
      demoSimulator.start();
    }
  });

  process.on('unhandledRejection', (reason) => {
    logger.error('process_unhandled_rejection', { error: reason });
  });

  process.on('uncaughtException', (err) => {
    logger.error('process_uncaught_exception', { error: err });
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server_shutdown_started', { signal });
    demoSimulator.stop();
    server.close(async () => {
      await logger.shutdown();
      process.exit(0);
    });
    // Ensure process exits even if keep-alive sockets linger
    const forceTimer = setTimeout(async () => {
      await logger.shutdown();
      process.exit(0);
    }, 5000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch(async (err) => {
  logger.error('server_fatal_startup_error', { error: err });
  await logger.shutdown();
  process.exit(1);
});
