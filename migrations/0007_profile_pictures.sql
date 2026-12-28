-- Profile pictures and header photos.
--
-- Both are R2 object keys in the same `<uuid>.<ext>` shape that tweet images
-- already use, so GET /media/:key serves them with no new route and the existing
-- MEDIA_KEY_RE check still guards the path. NULL means "no picture", and the
-- client falls back to the generated initial-in-a-circle it has always drawn.
--
-- Purely additive: two nullable columns on a table nothing else is changing.
ALTER TABLE users ADD COLUMN avatar_key TEXT;
ALTER TABLE users ADD COLUMN header_key TEXT;
