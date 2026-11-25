-- 0010 (MariaDB): the "campaigns" API key scope (ADR 0012, 2026-11-26). See 0001 for the conventions.
--
-- A key with this scope may save a campaign's details and set its Active switch, for a user with
-- Campaign tools: the PC's programs set campaigns up from a campaign link without the browser.
-- The only change is the list of scope names the check allows (and room for five of them).
--
-- Nothing here is read by the engine, and nothing changes what is published or when.

ALTER TABLE api_key DROP CONSTRAINT api_key_scopes_ck;
-- statement
ALTER TABLE api_key ADD CONSTRAINT api_key_scopes_ck CHECK (scopes REGEXP '^(read|media|drafts|schedule|campaigns)(,(read|media|drafts|schedule|campaigns)){0,4}$');
