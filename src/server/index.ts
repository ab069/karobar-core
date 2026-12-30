import { join } from "node:path";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { z } from "zod";
import { mergeRoles, type Roles } from "../shared/index.ts";
import { authRoutes, protectRoutes } from "./auth.ts";
import { catalogRoutes } from "./catalog.ts";
import { customerRoutes, type CustomerReach } from "./customers.ts";
import { connect, migrate, type Db } from "./db.ts";
import { AppError, explain } from "./errors.ts";
import { printRoutes } from "./printing.ts";
import { reportRoutes } from "./reports.ts";
import { salesRoutes, type OnSale } from "./sales.ts";
import { shiftRoutes } from "./shifts.ts";

/** Argon2id, for a product with PINs of its own. */
export { hash, verify } from "@node-rs/argon2";
export { createOwner } from "./auth.ts";
export { createItem, itemColumns, updateItem } from "./catalog.ts";
export { dayRange, getSettings, idParam, inDays, MAX_MONEY, money, visibleBranch } from "./common.ts";
export { lockCustomer, takePayment, type CustomerPayment, type CustomerReach } from "./customers.ts";
export { audit, connect, migrate, type Db, type Tx } from "./db.ts";
export { alreadySaved, AppError, explain, notFound } from "./errors.ts";
export { createOwnerFromTerminal, serve, type Product } from "./run.ts";
export { billInput, charge, getSale, paymentInput, type Charge, type ChargeLine, type OnSale } from "./sales.ts";
export { openShift } from "./shifts.ts";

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
  /** The product's own roles, and what they add to the core's owner, manager and cashier. */
  roles?: Roles;
  /** Runs in the transaction of every sale or refund made at the till. */
  onSale?: OnSale;
  /** Set it when branches must not see each other's customers. */
  customers?: CustomerReach;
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
      return send(400, "invalid", explain(error));
    }
    if ("code" in error && error.code === "23505") return send(409, "duplicate", "That name, code or barcode is already in use");
    // A rule a product keeps in the database itself: raise exception '...' using errcode = 'KB409'
    if ("code" in error && error.code === "KB409") return send(409, "refused", error.message);
    if ("code" in error && error.code === "23P01") return send(409, "overlap", "This overlaps something already saved. Load the page again and check the dates.");
    // Two saves waited for each other, and the database undid this one.
    if ("code" in error && error.code === "40P01") return send(409, "busy", "Someone else was saving at the same moment. Nothing was saved. Try again.");
    if ("code" in error && error.code === "23503") return send(409, "missing", "Something this refers to does not exist");
    // The database could not hold a value: a sum beyond its range, or a character text can't contain.
    if ("code" in error && /^22...$/.test(error.code ?? "")) return send(400, "invalid", "A number is too large, or a text has a character that can't be saved");
    if ("statusCode" in error && error.statusCode && error.statusCode < 500) {
      return send(error.statusCode, error.statusCode === 429 ? "slow_down" : "invalid", error.message);
    }
    req.log.error(error);
    return send(500, "server_error", "Something went wrong on the server. Nothing was saved.");
  });

  // Names, balances and records must not stay behind on a shared computer.
  app.addHook("onSend", async (req, reply) => { if (req.url.startsWith("/api/")) reply.header("cache-control", "no-store"); });
  const roles = mergeRoles(options.roles);
  protectRoutes(app, sql, roles);
  app.get("/api/health", { config: { permission: "public" } }, async () => {
    await sql`select 1`;
    return { ok: true };
  });
  authRoutes(app, sql, options.secureCookies, roles);
  catalogRoutes(app, sql);
  customerRoutes(app, sql, options.customers);
  salesRoutes(app, sql, options.onSale, options.customers);
  shiftRoutes(app, sql);
  reportRoutes(app, sql);
  printRoutes(app, sql);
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
