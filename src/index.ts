import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { hashPassword, newToken, sha256Hex, verifyPassword } from "./auth";
import { ensureAccounts, replyToDirectMessage, runBots } from "./bots";
import { sendSignInLink } from "./mail";
import { MEDIA_KEY_RE, sniffImage } from "./media";
import { postNews } from "./news";
import { canMessage, createTweet, MAX_TWEET_CHARS, setFollow, setLike, tweetLength } from "./social";
import {
  createGameHandoff,
  createShadeUser,
  deletedEmailHash,
  deleteShadeAccount,
  findShadeUserIdByEmail,
  setShadePassword,
  undoShadeUser,
  SHADE_HANDOFF_ENDPOINT,
} from "./shade";
import { syncMembers } from "./sync";

type User = { id: string; username: string; display_name: string; bio: string; avatar_key: string | null; header_key: string | null };
type AppEnv = { Bindings: Env; Variables: { user: User | null } };
type Ctx = Context<AppEnv>;

type TweetRow = {
  id: number;
  user_id: string;
  body: string;
  media_key: string | null;
  reply_to: number | null;
  link_url: string | null;
  link_title: string | null;
  created_at: number;
  username: string;
  display_name: string;
  kind: string;
  avatar_key: string | null;
  like_count: number;
  reply_count: number;
  liked: number;
};

const SESSION_COOKIE = "session";
const SESSION_TTL = 60 * 60 * 24 * 30;
const PAGE_SIZE = 20;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_DM_CHARS = 1000;
const EMAIL_LINK_TTL = 60 * 60;
const USERNAME_RE = /^[A-Za-z0-9_]{3,15}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

// ?1 is always the viewer's user id (0 when logged out).
const TWEET_COLUMNS = `
  t.id, t.user_id, t.body, t.media_key, t.reply_to, t.link_url, t.link_title, t.created_at,
  u.username, u.display_name, u.kind, u.avatar_key,
  (SELECT COUNT(*) FROM likes l WHERE l.tweet_id = t.id) AS like_count,
  (SELECT COUNT(*) FROM tweets r WHERE r.reply_to = t.id) AS reply_count,
  EXISTS (SELECT 1 FROM likes l WHERE l.tweet_id = t.id AND l.user_id = ?1) AS liked`;
const TWEET_SELECT = `SELECT ${TWEET_COLUMNS} FROM tweets t JOIN users u ON u.id = t.user_id`;

// ---------- helpers ----------

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503;

function fail(status: ErrorStatus, message: string): never {
  throw new HTTPException(status, { message });
}

function requireUser(c: Ctx): User {
  return c.get("user") ?? fail(401, "Log in first");
}

const viewerId = (c: Ctx) => c.get("user")?.id ?? "";

function parseId(raw: string | undefined): number {
  if (!raw || !/^\d{1,15}$/.test(raw)) fail(404, "Not found");
  return Number(raw);
}

function parseCursor(raw: string | undefined): number | null {
  return raw && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const charCount = (s: string) => [...s].length;

function validatePassword(password: string) {
  if (password.length < 8 || password.length > 128) fail(400, "Password must be 8–128 characters");
}

async function readJson(c: Ctx): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) fail(400, "Invalid JSON body");
  return body as Record<string, unknown>;
}

async function rateLimit(c: Ctx, limiter: RateLimit, scope: string) {
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  const { success } = await limiter.limit({ key: `${scope}:${ip}` });
  if (!success) fail(429, "Too many requests, slow down");
}

/** An R2 object key as the path the client fetches it from, or null when there is no picture. */
const mediaUrl = (key: string | null | undefined) => (key ? `/media/${key}` : null);

const publicUser = (u: User) => ({
  username: u.username,
  displayName: u.display_name,
  bio: u.bio,
  avatarUrl: mediaUrl(u.avatar_key),
  headerUrl: mediaUrl(u.header_key),
});

function toTweet(r: TweetRow) {
  return {
    id: r.id,
    body: r.body,
    mediaUrl: mediaUrl(r.media_key),
    link: r.link_url ? { url: r.link_url, title: r.link_title ?? r.link_url } : null,
    replyTo: r.reply_to,
    createdAt: r.created_at,
    author: { username: r.username, displayName: r.display_name, kind: r.kind, avatarUrl: mediaUrl(r.avatar_key) },
    likeCount: r.like_count,
    replyCount: r.reply_count,
    liked: Boolean(r.liked),
  };
}

/** One page of tweets, newest first. `where` may reference ?2.. for `params`. */
async function listTweets(c: Ctx, where: string, params: unknown[] = []) {
  const binds: unknown[] = [viewerId(c), ...params];
  let sql = `${TWEET_SELECT} WHERE ${where}`;
  const before = parseCursor(c.req.query("cursor"));
  if (before !== null) {
    binds.push(before);
    sql += ` AND t.id < ?${binds.length}`;
  }
  sql += ` ORDER BY t.id DESC LIMIT ${PAGE_SIZE + 1}`;
  const { results } = await c.env.DB.prepare(sql).bind(...binds).all<TweetRow>();
  const page = results.slice(0, PAGE_SIZE);
  return {
    tweets: page.map(toTweet),
    nextCursor: results.length > PAGE_SIZE ? page[page.length - 1].id : null,
  };
}

async function getTweet(c: Ctx, id: number) {
  const row = await c.env.DB.prepare(`${TWEET_SELECT} WHERE t.id = ?2`).bind(viewerId(c), id).first<TweetRow>();
  return row ? toTweet(row) : null;
}

type Account = { id: string; username: string; display_name: string; kind: string };

async function findUser(c: Ctx, username: string | undefined): Promise<Account> {
  const row = await c.env.DB.prepare(
    `SELECT id, username, display_name, kind FROM users WHERE username = ?1 AND activated = 1`,
  )
    .bind(username ?? "")
    .first<Account>();
  return row ?? fail(404, "User not found");
}

async function startSession(c: Ctx, userId: string) {
  const token = newToken();
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?1, ?2, unixepoch() + ?3)`).bind(
      await sha256Hex(token),
      userId,
      SESSION_TTL,
    ),
    // An imported account becomes public the first time its owner signs in.
    c.env.DB.prepare(`UPDATE users SET activated = 1 WHERE id = ?1 AND activated = 0`).bind(userId),
  ]);
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL,
  });
  c.executionCtx.waitUntil(c.env.DB.prepare(`DELETE FROM sessions WHERE expires_at <= unixepoch()`).run());
}

// ---------- app ----------

const app = new Hono<AppEnv>();

app.use(secureHeaders());
app.use(csrf());

app.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message || "Request not allowed" }, err.status);
  console.error(err);
  return c.json({ error: "Something went wrong" }, 500);
});
app.notFound((c) => c.json({ error: "Not found" }, 404));

app.use("/api/*", async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE);
  let user: User | null = null;
  if (token) {
    user = await c.env.DB.prepare(
      `SELECT u.id, u.username, u.display_name, u.bio, u.avatar_key, u.header_key
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?1 AND s.expires_at > unixepoch() AND u.kind = 'human'`,
    )
      .bind(await sha256Hex(token))
      .first<User>();
  }
  c.set("user", user);
  await next();
});

// ---------- redirects in from shade.hwmnbn.me ----------
//
// shade-me's old social pages (/profile/me, /settings, /u/:id) now send people
// here. It only knows ids and its own session, and usernames here can differ
// from shade's (imported members get a fresh one), so it hands over the shared
// id and this side picks the username. Under /api/* because that is where the
// worker runs first and the session is read; these are navigations, not JSON.

app.get("/api/go/me", (c) => {
  const user = c.get("user");
  return c.redirect(user ? `/u/${encodeURIComponent(user.username)}` : "/login", 302);
});

app.get("/api/go/user/:id", async (c) => {
  const row = await c.env.DB.prepare(`SELECT username FROM users WHERE id = ?1 AND activated = 1`)
    .bind(c.req.param("id"))
    .first<{ username: string }>();
  return c.redirect(row ? `/u/${encodeURIComponent(row.username)}` : "/", 302);
});

// ---------- auth ----------

/** A provisioning link is redirected to immediately; it does not sit in an inbox. */
const LOGIN_HANDOFF_TTL = 120;

/**
 * Mints a one-time token that GET /api/auth/handoff trades for a session here.
 * Only its hash is stored, so the row is worthless to anyone reading the table.
 */
async function createLoginHandoff(c: Ctx, userId: string): Promise<string> {
  const token = newToken();
  await c.env.DB.prepare(
    `INSERT INTO login_handoffs (token_hash, user_id, expires_at) VALUES (?1, ?2, unixepoch() + ?3)`,
  )
    .bind(await sha256Hex(token), userId, LOGIN_HANDOFF_TTL)
    .run();
  return token;
}

/**
 * Drops any provisioning links a person hasn't used, when their password changes.
 *
 * Kept out of the batch that sets the password, and not fatal: the links die in
 * LOGIN_HANDOFF_TTL seconds anyway, and a database that hasn't had migration 0006
 * has no such table, which would otherwise undo the password change itself.
 */
async function clearLoginHandoffs(c: Ctx, userId: string): Promise<void> {
  try {
    await c.env.DB.prepare(`DELETE FROM login_handoffs WHERE user_id = ?1`).bind(userId).run();
  } catch (err) {
    console.error("login handoff cleanup failed", String(err));
  }
}

/** Constant-time compare of two secrets of any length. */
async function secretMatches(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256Hex(given), sha256Hex(expected)]);
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  return ab.byteLength === bb.byteLength && crypto.subtle.timingSafeEqual(ab, bb);
}

/** A username this app will accept, derived from whatever the caller offered. */
function provisionUsername(raw: string): string {
  let t = (raw || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 15);
  while (t.length < 3) t += "0";
  return t;
}

/**
 * Create a member on behalf of another app, and hand back a link that signs
 * them in. The caller proves itself with PROVISION_SECRET; the person never
 * types anything here.
 *
 * Idempotent on the email: calling twice for the same address returns the same
 * account with a fresh link, rather than refusing or duplicating.
 *
 * Unlike the public signup, this DOES adopt an existing shade account on the
 * same address. Signup refuses that, because nothing there has checked the
 * signer owns the address and adopting would be an account takeover. Here the
 * caller holds the provisioning secret and is vouching for the address, which
 * is the whole point of the endpoint — the person arrives already verified by
 * whatever app signed them up.
 */
app.post("/api/provision", async (c) => {
  const expected = c.env.PROVISION_SECRET;
  if (!expected) fail(503, "Provisioning is not configured");

  const offered = (c.req.header("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!offered || !(await secretMatches(offered, expected))) fail(401, "Not authorized");

  const body = await readJson(c);
  const email = str(body.email).trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) fail(400, "A valid email is required");

  const displayName = str(body.displayName).trim().slice(0, 50) || email.split("@")[0];

  // Already here? Hand back the same account rather than making a second one.
  let user = await c.env.DB.prepare(
    `SELECT id, username, display_name, bio, avatar_key, header_key FROM users WHERE email = ?1`,
  )
    .bind(email)
    .first<User>();

  if (!user) {
    // The shade account comes first so both sides share one id, and so the
    // game character this person is about to get hangs off the same account.
    const existingShadeId = await findShadeUserIdByEmail(c.env, email);
    const base = provisionUsername(str(body.username) || email.split("@")[0]);

    let username = base;
    let id = existingShadeId;
    for (let attempt = 0; attempt < 10 && !id; attempt++) {
      const made = await createShadeUser(c.env, { username, email, displayName });
      if (made.ok) { id = made.id; break; }
      if (made.reason === "email-taken") { id = await findShadeUserIdByEmail(c.env, email); break; }
      username = provisionUsername(`${base.slice(0, 11)}${Math.floor(Math.random() * 10000)}`);
    }
    // No shade account is survivable — the person still gets a social account,
    // and the member sync reconciles it later.
    id ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

    // A password nobody knows. They sign in by link; "Email me a sign-in link"
    // lets them set one of their own whenever they want.
    const { hash, salt } = await hashPassword(newToken());

    for (let attempt = 0; attempt < 10 && !user; attempt++) {
      try {
        user = await c.env.DB.prepare(
          `INSERT INTO users (id, username, display_name, email, password_hash, password_salt)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING id, username, display_name, bio, avatar_key, header_key`,
        )
          .bind(id, username, displayName, email, hash, salt)
          .first<User>();
      } catch (err) {
        const message = String(err);
        if (!message.includes("UNIQUE")) throw err;
        if (message.includes("users.email")) {
          // Raced with another provision for the same address.
          user = await c.env.DB.prepare(
            `SELECT id, username, display_name, bio, avatar_key, header_key FROM users WHERE email = ?1`,
          ).bind(email).first<User>();
          break;
        }
        username = provisionUsername(`${base.slice(0, 11)}${Math.floor(Math.random() * 10000)}`);
      }
    }
  }

  // onError turns this into a 500; fail() is for statuses the caller can act on.
  if (!user) throw new Error("provision: could not create or find the account");

  const token = await createLoginHandoff(c, user.id);
  return c.json({
    user: publicUser(user),
    loginUrl: `${new URL(c.req.url).origin}/api/auth/handoff?token=${token}`,
  }, 201);
});

/**
 * Redeem a provisioning link: trade the one-time token for a session here and
 * drop the person on the timeline.
 *
 * The claim is one statement. Single use and expiry both sit in its WHERE and
 * RETURNING only yields a row if the claim won, so two requests racing on one
 * token cannot both get a session. Expiry is compared in SQL against
 * unixepoch(), the same clock that wrote it.
 */
app.get("/api/auth/handoff", async (c) => {
  const origin = new URL(c.req.url).origin;
  const token = c.req.query("token") || "";
  if (!token) return c.redirect(`${origin}/login`, 302);

  const claimed = await c.env.DB.prepare(
    `UPDATE login_handoffs SET used_at = unixepoch()
     WHERE token_hash = ?1 AND used_at IS NULL AND expires_at > unixepoch()
     RETURNING user_id`,
  )
    .bind(await sha256Hex(token))
    .first<{ user_id: string }>();

  if (!claimed) return c.redirect(`${origin}/login`, 302);

  await startSession(c, claimed.user_id);
  c.executionCtx.waitUntil(
    c.env.DB.prepare(`DELETE FROM login_handoffs WHERE used_at IS NOT NULL OR expires_at <= unixepoch()`).run(),
  );
  return c.redirect(`${origin}/`, 302);
});

app.post("/api/signup", async (c) => {
  await rateLimit(c, c.env.AUTH_LIMITER, "auth");
  const body = await readJson(c);
  const username = str(body.username).trim();
  const password = str(body.password);
  const displayName = str(body.displayName).trim() || username;
  const email = str(body.email).trim().toLowerCase();
  if (!USERNAME_RE.test(username)) fail(400, "Username must be 3–15 letters, numbers or underscores");
  validatePassword(password);
  if (charCount(displayName) > 50) fail(400, "Display name must be 50 characters or fewer");
  // Required, not optional: it is the only way back into an account whose
  // password is lost, and the only address shade's own emails can reach. Without
  // one, createShadeUser has to invent an undeliverable @cftwit.local address to
  // satisfy shade's NOT NULL UNIQUE email column, which strands the person in
  // both places at once.
  if (!email) fail(400, "Enter an email address — it's the only way back into your account");
  if (email.length > 254 || !EMAIL_RE.test(email)) fail(400, "That email address doesn't look right");

  // Asked before anything is written, because the game account below is made first.
  if (await c.env.DB.prepare(`SELECT 1 AS found FROM users WHERE username = ?1`).bind(username).first()) {
    fail(409, "That username is taken");
  }

  const { hash, salt } = await hashPassword(password);

  // One person, one id: the id comes from shade, so the game character this
  // person is about to get hangs off the same account they use here.
  //
  // An existing shade account on this address is NOT adopted. Nothing here has
  // checked that the signer owns the address — there is no verification step in
  // this app — so adopting would hand anyone who knows a shade member's email
  // that member's users.id, and POST /api/game-link would then trade it for a
  // real shade session. Refuse the signup instead, with the same message a
  // collision here gets, so it does not reveal which side the address is on.
  //
  // If shade simply cannot be written to, the signup still goes ahead on a
  // locally minted id: a social account with no game account beats no account,
  // and the member sync reconciles it later.
  const shadeUser = await createShadeUser(c.env, { username, email, displayName, hash, salt });
  if (!shadeUser.ok && shadeUser.reason === "email-taken") {
    fail(409, "That email is already registered");
  }
  const id = shadeUser.ok
    ? shadeUser.id
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

  let user: User | null;
  try {
    user = await c.env.DB.prepare(
      `INSERT INTO users (id, username, display_name, email, password_hash, password_salt)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING id, username, display_name, bio, avatar_key, header_key`,
    )
      .bind(id, username, displayName, email, hash, salt)
      .first<User>();
  } catch (err) {
    // Left behind, the game account would hold on to this address, and trying again
    // with another username would be refused as already registered.
    if (shadeUser.ok) await undoShadeUser(c.env, shadeUser.id);
    const msg = String(err);
    if (msg.includes("users.email")) fail(409, "That email is already registered");
    if (msg.includes("UNIQUE")) fail(409, "That username is taken");
    throw err;
  }
  await startSession(c, user!.id);
  return c.json({ user: publicUser(user!) }, 201);
});

app.post("/api/login", async (c) => {
  await rateLimit(c, c.env.AUTH_LIMITER, "auth");
  const body = await readJson(c);
  // The login field accepts either a username or an email address.
  const login = str(body.username).trim();
  const byEmail = login.includes("@");
  const password = str(body.password).slice(0, 128);
  const row = await c.env.DB.prepare(
    `SELECT id, username, display_name, bio, avatar_key, header_key, password_hash, password_salt FROM users
     WHERE ${byEmail ? "email" : "username"} = ?1 AND kind = 'human'`,
  )
    .bind(byEmail ? login.toLowerCase() : login)
    .first<User & { password_hash: string; password_salt: string }>();
  // Hash even when the user doesn't exist so response time doesn't reveal which usernames are registered.
  const ok = await verifyPassword(password, row?.password_hash ?? "0".repeat(64), row?.password_salt ?? "0".repeat(32));
  if (!row || !ok) fail(401, "Wrong username, email or password");
  await startSession(c, row.id);
  return c.json({ user: publicUser(row) });
});

// Emails a one-time link to /setup, where the person signs in by choosing a password.
// Covers forgotten passwords and members imported without one (Google or phone sign-ups).
app.post("/api/email-link", async (c) => {
  await rateLimit(c, c.env.AUTH_LIMITER, "auth");
  const body = await readJson(c);
  const email = str(body.email).trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) fail(400, "Enter the email address on your account");
  await rateLimit(c, c.env.AUTH_LIMITER, `email:${email}`);

  const user = await c.env.DB.prepare(
    `SELECT id,
            EXISTS (SELECT 1 FROM password_setups p WHERE p.user_id = users.id AND p.expires_at > unixepoch() + ?2 - 120) AS recent
     FROM users WHERE email = ?1 AND kind = 'human'`,
  )
    .bind(email, EMAIL_LINK_TTL)
    .first<{ id: string; recent: number }>();
  // At most one email every two minutes per account, so this can't be used to flood an inbox.
  if (user && !user.recent) {
    const token = newToken();
    const tokenHash = await sha256Hex(token);
    await c.env.DB.prepare(`INSERT INTO password_setups (token_hash, user_id, expires_at) VALUES (?1, ?2, unixepoch() + ?3)`)
      .bind(tokenHash, user.id, EMAIL_LINK_TTL)
      .run();
    // If the send fails, drop the token again. It is unusable to the person
    // either way, and leaving it behind makes the `recent` guard above suppress
    // their next attempt for two minutes — turning a transient mail failure
    // into a silent lockout, on the one path that exists for accounts with no
    // password.
    c.executionCtx.waitUntil(
      sendSignInLink(c.env, email, `${new URL(c.req.url).origin}/setup#${token}`).then(async (sent) => {
        if (!sent) {
          await c.env.DB.prepare(`DELETE FROM password_setups WHERE token_hash = ?1`).bind(tokenHash).run();
        }
      }),
    );
  }
  // Same answer either way, so this doesn't reveal which emails have accounts.
  return c.json({ ok: true });
});

// Consumes a one-time link (emailed, or from scripts/invite.mjs) and sets the user's password.
app.post("/api/setup-password", async (c) => {
  await rateLimit(c, c.env.AUTH_LIMITER, "auth");
  const body = await readJson(c);
  const token = str(body.token);
  const password = str(body.password);
  validatePassword(password);
  const invalid = "This link is invalid or has expired";
  if (!/^[0-9a-f]{64}$/.test(token)) fail(400, invalid);

  // Deleting with RETURNING claims the token atomically, so a link can only be used once.
  const claimed = await c.env.DB.prepare(
    `DELETE FROM password_setups WHERE token_hash = ?1 AND expires_at > unixepoch() RETURNING user_id`,
  )
    .bind(await sha256Hex(token))
    .first<{ user_id: string }>();
  if (!claimed) fail(400, invalid);

  const { hash, salt } = await hashPassword(password);
  const [, , , userResult] = await c.env.DB.batch<User & { email: string | null }>([
    // A password chosen here stops following the 8hues/shade password.
    c.env.DB.prepare(`UPDATE users SET password_hash = ?1, password_salt = ?2, pw_synced = 0 WHERE id = ?3`).bind(
      hash,
      salt,
      claimed.user_id,
    ),
    c.env.DB.prepare(`DELETE FROM password_setups WHERE user_id = ?1`).bind(claimed.user_id),
    c.env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?1`).bind(claimed.user_id),
    c.env.DB.prepare(`SELECT id, username, display_name, bio, avatar_key, header_key, email FROM users WHERE id = ?1`).bind(claimed.user_id),
  ]);
  const user = userResult.results[0] ?? fail(400, invalid);
  await clearLoginHandoffs(c, user.id);
  // The game too, or the forgotten password would go on working there. The link was
  // sent to this address (or an admin gave it to them), so the address is theirs.
  await setShadePassword(c.env, user.id, hash, salt, user.email);
  await startSession(c, user.id);
  return c.json({ user: publicUser(user) });
});

/**
 * Trades this cftwit session for a one-time token that shade redeems for a shade
 * session, so somebody who signed up here can reach the game at all. They have
 * no shade password, and shade's emailed magic link is the only other way in.
 *
 * The session is the whole proof of identity: the handoff is minted for the
 * caller's own id and there is no way to ask for anybody else's.
 */
app.post("/api/game-link", async (c) => {
  const user = requireUser(c);
  await rateLimit(c, c.env.WRITE_LIMITER, `write:${user.id}`);
  const token = await createGameHandoff(c.env, user.id);
  // No token means the row isn't there, so the url would bounce off shade's
  // /login. Say so instead of handing over a link that can't work.
  if (!token) fail(503, "Couldn't get you into .shade just now — try again in a moment");
  return c.json({ url: `${SHADE_HANDOFF_ENDPOINT}?token=${token}` });
});

app.post("/api/logout", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    await c.env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?1`).bind(await sha256Hex(token)).run();
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

app.get("/api/me", (c) => {
  const user = c.get("user");
  return c.json({ user: user ? publicUser(user) : null });
});

/**
 * Store one uploaded picture in R2 and return its key.
 *
 * The browser's content-type is never believed: the bytes are sniffed, exactly
 * as a tweet's image is, so a .jpg that is really something else is refused.
 */
async function putPicture(c: Ctx, file: File, what: string): Promise<string> {
  if (file.size > MAX_IMAGE_BYTES) fail(413, `Your ${what} is too large — 5 MB is the limit`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = sniffImage(bytes);
  if (!kind) fail(400, "Only JPEG, PNG, GIF and WebP images are supported");
  const key = `${crypto.randomUUID()}.${kind.ext}`;
  await c.env.MEDIA.put(key, bytes, { httpMetadata: { contentType: kind.type } });
  return key;
}

// Editing the profile. Sends multipart when there is a picture and JSON when
// there isn't, so changing only a name or bio stays a plain JSON request.
app.patch(
  "/api/me",
  bodyLimit({ maxSize: 2 * MAX_IMAGE_BYTES + 64 * 1024, onError: (c) => c.json({ error: "Upload is too large" }, 413) }),
  async (c) => {
    const user = requireUser(c);
    const multipart = (c.req.header("content-type") ?? "").includes("multipart/form-data");

    let displayName: string;
    let bio: string;
    let avatar: File | null = null;
    let header: File | null = null;
    let clearAvatar = false;
    let clearHeader = false;

    if (multipart) {
      await rateLimit(c, c.env.WRITE_LIMITER, `write:${user.id}`);
      const form = await c.req.parseBody();
      displayName = str(form.displayName).trim();
      bio = str(form.bio).trim();
      avatar = form.avatar instanceof File && form.avatar.size > 0 ? form.avatar : null;
      header = form.header instanceof File && form.header.size > 0 ? form.header : null;
      clearAvatar = str(form.clearAvatar) === "1";
      clearHeader = str(form.clearHeader) === "1";
    } else {
      const body = await readJson(c);
      displayName = str(body.displayName).trim();
      bio = str(body.bio).trim();
    }

    if (!displayName || charCount(displayName) > 50) fail(400, "Display name must be 1–50 characters");
    if (charCount(bio) > 160) fail(400, "Bio must be 160 characters or fewer");

    // Uploaded before the row is touched, so a failed upload changes nothing.
    const newAvatarKey = avatar ? await putPicture(c, avatar, "profile picture") : null;
    let newHeaderKey: string | null = null;
    try {
      newHeaderKey = header ? await putPicture(c, header, "header photo") : null;
    } catch (err) {
      if (newAvatarKey) c.executionCtx.waitUntil(c.env.MEDIA.delete(newAvatarKey));
      throw err;
    }

    const avatarKey = newAvatarKey ?? (clearAvatar ? null : user.avatar_key);
    const headerKey = newHeaderKey ?? (clearHeader ? null : user.header_key);

    try {
      await c.env.DB.prepare(`UPDATE users SET display_name = ?1, bio = ?2, avatar_key = ?3, header_key = ?4 WHERE id = ?5`)
        .bind(displayName, bio, avatarKey, headerKey, user.id)
        .run();
    } catch (err) {
      for (const key of [newAvatarKey, newHeaderKey]) if (key) c.executionCtx.waitUntil(c.env.MEDIA.delete(key));
      throw err;
    }

    // Only once the row points at the new picture: the replaced object is now
    // unreferenced, and deleting it earlier would blank the profile on failure.
    for (const [before, after] of [
      [user.avatar_key, avatarKey],
      [user.header_key, headerKey],
    ]) {
      if (before && before !== after) c.executionCtx.waitUntil(c.env.MEDIA.delete(before));
    }

    return c.json({
      user: {
        username: user.username,
        displayName,
        bio,
        avatarUrl: mediaUrl(avatarKey),
        headerUrl: mediaUrl(headerKey),
      },
    });
  },
);

// ---------- account settings ----------
//
// The /settings page. Changing the password and deleting the account both ask
// for the current password: a session left open on someone else's screen
// should not be enough to lock the owner out or erase them. Anyone who doesn't
// know theirs (imported members often never had one) gets it from "Email me a
// sign-in link", which lets them choose one.

async function checkPassword(c: Ctx, userId: string, password: string) {
  const row = await c.env.DB.prepare(`SELECT password_hash, password_salt FROM users WHERE id = ?1`)
    .bind(userId)
    .first<{ password_hash: string | null; password_salt: string | null }>();
  const ok =
    row?.password_hash && row.password_salt
      ? await verifyPassword(password.slice(0, 128), row.password_hash, row.password_salt)
      : false;
  if (!ok) fail(403, "That password isn't right");
}

app.get("/api/account", async (c) => {
  const user = requireUser(c);
  const row = await c.env.DB.prepare(`SELECT email FROM users WHERE id = ?1`).bind(user.id).first<{ email: string | null }>();
  return c.json({ username: user.username, email: row?.email ?? null });
});

app.post("/api/password", async (c) => {
  const user = requireUser(c);
  await rateLimit(c, c.env.AUTH_LIMITER, "auth");
  const body = await readJson(c);
  await checkPassword(c, user.id, str(body.currentPassword));
  const password = str(body.newPassword);
  validatePassword(password);

  const { hash, salt } = await hashPassword(password);
  const keep = await sha256Hex(getCookie(c, SESSION_COOKIE) ?? "");
  await c.env.DB.batch([
    // Chosen here, so it stops following the 8hues/shade password.
    c.env.DB.prepare(`UPDATE users SET password_hash = ?1, password_salt = ?2, pw_synced = 0 WHERE id = ?3`).bind(
      hash,
      salt,
      user.id,
    ),
    // Signed out everywhere else; this browser stays in.
    c.env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND token_hash <> ?2`).bind(user.id, keep),
    c.env.DB.prepare(`DELETE FROM password_setups WHERE user_id = ?1`).bind(user.id),
  ]);
  await clearLoginHandoffs(c, user.id);
  await setShadePassword(c.env, user.id, hash, salt);
  return c.json({ ok: true });
});

app.delete("/api/me", async (c) => {
  const user = requireUser(c);
  await rateLimit(c, c.env.AUTH_LIMITER, "auth");
  const body = await readJson(c);
  await checkPassword(c, user.id, str(body.password));

  // The game account goes first. If it can't, nothing is deleted: half an
  // account, with the half that's left unreachable from here, is worse than
  // asking them to try again.
  if (!(await deleteShadeAccount(c.env, user.id))) {
    fail(503, "Couldn't delete your .shade account just now, so nothing was deleted. Try again in a moment.");
  }

  const account = await c.env.DB.prepare(`SELECT email FROM users WHERE id = ?1`).bind(user.id).first<{ email: string | null }>();
  // Every post the cascade will take: theirs, and the replies under them.
  const { results: media } = await c.env.DB.prepare(
    `WITH RECURSIVE doomed(id) AS (
       SELECT id FROM tweets WHERE user_id = ?1
       UNION SELECT t.id FROM tweets t JOIN doomed d ON t.reply_to = d.id
     )
     SELECT media_key FROM tweets WHERE id IN (SELECT id FROM doomed) AND media_key IS NOT NULL`,
  )
    .bind(user.id)
    .all<{ media_key: string }>();

  if (account?.email) {
    // So neither member sync brings them back from 8hues. Shade wrote its own
    // copy of the address already; this covers an address that differs.
    try {
      await c.env.SHADE_DB.prepare(`INSERT OR IGNORE INTO deleted_accounts (email_hash) VALUES (?1)`)
        .bind(await deletedEmailHash(account.email))
        .run();
    } catch (err) {
      console.error("deleted_accounts write failed", String(err));
    }
  }
  // Sessions, posts, follows, likes, messages, notifications and links all cascade.
  await c.env.DB.prepare(`DELETE FROM users WHERE id = ?1`).bind(user.id).run();

  // Their pictures go with their posts' images, or they sit in R2 forever with
  // no row left pointing at them.
  const keys = [...media.map((m) => m.media_key), user.avatar_key, user.header_key].filter(
    (k): k is string => Boolean(k),
  );
  if (keys.length) {
    c.executionCtx.waitUntil(
      (async () => {
        for (let i = 0; i < keys.length; i += 1000) await c.env.MEDIA.delete(keys.slice(i, i + 1000));
      })().catch((err) => console.error("media cleanup failed", String(err))),
    );
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

// ---------- timelines ----------

app.get("/api/timeline", async (c) => {
  const user = requireUser(c);
  return c.json(
    await listTweets(
      c,
      `t.reply_to IS NULL AND (t.user_id = ?2 OR t.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?2))`,
      [user.id],
    ),
  );
});

app.get("/api/explore", async (c) => c.json(await listTweets(c, `t.reply_to IS NULL`)));
app.get("/api/news", async (c) => c.json(await listTweets(c, `t.reply_to IS NULL AND u.kind = 'news'`)));

app.get("/api/tags/:tag", async (c) => {
  const tag = c.req.param("tag");
  if (!/^[A-Za-z][A-Za-z0-9_]{1,49}$/.test(tag)) fail(404, "Not found");
  return c.json(await listTweets(c, `t.id IN (SELECT tweet_id FROM tweet_tags WHERE tag = ?2)`, [tag]));
});

/**
 * "For you": recent posts ranked by engagement and by the viewer's follow graph,
 * decayed by age, with repeat authors pushed down so one account can't fill the page.
 */
app.get("/api/foryou", async (c) => {
  const viewer = viewerId(c);
  const offset = Math.min(parseCursor(c.req.query("cursor")) ?? 0, 200);
  const { results } = await c.env.DB.prepare(
    `SELECT ${TWEET_COLUMNS},
            EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = ?1 AND f.followee_id = t.user_id) AS followed,
            (SELECT COUNT(*) FROM likes l JOIN follows f ON f.followee_id = l.user_id AND f.follower_id = ?1
              WHERE l.tweet_id = t.id) AS social_likes
     FROM tweets t JOIN users u ON u.id = t.user_id
     WHERE t.reply_to IS NULL
     ORDER BY t.id DESC LIMIT 400`,
  )
    .bind(viewer)
    .all<TweetRow & { followed: number; social_likes: number }>();

  const now = Date.now() / 1000;
  const kindWeight: Record<string, number> = { human: 1.4, ai: 1, news: 0.9 };
  const scored = results.map((r) => {
    const ageHours = Math.max(0, now - r.created_at) / 3600;
    const engagement = 1 + r.like_count + 2 * r.reply_count + 4 * r.followed + 2 * r.social_likes;
    const own = r.user_id === viewer ? 0.5 : 1;
    return { row: r, score: (engagement * (kindWeight[r.kind] ?? 1) * own) / Math.pow(ageHours + 2, 1.4) };
  });

  // Greedy pick with a per-author penalty for diversity.
  const ranked: TweetRow[] = [];
  const perAuthor = new Map<string, number>();
  const pool = [...scored];
  while (pool.length && ranked.length < offset + PAGE_SIZE) {
    let best = 0;
    let bestScore = -1;
    for (let i = 0; i < pool.length; i++) {
      const s = pool[i].score * Math.pow(0.3, perAuthor.get(pool[i].row.user_id) ?? 0);
      if (s > bestScore) {
        bestScore = s;
        best = i;
      }
    }
    const [chosen] = pool.splice(best, 1);
    perAuthor.set(chosen.row.user_id, (perAuthor.get(chosen.row.user_id) ?? 0) + 1);
    ranked.push(chosen.row);
  }
  const page = ranked.slice(offset, offset + PAGE_SIZE);
  const hasMore = pool.length > 0 && offset + PAGE_SIZE < 200;
  return c.json({ tweets: page.map(toTweet), nextCursor: hasMore ? offset + PAGE_SIZE : null });
});

app.get("/api/trending", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT max(tag) AS tag, COUNT(*) AS posts FROM tweet_tags
     WHERE created_at > unixepoch() - 86400 GROUP BY tag ORDER BY posts DESC, max(created_at) DESC LIMIT 10`,
  ).all<{ tag: string; posts: number }>();
  return c.json({ trending: results });
});

app.get("/api/suggestions", async (c) => {
  const viewer = viewerId(c);
  const { results } = await c.env.DB.prepare(
    `SELECT u.username, u.display_name, u.bio, u.kind, u.avatar_key,
            (SELECT COUNT(*) FROM follows WHERE followee_id = u.id) AS followers
     FROM users u
     WHERE u.activated = 1 AND u.id != ?1
       AND NOT EXISTS (SELECT 1 FROM follows WHERE follower_id = ?1 AND followee_id = u.id)
       AND EXISTS (SELECT 1 FROM tweets WHERE user_id = u.id)
     ORDER BY random() LIMIT 6`,
  )
    .bind(viewer)
    .all<{ username: string; display_name: string; bio: string; kind: string; avatar_key: string | null; followers: number }>();
  return c.json({
    users: results.map((u) => ({ username: u.username, displayName: u.display_name, bio: u.bio, kind: u.kind, avatarUrl: mediaUrl(u.avatar_key) })),
  });
});

// ---------- tweets ----------

app.post(
  "/api/tweets",
  bodyLimit({ maxSize: MAX_IMAGE_BYTES + 64 * 1024, onError: (c) => c.json({ error: "Upload is too large" }, 413) }),
  async (c) => {
    const user = requireUser(c);
    await rateLimit(c, c.env.WRITE_LIMITER, `write:${user.id}`);
    const form = await c.req.parseBody();
    const body = str(form.body).trim();
    const image = form.image instanceof File && form.image.size > 0 ? form.image : null;
    const replyTo = str(form.replyTo) ? parseId(str(form.replyTo)) : null;

    if (!body && !image) fail(400, "Write something or attach an image");
    if (tweetLength(body) > MAX_TWEET_CHARS) fail(400, `Posts are limited to ${MAX_TWEET_CHARS} characters`);
    if (replyTo !== null) {
      const parent = await c.env.DB.prepare(`SELECT 1 FROM tweets WHERE id = ?1`).bind(replyTo).first();
      if (!parent) fail(404, "The post you're replying to no longer exists");
    }

    let mediaKey: string | null = null;
    if (image) {
      if (image.size > MAX_IMAGE_BYTES) fail(413, "Images are limited to 5 MB");
      const bytes = new Uint8Array(await image.arrayBuffer());
      const kind = sniffImage(bytes);
      if (!kind) fail(400, "Only JPEG, PNG, GIF and WebP images are supported");
      mediaKey = `${crypto.randomUUID()}.${kind.ext}`;
      await c.env.MEDIA.put(mediaKey, bytes, { httpMetadata: { contentType: kind.type } });
    }

    try {
      const id = await createTweet(c.env.DB, { userId: user.id, body, mediaKey, replyTo });
      return c.json({ tweet: await getTweet(c, id) }, 201);
    } catch (err) {
      if (mediaKey) c.executionCtx.waitUntil(c.env.MEDIA.delete(mediaKey));
      throw err;
    }
  },
);

app.get("/api/tweets/:id", async (c) => {
  const id = parseId(c.req.param("id"));
  const tweet = (await getTweet(c, id)) ?? fail(404, "Post not found");
  const { results } = await c.env.DB.prepare(`${TWEET_SELECT} WHERE t.reply_to = ?2 ORDER BY t.id ASC LIMIT 100`)
    .bind(viewerId(c), id)
    .all<TweetRow>();
  return c.json({ tweet, replies: results.map(toTweet) });
});

app.delete("/api/tweets/:id", async (c) => {
  const user = requireUser(c);
  const id = parseId(c.req.param("id"));
  const tweet = await c.env.DB.prepare(`SELECT user_id FROM tweets WHERE id = ?1`).bind(id).first<{ user_id: string }>();
  if (!tweet) fail(404, "Post not found");
  if (tweet.user_id !== user.id) fail(403, "You can only delete your own posts");

  // Replies are removed by ON DELETE CASCADE, so collect the whole thread's media first.
  const media = await c.env.DB.prepare(
    `WITH RECURSIVE thread(id) AS (
       SELECT ?1 UNION ALL SELECT t.id FROM tweets t JOIN thread ON t.reply_to = thread.id
     )
     SELECT media_key FROM tweets WHERE id IN (SELECT id FROM thread) AND media_key IS NOT NULL`,
  )
    .bind(id)
    .all<{ media_key: string }>();
  await c.env.DB.prepare(`DELETE FROM tweets WHERE id = ?1`).bind(id).run();
  if (media.results.length) {
    c.executionCtx.waitUntil(c.env.MEDIA.delete(media.results.map((r) => r.media_key)));
  }
  return c.json({ ok: true });
});

async function likeRoute(c: Ctx, liked: boolean) {
  const user = requireUser(c);
  const id = parseId(c.req.param("id"));
  await rateLimit(c, c.env.WRITE_LIMITER, `write:${user.id}`);
  await setLike(c.env.DB, user.id, id, liked);
  const tweet = (await getTweet(c, id)) ?? fail(404, "Post not found");
  return c.json({ liked: tweet.liked, likeCount: tweet.likeCount });
}
app.put("/api/tweets/:id/like", (c) => likeRoute(c, true));
app.delete("/api/tweets/:id/like", (c) => likeRoute(c, false));

// ---------- users ----------

app.get("/api/users/:username", async (c) => {
  const row = await c.env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.bio, u.kind, u.created_at, u.avatar_key, u.header_key,
            (SELECT COUNT(*) FROM follows WHERE followee_id = u.id) AS followers,
            (SELECT COUNT(*) FROM follows WHERE follower_id = u.id) AS following,
            (SELECT COUNT(*) FROM tweets  WHERE user_id = u.id)     AS posts,
            EXISTS (SELECT 1 FROM follows WHERE follower_id = ?2 AND followee_id = u.id) AS is_following
     FROM users u WHERE u.username = ?1 AND u.activated = 1`,
  )
    .bind(c.req.param("username"), viewerId(c))
    .first<{
      id: string;
      username: string;
      display_name: string;
      bio: string;
      kind: string;
      created_at: number;
      avatar_key: string | null;
      header_key: string | null;
      followers: number;
      following: number;
      posts: number;
      is_following: number;
    }>();
  if (!row) fail(404, "User not found");
  const user = c.get("user");
  return c.json({
    profile: {
      username: row.username,
      displayName: row.display_name,
      bio: row.bio,
      kind: row.kind,
      createdAt: row.created_at,
      avatarUrl: mediaUrl(row.avatar_key),
      headerUrl: mediaUrl(row.header_key),
      followers: row.followers,
      following: row.following,
      posts: row.posts,
      isFollowing: Boolean(row.is_following),
      canMessage: user ? await canMessage(c.env.DB, user.id, row) : false,
    },
  });
});

app.get("/api/users/:username/tweets", async (c) => {
  const { id } = await findUser(c, c.req.param("username"));
  return c.json(await listTweets(c, `t.user_id = ?2`, [id]));
});

async function followRoute(c: Ctx, following: boolean) {
  const user = requireUser(c);
  await rateLimit(c, c.env.WRITE_LIMITER, `write:${user.id}`);
  const target = await findUser(c, c.req.param("username"));
  if (target.id === user.id) fail(400, "You can't follow yourself");
  await setFollow(c.env.DB, user.id, target.id, following);
  const count = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM follows WHERE followee_id = ?1`)
    .bind(target.id)
    .first<{ n: number }>();
  return c.json({ isFollowing: following, followers: count?.n ?? 0 });
}
app.put("/api/users/:username/follow", (c) => followRoute(c, true));
app.delete("/api/users/:username/follow", (c) => followRoute(c, false));

// ---------- notifications ----------

app.get("/api/badges", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ notifications: 0, messages: 0 });
  const row = await c.env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM notifications WHERE user_id = ?1 AND read = 0) AS notifications,
            (SELECT COUNT(*) FROM messages WHERE recipient_id = ?1 AND read_at IS NULL) AS messages`,
  )
    .bind(user.id)
    .first<{ notifications: number; messages: number }>();
  return c.json(row ?? { notifications: 0, messages: 0 });
});

app.get("/api/notifications", async (c) => {
  const user = requireUser(c);
  const { results } = await c.env.DB.prepare(
    `SELECT n.id, n.type, n.created_at, n.read, n.tweet_id, a.username, a.display_name, a.kind, a.avatar_key,
            substr(t.body, 1, 160) AS snippet
     FROM notifications n JOIN users a ON a.id = n.actor_id LEFT JOIN tweets t ON t.id = n.tweet_id
     WHERE n.user_id = ?1 ORDER BY n.id DESC LIMIT 60`,
  )
    .bind(user.id)
    .all<{
      id: number;
      type: string;
      created_at: number;
      read: number;
      tweet_id: number | null;
      username: string;
      display_name: string;
      kind: string;
      avatar_key: string | null;
      snippet: string | null;
    }>();
  return c.json({
    notifications: results.map((n) => ({
      id: n.id,
      type: n.type,
      createdAt: n.created_at,
      read: Boolean(n.read),
      tweetId: n.tweet_id,
      snippet: n.snippet,
      actor: { username: n.username, displayName: n.display_name, kind: n.kind, avatarUrl: mediaUrl(n.avatar_key) },
    })),
  });
});

app.post("/api/notifications/read", async (c) => {
  const user = requireUser(c);
  await c.env.DB.prepare(`UPDATE notifications SET read = 1 WHERE user_id = ?1 AND read = 0`).bind(user.id).run();
  return c.json({ ok: true });
});

// ---------- direct messages ----------

app.get("/api/messages", async (c) => {
  const user = requireUser(c);
  const { results } = await c.env.DB.prepare(
    `WITH mine AS (
       SELECT id, body, created_at, sender_id,
              CASE WHEN sender_id = ?1 THEN recipient_id ELSE sender_id END AS other
       FROM messages WHERE sender_id = ?1 OR recipient_id = ?1
     ),
     latest AS (SELECT other, max(id) AS id FROM mine GROUP BY other)
     SELECT m.body, m.created_at, m.sender_id = ?1 AS from_me, u.username, u.display_name, u.kind, u.avatar_key,
            (SELECT COUNT(*) FROM messages x WHERE x.sender_id = m.other AND x.recipient_id = ?1 AND x.read_at IS NULL) AS unread
     FROM latest l JOIN mine m ON m.id = l.id JOIN users u ON u.id = m.other
     ORDER BY m.id DESC LIMIT 50`,
  )
    .bind(user.id)
    .all<{
      body: string;
      created_at: number;
      from_me: number;
      username: string;
      display_name: string;
      kind: string;
      avatar_key: string | null;
      unread: number;
    }>();
  return c.json({
    conversations: results.map((r) => ({
      with: { username: r.username, displayName: r.display_name, kind: r.kind, avatarUrl: mediaUrl(r.avatar_key) },
      last: { body: r.body, createdAt: r.created_at, fromMe: Boolean(r.from_me) },
      unread: r.unread,
    })),
  });
});

app.get("/api/messages/:username", async (c) => {
  const user = requireUser(c);
  const other = await findUser(c, c.req.param("username"));
  const after = parseCursor(c.req.query("after")) ?? 0;
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM (
       SELECT id, sender_id, body, created_at FROM messages
       WHERE ((sender_id = ?1 AND recipient_id = ?2) OR (sender_id = ?2 AND recipient_id = ?1)) AND id > ?3
       ORDER BY id DESC LIMIT 100
     ) ORDER BY id ASC`,
  )
    .bind(user.id, other.id, after)
    .all<{ id: number; sender_id: string; body: string; created_at: number }>();
  if (results.some((m) => m.sender_id === other.id)) {
    await c.env.DB.prepare(
      `UPDATE messages SET read_at = unixepoch() WHERE sender_id = ?1 AND recipient_id = ?2 AND read_at IS NULL`,
    )
      .bind(other.id, user.id)
      .run();
  }
  return c.json({
    with: { username: other.username, displayName: other.display_name, kind: other.kind },
    canMessage: await canMessage(c.env.DB, user.id, other),
    messages: results.map((m) => ({ id: m.id, body: m.body, createdAt: m.created_at, fromMe: m.sender_id === user.id })),
  });
});

app.post("/api/messages/:username", async (c) => {
  const user = requireUser(c);
  await rateLimit(c, c.env.WRITE_LIMITER, `write:${user.id}`);
  const other = await findUser(c, c.req.param("username"));
  const body = str((await readJson(c)).body).trim();
  if (!body) fail(400, "Write a message first");
  if (charCount(body) > MAX_DM_CHARS) fail(400, `Messages are limited to ${MAX_DM_CHARS} characters`);
  if (!(await canMessage(c.env.DB, user.id, other))) {
    fail(403, `You can message @${other.username} once they follow you`);
  }
  const row = await c.env.DB.prepare(
    `INSERT INTO messages (sender_id, recipient_id, body) VALUES (?1, ?2, ?3) RETURNING id, created_at`,
  )
    .bind(user.id, other.id, body)
    .first<{ id: number; created_at: number }>();
  if (other.kind === "ai") c.executionCtx.waitUntil(replyToDirectMessage(c.env, other.id, user.id));
  return c.json({ message: { id: row!.id, body, createdAt: row!.created_at, fromMe: true } }, 201);
});

// ---------- media ----------

app.get("/media/:key", async (c) => {
  const key = c.req.param("key");
  if (!MEDIA_KEY_RE.test(key)) fail(404, "Not found");
  const object = await c.env.MEDIA.get(key);
  if (!object) fail(404, "Not found");
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "public, max-age=31536000, immutable");
  return new Response(object.body, { headers });
});

// ---------- cron ----------
// Fires every 5 minutes, offset from shade's quarter-hour cron (see wrangler.jsonc).

async function step(name: string, fn: () => Promise<unknown>) {
  try {
    const result = await fn();
    if (result) console.log(name, result);
  } catch (err) {
    console.error(`${name} failed`, err);
  }
}

export default {
  fetch: app.fetch,
  async scheduled(controller, env) {
    const minute = new Date(controller.scheduledTime).getUTCMinutes();
    const accounts = await ensureAccounts(env);
    const firstNews = !(await env.DB.prepare(`SELECT 1 FROM news_items LIMIT 1`).first());

    if (minute % 15 === 7) {
      await step("member sync", async () => {
        const r = await syncMembers(env);
        return r.imported || r.passwordsUpdated || r.removed || r.failedSources.length ? r : null;
      });
    }
    if (minute % 15 === 2 || firstNews) {
      await step("news", async () => ({ posted: await postNews(env, accounts, firstNews ? 3 : 1) }));
    }
    await step("bots", () => runBots(env, accounts));
  },
} satisfies ExportedHandler<Env>;
