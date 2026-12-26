/**
 * Writes into shade's database (social_rpg_db) so a person who signs up here
 * also exists in the game.
 *
 * Until now SHADE_DB has been read-only — src/sync.ts only ever copied members
 * out of it. This is the first write, and it exists because cftwit is taking
 * over the hwmnbn.me apex: once it is the front door, a signup that creates no
 * shade account would mean the game stops gaining players entirely.
 *
 * Deliberately NOT done here: rolling the character. Its stats, class and
 * gamertag come from shade's own buildInitialCharacter/rollInitialCharacter,
 * and reimplementing those would put the game's balance in two places that
 * drift apart. Shade creates the character itself the first time the person
 * opens the game. All this module has to get right is the users row — and the
 * handoff row that lets the person actually reach the game once they have one.
 */

import { newToken, sha256Hex } from "./auth";

/** Backstop for shade's NOT NULL UNIQUE users.email. Signup now requires a real one. */
const SYNTHETIC_EMAIL_DOMAIN = "cftwit.local";

/** Where a handoff token is redeemed. Shade sets its own cookie and redirects into the game. */
export const SHADE_HANDOFF_ENDPOINT = "https://shade.hwmnbn.me/api/auth/handoff";

/** Long enough for one redirect, short enough that a leaked url is already dead. */
const HANDOFF_TTL_SECONDS = 60;

const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

/** shade's usernames are [A-Za-z0-9_], 3–20. Ours allow more, so narrow them. */
function shadeUsername(raw: string): string {
  let t = (raw || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 20);
  while (t.length < 3) t += "0";
  return t;
}

/** The id of the shade account on this email, if there already is one. */
export async function findShadeUserIdByEmail(env: Env, email: string): Promise<string | null> {
  if (!email) return null;
  try {
    const row = await env.SHADE_DB.prepare(
      `SELECT id FROM users WHERE lower(trim(email)) = ?1 LIMIT 1`,
    )
      .bind(email.trim().toLowerCase())
      .first<{ id: string }>();
    return row ? String(row.id) : null;
  } catch (err) {
    console.error("shade lookup failed", String(err));
    return null;
  }
}

/**
 * Creates a shade account and returns its users.id, or null if it could not be
 * written. Null is not fatal to a signup: a social account without a game
 * account is worth more than no account at all, and sync reconciles later.
 */
export type ShadeUserResult =
  | { ok: true; id: string }
  /** The address already belongs to a shade account. Never adopt it: see below. */
  | { ok: false; reason: "email-taken" }
  | { ok: false; reason: "failed" };

export async function createShadeUser(
  env: Env,
  input: { username: string; email: string; displayName: string; hash?: string; salt?: string },
): Promise<ShadeUserResult> {
  const id = randomId();
  // The game has its own log-in form, so it needs the password too. It only ever goes on
  // a row this call creates, never on one that was already there. Null without one.
  const passwordHash = input.hash && input.salt ? toShadePasswordHash(input.hash, input.salt) : null;

  // Signup requires an email, so the synthetic address below should never be
  // reached. It stays as a backstop only because the column is NOT NULL UNIQUE
  // and an empty string would collide with the next one: a game account on an
  // undeliverable address still beats no game account. Nothing shade emails —
  // password reset, magic link — can reach it, which is exactly why the one
  // caller insists on a real address instead.
  const email = input.email.trim().toLowerCase() || `${shadeUsername(input.username)}.${id.slice(0, 8)}@${SYNTHETIC_EMAIL_DOMAIN}`;

  // shade's username is UNIQUE and case-sensitive while ours is NOCASE, so a
  // name free here can still collide there.
  let username = shadeUsername(input.username);
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await env.SHADE_DB.prepare(
        `INSERT INTO users (id, email, username, email_verified, password_hash) VALUES (?1, ?2, ?3, 0, ?4)`,
      )
        .bind(id, email, username, passwordHash)
        .run();
      return { ok: true, id };
    } catch (err) {
      const message = String(err);
      if (!message.includes("UNIQUE")) {
        console.error("shade user insert failed", message);
        return { ok: false, reason: "failed" };
      }
      if (message.includes("users.email")) {
        // Someone already holds this address on shade — and nothing here has
        // checked that the person signing up owns it. cftwit never verifies an
        // address (this insert writes email_verified = 0), so adopting that
        // account would let anyone who knows a shade member's email sign up
        // with it, inherit their users.id, and then mint a handoff that trades
        // for a real shade session. That is an account takeover, not a merge.
        // The caller refuses the signup instead.
        return { ok: false, reason: "email-taken" };
      }
      username = `${shadeUsername(input.username).slice(0, 16)}${Math.floor(Math.random() * 10000)}`;
    }
  }
  console.error("shade user insert: could not find a free username");
  return { ok: false, reason: "failed" };
}

/**
 * Takes back a game account createShadeUser has only just made, for a sign-up that then
 * failed here. Only for an id from that call: nobody has used the account yet, so there is
 * nothing else to clear, and unlike deleteShadeAccount this must not mark the address as
 * deleted, because the person is about to try again with it.
 */
export async function undoShadeUser(env: Env, id: string): Promise<void> {
  try {
    await env.SHADE_DB.prepare(`DELETE FROM users WHERE id = ?1`).bind(id).run();
  } catch (err) {
    console.error("shade user undo failed", String(err));
  }
}

/**
 * Mints a one-time token that shade's GET /api/auth/handoff trades for a shade
 * session, and returns it — or null if the row could not be written.
 *
 * Only the sha256 of the token is stored, so the row is worthless to anyone
 * reading the database: redeeming needs the token itself, which only ever exists
 * in the response to the person who asked for it. Shade hashes the same way
 * (lib/session.ts hashToken), so the two sides agree on the lookup key.
 *
 * expires_at is written in CURRENT_TIMESTAMP's own format, computed by the
 * database rather than this worker's clock, so shade can compare it in SQL
 * ("expires_at > CURRENT_TIMESTAMP") without the two formats disagreeing.
 */
export async function createGameHandoff(env: Env, userId: string): Promise<string | null> {
  const token = newToken();
  try {
    await env.SHADE_DB.batch([
      // Spent and stale rows for this person, cleared on the way past so a
      // repeatedly clicked link can't pile them up. Only ever this person's, and
      // only ever rows that are already unredeemable.
      env.SHADE_DB.prepare(
        `DELETE FROM auth_handoffs
         WHERE user_id = ?1 AND (used_at IS NOT NULL OR expires_at <= CURRENT_TIMESTAMP)`,
      ).bind(userId),
      env.SHADE_DB.prepare(
        `INSERT INTO auth_handoffs (token_hash, user_id, expires_at)
         VALUES (?1, ?2, datetime('now', ?3))`,
      ).bind(await sha256Hex(token), userId, `+${HANDOFF_TTL_SECONDS} seconds`),
    ]);
    return token;
  } catch (err) {
    // Either shade is unreachable, or this account has no users row there to
    // point at — a signup whose shade write failed falls back to a locally
    // minted id, and the foreign key refuses it. Neither can be papered over
    // with a url that won't redeem.
    console.error("shade handoff insert failed", String(err));
    return null;
  }
}

// ---------- account settings made here ----------

/** Where cftwit asks shade to delete an account. Reached over the SHADE service binding. */
const SHADE_DELETE_ENDPOINT = "https://shade.hwmnbn.me/api/auth/handoff/delete-account";

/** How shade's deleted_accounts (its migration 0036) stores an address. Shade hashes the same way. */
export function deletedEmailHash(email: string): Promise<string> {
  return sha256Hex(email.trim().toLowerCase());
}

/** Hashes of every deleted address, or null if they can't be read: callers must not import blind. */
export async function deletedEmailHashes(env: Env): Promise<Set<string> | null> {
  try {
    const { results } = await env.SHADE_DB.prepare(`SELECT email_hash FROM deleted_accounts`).all<{ email_hash: string }>();
    return new Set(results.map((r) => r.email_hash));
  } catch (err) {
    console.error("deleted_accounts read failed", String(err));
    return null;
  }
}

/** hex -> shade's native "salt.bytes:hash.bytes" form (dot-separated decimals). */
function toShadePasswordHash(hashHex: string, saltHex: string): string {
  const decimals = (hex: string) => (hex.match(/../g) ?? []).map((b) => parseInt(b, 16)).join(".");
  return `${decimals(saltHex)}:${decimals(hashHex)}`;
}

/**
 * Puts a password just set here into shade too, and signs the person out of the
 * game everywhere. Shade's Log in page sends people here now, but its
 * POST /api/auth/login still answers, so a password changed only here would
 * leave the old one opening the game. Both sides use PBKDF2-SHA256 at 100k
 * iterations, so only the encoding changes.
 *
 * Some members who came through 8hues have a different users.id on shade, and
 * for them the id alone finds nobody. Pass provenEmail, and the shade account on
 * that address is updated as well, but only when the person has shown the address
 * is theirs (they opened a link sent to it). cftwit doesn't verify addresses at
 * signup, so anything less would let someone set another person's game password.
 *
 * Not fatal: the password here is the one that matters, and a failure is logged.
 */
export async function setShadePassword(
  env: Env,
  userId: string,
  hashHex: string,
  saltHex: string,
  provenEmail: string | null = null,
): Promise<void> {
  const email = provenEmail?.trim().toLowerCase() || null;
  const theirs = `SELECT id FROM users WHERE id = ?1 OR lower(trim(email)) = ?2`;
  try {
    await env.SHADE_DB.batch([
      env.SHADE_DB.prepare(`UPDATE users SET password_hash = ?3 WHERE id IN (${theirs})`).bind(
        userId,
        email,
        toShadePasswordHash(hashHex, saltHex),
      ),
      env.SHADE_DB.prepare(`DELETE FROM sessions WHERE user_id IN (${theirs})`).bind(userId, email),
      // A handoff minted a moment ago would trade for a fresh session.
      env.SHADE_DB.prepare(`DELETE FROM auth_handoffs WHERE user_id IN (${theirs})`).bind(userId, email),
    ]);
  } catch (err) {
    console.error("shade password update failed", String(err));
  }
}

/**
 * Deletes the person's game account, with everything shade keeps for it, and
 * returns whether it is gone. True as well when there was none to delete.
 *
 * Shade does the deleting (KV, R2 and the cascading users row are its own, and
 * the rules for them should live in one place). It is asked with a handoff
 * token minted for this person, the same proof that signs them into the game,
 * so the endpoint accepts nothing that couldn't already get a session there.
 */
export async function deleteShadeAccount(env: Env, userId: string): Promise<boolean> {
  try {
    const exists = await env.SHADE_DB.prepare(`SELECT 1 AS found FROM users WHERE id = ?1`).bind(userId).first();
    if (!exists) return true;
    const token = await createGameHandoff(env, userId);
    if (!token) return false;
    const res = await env.SHADE.fetch(SHADE_DELETE_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (!res.ok) console.error("shade account deletion refused", res.status, await res.text().catch(() => ""));
    return res.ok;
  } catch (err) {
    console.error("shade account deletion failed", String(err));
    return false;
  }
}
