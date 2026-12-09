import { NestFactory } from "@nestjs/core";
import { ConfigService } from "@nestjs/config";
import helmet from "helmet";
import { createProxyMiddleware } from "http-proxy-middleware";
import type { Request, Response } from "express";
import { AppModule } from "./app.module";

const startedAt = new Date().toISOString();

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const config = app.get(ConfigService);

  const corsOrigin = (config.get<string>("CORS_ORIGIN") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  app.enableCors({
    origin: corsOrigin.length ? corsOrigin : false,
    credentials: true
  });
  app.use(helmet());

  // P6: the gateway is deprecated. The web app talks to the API directly and the API serves WebSockets itself.
  // Every request still arriving here is counted and logged so the "zero traffic for 7 days" retirement check is factual.
  let deprecatedHits = 0;
  app.use((req: Request, res: Response, next: () => void) => {
    if (req.path !== "/health" && !req.path.startsWith("/health/") && req.path !== "/deprecation-stats") {
      deprecatedHits += 1;
      res.setHeader("Deprecation", "true");
      res.setHeader("Link", '<https://github.com/F-AI-SAL/foodengineering/blob/main/docs/runbooks/realtime.md>; rel="deprecation"');
      if (deprecatedHits === 1 || deprecatedHits % 100 === 0) {
        // eslint-disable-next-line no-console
        console.warn(`gateway.deprecated_traffic total=${deprecatedHits} last=${req.method} ${req.path}`);
      }
    }
    next();
  });
  app.use("/deprecation-stats", (_req: Request, res: Response) => res.json({ deprecated: true, requestsSinceStart: deprecatedHits, startedAt }));

  const upstream = config.get<string>("UPSTREAM_API_URL") ?? "http://localhost:4000";
  const notificationsUrl = config.get<string>("NOTIFICATIONS_URL");
  const realtimeUrl = config.get<string>("REALTIME_URL");
  const timeoutMs = Number(config.get<string>("REQUEST_TIMEOUT_MS") ?? "8000");

  const proxy = createProxyMiddleware({
    target: upstream,
    changeOrigin: true,
    ws: true,
    proxyTimeout: timeoutMs,
    pathRewrite: { "^/api": "" },
    on: {
      error: (_err, _req, res) => {
        const response = res as Response;
        if (!response.headersSent) {
          response.status(502).json({ message: "Upstream unavailable" });
        }
      }
    }
  });

  if (notificationsUrl) {
    const notificationsProxy = createProxyMiddleware({
      target: notificationsUrl,
      changeOrigin: true,
      proxyTimeout: timeoutMs,
      pathRewrite: { "^/api/notifications": "/notifications" },
      on: {
        error: (_err, _req, res) => {
          const response = res as Response;
          if (!response.headersSent) {
            response.status(502).json({ message: "Notifications service unavailable" });
          }
        }
      }
    });
    app.use("/api/notifications", (req: Request, res: Response, next: () => void) =>
      notificationsProxy(req, res, next)
    );
  }

  if (realtimeUrl) {
    const realtimeProxy = createProxyMiddleware({
      target: realtimeUrl,
      changeOrigin: true,
      ws: true,
      proxyTimeout: timeoutMs,
      on: {
        error: (_err, _req, res) => {
          const response = res as Response;
          if (!response.headersSent) {
            response.status(502).json({ message: "Realtime service unavailable" });
          }
        }
      }
    });
    app.use("/ws", (req: Request, res: Response, next: () => void) => realtimeProxy(req, res, next));
  }

  app.use("/api", (req: Request, res: Response, next: () => void) => proxy(req, res, next));

  const port = Number(config.get<string>("PORT") ?? "4010");
  await app.listen(port);
}

bootstrap();
