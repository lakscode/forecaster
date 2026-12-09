// Reading the caller's token from the Authorization header. Kept here (not in collect/index.ts) so tests cover it.

export type BearerResult =
  | { kind: "missing" }
  | { kind: "not-a-user-token"; prefix: string } // e.g. the publishable key, sent when supabase-js had no session
  | { kind: "jwt"; token: string };

export function readBearer(header: string | null | undefined): BearerResult {
  const token = (header ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { kind: "missing" };
  // User access tokens are JWTs: three dot-separated parts.
  if (token.split(".").length !== 3) return { kind: "not-a-user-token", prefix: token.slice(0, 15) };
  return { kind: "jwt", token };
}

/** Constant-time comparison for shared secrets. */
export function safeEqual(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const EMAIL = /^[^\s@<>(),;:"\[\]]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/**
 * May a run be requested for (and its digest emailed to) this address? Only when Settings has an allowed
 * email domain and the address is exactly in it (not a subdomain, not a lookalike). Same rule as sign-up
 * auto-approval. Returns the normalised address, or a reason it's refused.
 */
export function checkRequesterEmail(email: string | null | undefined, allowedDomain: string | null | undefined):
  { ok: true; email: string } | { ok: false; reason: string } {
  const domain = (allowedDomain ?? "").trim().replace(/^@/, "").toLowerCase();
  if (!domain) {
    return { ok: false, reason: "Runs requested through Claude are turned off: an admin must set the allowed email domain in Settings first." };
  }
  const addr = (email ?? "").trim().toLowerCase();
  if (!addr) return { ok: false, reason: "No requester email was given, so the request can't be checked." };
  if (!EMAIL.test(addr)) return { ok: false, reason: `"${addr}" isn't a valid email address.` };
  if (addr.slice(addr.lastIndexOf("@") + 1) !== domain) {
    return { ok: false, reason: `Only people with an @${domain} email can request runs. ${addr} isn't allowed.` };
  }
  return { ok: true, email: addr };
}
