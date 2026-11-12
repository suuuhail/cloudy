-- 0101: engine fixes from the M1 review (engine.md §4, §10, §12, §13.1, §13.2; I3, I4, I10).
--
-- part.state 'replaced'      A natively scheduled part the platform never published (verify at due +
--                            delay found it missing or not public). When the person chooses "It's not
--                            there, publish now" (engine.md §10: "a new attempt"), a new part takes its
--                            place: the old part's accepted attempt can never be committed again (I3,
--                            I4), and its idempotency key would replay the old result. The replaced
--                            part keeps its ledger for history and never counts as live or pending.
-- part guard (I10)           A live part stays live (or becomes replaced by the person's decision); a
--                            platform id, once recorded on a part, never changes; replaced is final.
--                            Backstop for "edits never rewrite a recorded success".
-- delivery.stop_requested_at "Cancel" during publishing means "stop after the current part" (§13.2).
--                            The request is stored, so a current part that resolves as absent, rejected
--                            or not sent is skipped instead of being sent again.
-- attempt.absent_by_lookup   reconciled_absent decided by a lookup (fingerprint search), not by an
--                            authoritative read. A later "found" on that part raises possible_duplicate
--                            (§10 "Found after absent"), whatever the channel's declared strategy.
-- part_platform_id_idx       Reconcile refuses a lookup match already recorded for another part of the
--                            same channel (one platform post never belongs to two deliveries).

alter table part drop constraint if exists part_state_check;
alter table part add constraint part_state_check check (state in ('pending', 'live', 'failed', 'skipped', 'replaced'));

create function cc_part_guard() returns trigger
  language plpgsql
  as $$
begin
  if old.state = 'replaced' and new.state <> 'replaced' then
    raise exception 'part ledger: a replaced part stays replaced' using errcode = 'P0001';
  end if;
  if old.state = 'live' and new.state not in ('live', 'replaced') then
    raise exception 'part ledger: a live part stays live (I10), got %', new.state using errcode = 'P0001';
  end if;
  if old.platform_id is not null and new.platform_id is distinct from old.platform_id then
    raise exception 'part ledger: platform_id is immutable once recorded (I10)' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger part_guard before update on part for each row execute function cc_part_guard();

alter table delivery add column stop_requested_at timestamptz;

alter table attempt add column absent_by_lookup boolean not null default false;

create index part_platform_id_idx on part (platform_id) where platform_id is not null;
