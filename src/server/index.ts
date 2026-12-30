import { join } from "node:path";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { z } from "zod";
import { authRoutes, protectRoutes } from "./auth.ts";
import { catalogRoutes } from "./catalog.ts";
import { connect, migrate, type Db } from "./db.ts";
import { AppError } from "./errors.ts";
import { reportRoutes } from "./reports.ts";
import { salesRoutes, shiftRoutes } from "./sales.ts";

export { createOwner } from "./auth.ts";
export { audit, connect, migrate, type Db, type Tx } from "./db.ts";
export { AppError, notFound } from "./errors.ts";

export interface ServerOptions {
  databaseUrl: string;
  /** False only when the app is served over plain http on a private network. */
  secureCookies: boolean;
  /** Set when a reverse proxy sits in front, so rate limits see the real client address. */
  trustProxy?: boolean;
  /** Folder with the built web app. */
  webRoot?: string;
  /** The product's own tables, applied after the core's. */
  migrations?: { name: string; dir: string };
  /** The product's own routes. Each /api route must declare config.permission. */
  routes?: (app: FastifyInstance, sql: Db) => void;
  logger?: boolean;
}

export async function createServer(options: ServerOptions): Promise<{ app: FastifyInstance; sql: Db }> {
  const sql = connect(options.databaseUrl);
  await migrate(sql, options.migrations);

  const app = Fastify({
    logger: options.logger ?? true,
    // Believe only the proxy next to us. Trusting the whole X-Forwarded-For chain lets a client invent its own address.
    trustProxy: options.trustProxy ? (_address: string, hop: number) => hop === 0 : false,
    bodyLimit: 256 * 1024,
  });
  app.addHook("onClose", () => sql.end({ timeout: 5 }));

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"], fontSrc: ["'self'", "data:"], imgSrc: ["'self'", "data:"], objectSrc: ["'none'"],
        baseUri: ["'none'"], formAction: ["'self'"], frameAncestors: ["'none'"],
      },
    },
    strictTransportSecurity: options.secureCookies,
  });
  await app.register(cookie);
  await app.register(rateLimit, { max: 600, timeWindow: "1 minute" });

  app.setErrorHandler((error: FastifyError | AppError | z.ZodError, req, reply) => {
    const send = (status: number, code: string, message: string) => reply.code(status).send({ code, message });
    if (error instanceof AppError) return send(error.status, error.code, error.message);
    if (error instanceof z.ZodError) {
      const issue = error.issues[0]!;
      return send(400, "invalid", [issue.path.join("."), issue.message].filter(Boolean).join(": "));
    }
    if ("code" in error && error.code === "23505") return send(409, "duplicate", "That code or barcode is already in use");
    if ("statusCode" in error && error.statusCode && error.statusCode < 500) {
      return send(error.statusCode, error.statusCode === 429 ? "slow_down" : "invalid", error.message);
    }
    req.log.error(error);
    return send(500, "server_error", "Something went wrong on the server. Nothing was saved.");
  });

  protectRoutes(app, sql);
  app.get("/api/health", { config: { permission: "public" } }, async () => {
    await sql`select 1`;
    return { ok: true };
  });
  authRoutes(app, sql, options.secureCookies);
  catalogRoutes(app, sql);
  salesRoutes(app, sql);
  shiftRoutes(app, sql);
  reportRoutes(app, sql);
  options.routes?.(app, sql);

  const { webRoot } = options;
  if (webRoot) {
    await app.register(fastifyStatic, {
      root: webRoot,
      setHeaders: (reply, path) => {
        // Built assets have a content hash in their name; everything else must be checked each time.
        reply.header("cache-control", path.startsWith(join(webRoot, "assets")) ? "public, max-age=31536000, immutable" : "no-cache");
      },
      cacheControl: false,
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (webRoot && req.method === "GET" && !req.url.startsWith("/api/")) return reply.sendFile("index.html");
    return reply.code(404).send({ code: "not_found", message: "Not found" });
  });
  return { app, sql };
}
