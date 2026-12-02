-- One-time links that sign a person in, for accounts created by another app.
--
-- POST /api/provision lets something else — anything sharing this account's
-- provisioning secret — create a member here and hand them straight in, without
-- them typing a password they were never given or waiting on an email. The
-- caller gets back a url holding one of these tokens and redirects the person
-- to it.
--
-- Only the sha256 of the token is stored, so a reader of this table cannot
-- redeem anything: the token itself exists only in the response to the caller.
-- Single use, and short-lived, because it is a bearer credential sitting in a
-- URL. The same shape as shade's auth_handoffs, which carries people the other
-- way — from here into the game.
--
-- expires_at is unixepoch seconds, matching sessions and password_setups rather
-- than shade's ISO text. Each database keeps its own convention; mixing them is
-- what made shade's first cleanup sweep delete live rows.
CREATE TABLE login_handoffs (
  token_hash TEXT    PRIMARY KEY,
  user_id    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);

-- Cascade children want an index, or deleting a user scans the whole table.
CREATE INDEX login_handoffs_user ON login_handoffs(user_id);
