-- 0005 (MariaDB): two repairs found by the review of the port. See 0001 for the conventions.
--
-- 1. engine_job_phase_claim_idx. A prepare claim and a commit claim both read free rows through
--    engine_job_claim_idx (claimed_at, run_at) and filtered the phase afterwards. MariaDB keeps
--    the lock on every row such a read passes until the claim's transaction ends, also on rows of
--    the other phase, so a commit claim running next to a prepare claim skipped commit jobs that
--    were due and found nothing. With the phase first in the index a claim touches rows of its own
--    phase only. The old index stays (the "which queues have due jobs" read still fits it).
--
-- 2. part.platform_id and attempt.platform_id held any length on Postgres (text). At 255
--    characters a longer post id from a platform could not be recorded: the post was live and the
--    delivery ended in needs_review. 768 characters is the most an index on the whole column
--    allows (part_platform_id_idx).

ALTER TABLE engine_job ADD KEY engine_job_phase_claim_idx (phase, claimed_at, run_at);
-- statement
ALTER TABLE part MODIFY platform_id VARCHAR(768) NULL;
-- statement
ALTER TABLE attempt MODIFY platform_id VARCHAR(768) NULL;
