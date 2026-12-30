import { createHash, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { can, type Me, type Permission, type Roles } from "../shared/index.ts";
import { audit, type Db, type Tx } from "./db.ts";
import { AppError, notFound } from "./errors.ts";

declare module "fastify" {
  interface FastifyRequest { me: Me }
  interface FastifyInstance { guarded: { method: string; url: string }[] }
  interface FastifyContextConfig { permission?: Permission }
}

const COOKIE = "karobar_session";
const SESSION_HOURS = 12;
const MAX_FAILURES = 5;

const sha256 = (value: string) => createHash("sha256").update(value).digest();
const secret = z.string().min(6, "Use at least 6 characters").max(128);
const code = z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{1,32}$/, "Use letters, numbers, dots or dashes");
const name = z.string().trim().min(1).max(80);

/** Checked when the staff code is unknown, so a wrong code takes as long as a wrong PIN. */
const decoyHash = hash(randomBytes(16).toString("hex"));

export async function createOwner(sql: Db, input: { code: string; name: string; secret: string }): Promise<void> {
  const owner = z.object({ code, name, secret }).parse(input);
  await sql`insert into staff (code, name, role, secret_hash)
    values (${owner.code}, ${owner.name}, 'owner', ${await hash(owner.secret)})`;
}

/**
 * Every /api route must say who may call it. A route that doesn't stops the
 * server from starting, so a forgotten check can't become an open door.
 */
export function protectRoutes(app: FastifyInstance, sql: Db, roles: Roles): void {
  const known = new Set<Permission>(["public", "signed-in", ...roles.owner!]);
  app.decorateRequest("me");
  app.decorate("guarded", []);
  app.addHook("onRoute", (route) => {
    if (!route.url.startsWith("/api/")) return;
    const needed = route.config?.permission;
    if (!needed) throw new Error(`${String(route.method)} ${route.url} does not declare a permission`);
    if (!known.has(needed)) throw new Error(`${String(route.method)} ${route.url} needs "${needed}", which no role has`);
    for (const method of [route.method].flat()) if (method !== "HEAD") app.guarded.push({ method, url: route.url });
  });
  app.addHook("onRequest", async (req) => {
    const needed = req.routeOptions.config.permission;
    if (!needed) return;
    // A browser can't add this header to a cross-site request without asking us first, and we never agree.
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers["x-karobar"] !== "1") {
      throw new AppError(403, "bad_origin", "Request did not come from the app");
    }
    if (needed === "public") return;
    req.me = await whoIs(sql, req, roles);
    const person = req.headers["x-karobar-person"];
    if (person && person !== req.me.id) throw new AppError(401, "signed_out", "Someone else signed in on this browser. Sign in again to continue.");
    if (needed !== "signed-in" && !can(req.me, needed)) {
      throw new AppError(403, "forbidden", "Your role does not allow this");
    }
  });
}

async function whoIs(sql: Db, req: FastifyRequest, roles: Roles): Promise<Me> {
  const token = req.cookies[COOKIE];
  const [me] = token
    ? await sql<Me[]>`select s.id, s.code, s.name, s.role, s.branch_id from sessions t join staff s on s.id = t.staff_id
        where t.token_hash = ${sha256(token)} and t.expires_at > now() and s.active`
    : [];
  if (!me) throw new AppError(401, "signed_out", "Sign in to continue");
  return { ...me, permissions: roles[me.role] ?? [] };
}

export function authRoutes(app: FastifyInstance, sql: Db, secureCookies: boolean, roles: Roles): void {
  const role = z.string().refine((r) => Object.hasOwn(roles, r), "Unknown role");
  const cookie = { path: "/", httpOnly: true, sameSite: "strict", secure: secureCookies } as const;

  app.post("/api/login", {
    config: { permission: "public", rateLimit: { max: 30, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    const body = z.object({ code, secret: z.string().min(1).max(128) }).parse(req.body);

    // Count the attempt before checking it, one at a time per code, so parallel guesses can't slip past the limit.
    const allowed = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${body.code}, 0))`;
      await tx`delete from login_failures where failed_at < now() - interval '15 minutes'`;
      const [row] = await tx<{ n: number }[]>`select count(*)::int as n from login_failures where code = ${body.code}`;
      if (row!.n >= MAX_FAILURES) return false;
      await tx`insert into login_failures (code) values (${body.code})`;
      return true;
    });
    if (!allowed) throw new AppError(429, "locked_out", "Too many wrong attempts. Try again in 15 minutes.");

    const [staff] = await sql<(Me & { secretHash: string })[]>`
      select id, code, name, role, branch_id, secret_hash from staff where code = ${body.code} and active`;
    const correct = await verify(staff?.secretHash ?? (await decoyHash), body.secret);
    if (!staff || !correct) {
      await audit(sql, staff?.id ?? null, "login.failed", null, { code: body.code });
      throw new AppError(401, "bad_login", "Staff code or PIN is wrong");
    }

    const token = randomBytes(32).toString("base64url");
    await sql.begin(async (tx) => {
      // The person may have been switched off, or their PIN changed, while we were checking it.
      const [still] = await tx`select 1 from staff where id = ${staff.id} and active and secret_hash = ${staff.secretHash} for share`;
      if (!still) throw new AppError(401, "bad_login", "Staff code or PIN is wrong");
      await tx`delete from login_failures where code = ${staff.code}`;
      await tx`delete from sessions where expires_at < now()`;
      await tx`insert into sessions (token_hash, staff_id, expires_at)
        values (${sha256(token)}, ${staff.id}, now() + ${`${SESSION_HOURS} hours`}::interval)`;
      await audit(tx, staff.id, "login", null);
    });
    reply.setCookie(COOKIE, token, { ...cookie, maxAge: SESSION_HOURS * 3600 });
    return { ok: true };
  });

  app.post("/api/logout", { config: { permission: "public" } }, async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) await sql`delete from sessions where token_hash = ${sha256(token)}`;
    reply.clearCookie(COOKIE, cookie);
    return reply.code(204).send();
  });

  app.get("/api/me", { config: { permission: "signed-in" } }, async (req) => req.me);

  /** Someone in a closed branch could sign in and sell from a place nobody looks at. */
  const inOpenBranch = async (tx: Tx, branchId: string) => {
    const [branch] = await tx`select 1 from branches where id = ${branchId} and active for share`;
    if (!branch) throw new AppError(409, "branch_closed", "This branch is closed. Choose another one.");
  };
  const staffRow = sql`id, code, name, role, active, branch_id`;

  app.get("/api/roles", { config: { permission: "staff.write" } }, async () => Object.keys(roles));

  app.get("/api/staff", { config: { permission: "staff.write" } }, async () =>
    sql`select ${staffRow} from staff order by active desc, name`);

  app.post("/api/staff", { config: { permission: "staff.write" } }, async (req, reply) => {
    const body = z.object({ code, name, role, secret, branchId: z.uuid().default(req.me.branchId) }).parse(req.body);
    const secretHash = await hash(body.secret);
    const row = await sql.begin(async (tx) => {
      await inOpenBranch(tx, body.branchId);
      const [created] = await tx<{ id: string }[]>`insert into staff (code, name, role, secret_hash, branch_id)
        values (${body.code}, ${body.name}, ${body.role}, ${secretHash}, ${body.branchId}) returning ${staffRow}`;
      await audit(tx, req.me.id, "staff.create", created!.id, { code: body.code, role: body.role });
      return created;
    });
    return reply.code(201).send(row);
  });

  app.patch("/api/staff/:id", { config: { permission: "staff.write" } }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { secret: newSecret, ...fields } = z.object({
      name: name.optional(), role: role.optional(), active: z.boolean().optional(), secret: secret.optional(), branchId: z.uuid().optional(),
    }).refine((b) => Object.keys(b).length > 0, "Nothing to change").parse(req.body);
    const change = { ...fields, ...(newSecret ? { secretHash: await hash(newSecret) } : {}) };
    return sql.begin(async (tx) => {
      // Lock the owners first, so two owners can't demote each other at the same moment.
      await tx`select id from staff where role = 'owner' order by id for update`;
      if (fields.branchId) {
        const [busy] = await tx`select 1 from shifts where staff_id = ${id} and closed_at is null and branch_id <> ${fields.branchId}`;
        if (busy) throw new AppError(409, "shift_open", "Close this person's cash drawer before moving them to another branch");
      }
      const [row] = await tx<{ active: boolean; branchId: string }[]>`update staff set ${tx(change)} where id = ${id} returning ${staffRow}`;
      if (!row) throw notFound("Staff member");
      if (row.active && (fields.active || fields.branchId)) await inOpenBranch(tx, row.branchId);
      const [owners] = await tx<{ n: number }[]>`select count(*)::int as n from staff where role = 'owner' and active`;
      if (owners!.n === 0) throw new AppError(409, "last_owner", "The shop needs at least one active owner");
      if (newSecret || fields.active === false) await tx`delete from sessions where staff_id = ${id}`;
      await audit(tx, req.me.id, "staff.update", id, { ...fields, ...(newSecret ? { secret: "changed" } : {}) });
      return row;
    });
  });
}
