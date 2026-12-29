import { createHash, timingSafeEqual } from "crypto";
import type { RequestHandler } from "express";

export const TOKEN_HEADER = "X-Sidecar-Token";

const digest = (text: string) => createHash("sha256").update(text).digest();

/**
 * Answer only the one who started this service. On a person's computer every
 * program and every page open in a browser reaches 127.0.0.1, and the service
 * may run with the system's rights.
 */
export function requireToken(token: string): RequestHandler {
  const expected = digest(token);
  return (req, res, next) => {
    if (timingSafeEqual(digest(req.get(TOKEN_HEADER) ?? ""), expected)) {
      next();
      return;
    }
    res.status(401).json({ message: "This slicer service answers only the BamDude that started it" });
  };
}
