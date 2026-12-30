import { connect } from "node:net";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { can } from "../shared/index.ts";
import { getSettings } from "./common.ts";
import type { Db } from "./db.ts";
import { AppError } from "./errors.ts";

/** Only the shop's own network, so this can't be used to reach the internet or this computer's own services. */
export const privateAddress = (host: string) =>
  z.ipv4().safeParse(host).success && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);

const PORT = 9100; // where receipt printers listen for raw print jobs
const ESC = 0x1b;
const GS = 0x1d;

/** Wraps a one-bit picture as an ESC/POS job. A picture prints Urdu on any printer, whatever fonts it has. */
export function escPos(picture: Buffer, dots: number, openDrawer: boolean): Buffer {
  const across = dots / 8;
  const parts: Buffer[] = [Buffer.from([ESC, 0x40])];
  if (openDrawer) parts.push(Buffer.from([ESC, 0x70, 0, 25, 250]));
  // Cheap printers have little memory, so send a few rows at a time.
  const strip = across * 128;
  for (let at = 0; at < picture.length; at += strip) {
    const piece = picture.subarray(at, at + strip);
    const rows = piece.length / across;
    parts.push(Buffer.from([GS, 0x76, 0x30, 0, across, 0, rows & 0xff, rows >> 8]), piece);
  }
  if (picture.length > 0) parts.push(Buffer.from([ESC, 0x64, 4, GS, 0x56, 1]));
  return Buffer.concat(parts);
}

export const send = (host: string, job: Buffer, port: number) => new Promise<void>((done, fail) => {
  const socket = connect({ host, port, timeout: 5_000 });
  // Many printers never hang up. Once everything is sent, give one a moment to, then count it as printed.
  let sent = false;
  socket.once("timeout", () => socket.destroy(sent ? undefined : new Error("timeout")));
  socket.once("error", (error) => (sent ? done() : fail(error)));
  socket.once("close", (failed) => { if (!failed) done(); });
  socket.once("connect", () => socket.end(job, () => { sent = true; socket.setTimeout(1_000); }));
  socket.resume();
});

export function printRoutes(app: FastifyInstance, sql: Db): void {
  app.post("/api/print", { bodyLimit: 2 * 1024 * 1024, config: { permission: "signed-in" } }, async (req, reply) => {
    const body = z.object({ picture: z.base64().max(1_500_000).default(""), openDrawer: z.boolean().default(false) }).parse(req.body);
    if (body.openDrawer && !can(req.me, "shift.use")) throw new AppError(403, "forbidden", "Your role does not allow this");
    const { printerHost, printerDots } = await getSettings(sql);
    if (!printerHost || !privateAddress(printerHost)) throw new AppError(409, "no_printer", "No receipt printer is set up");
    const picture = Buffer.from(body.picture, "base64");
    if (picture.length % (printerDots / 8) !== 0) throw new AppError(400, "invalid", "The picture is not as wide as the paper");
    try {
      await send(printerHost, escPos(picture, printerDots, body.openDrawer), PORT);
    } catch (error) {
      req.log.warn(error);
      throw new AppError(502, "printer_offline", "The receipt printer did not answer. Check that it is on and has paper.");
    }
    return reply.code(204).send();
  });
}
