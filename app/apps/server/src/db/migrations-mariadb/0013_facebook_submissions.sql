-- 0013 (MariaDB): Facebook posts are submitted to Content Rewards too (ADR 0017,
-- docs/spec/clip-submissions.md v4). See 0001 for the conventions.
--
-- clip_submission.platform may now hold 'facebook' as well as 'instagram' and 'youtube': its check
-- is dropped and made again. No row changes, and nothing here is read by the engine.

ALTER TABLE clip_submission DROP CONSTRAINT clip_submission_platform_ck;
-- statement
ALTER TABLE clip_submission ADD CONSTRAINT clip_submission_platform_ck CHECK (platform IN ('instagram', 'youtube', 'facebook'));
