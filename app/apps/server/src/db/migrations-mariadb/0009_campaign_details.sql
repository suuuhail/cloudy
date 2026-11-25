-- 0009 (MariaDB): campaign details, the Active switch, and who may use the Campaigns section
-- (ADR 0012). See 0001 for the conventions.
--
-- Numbered 0009 after 0008 (API keys). 0007 stays free for the parked clip-submissions change
-- (ADR 0010), which was never deployed.
--
-- 1. user_status.campaign_tools_at: since when the owner lets this user use the Campaigns
--    section. NULL: not allowed. The owner always may and needs no row.
-- 2. campaign.active: the user's Active switch (1: active). It stops the PC's hand-offs and runs
--    for the campaign; posts already scheduled in Cloudy still go out. active_changed_at says
--    when it last changed.
-- 3. campaign.details: the campaign's posting rules as one JSON object, checked by the app
--    (packages/shared/src/api/campaign-details.ts). NULL until first saved.
-- 4. campaign.reminder_armed_at: the next-batch reminder (campaign-stock.ts). Set when the
--    campaign was seen with more clips left to post than its reminder level; the reminder fires,
--    and clears it, when the count falls to the level. NULL: nothing to remind of.
--
-- Nothing here is read by the engine, and nothing changes what is published or when.

ALTER TABLE user_status ADD COLUMN campaign_tools_at DATETIME(3) NULL AFTER disabled_at;
-- statement
ALTER TABLE campaign ADD COLUMN active TINYINT(1) NOT NULL DEFAULT 1 AFTER name_key;
-- statement
ALTER TABLE campaign ADD COLUMN active_changed_at DATETIME(3) NULL AFTER active;
-- statement
ALTER TABLE campaign ADD COLUMN details JSON NULL AFTER active_changed_at;
-- statement
ALTER TABLE campaign ADD COLUMN details_updated_at DATETIME(3) NULL AFTER details;
-- statement
ALTER TABLE campaign ADD CONSTRAINT campaign_details_object_ck CHECK (details IS NULL OR JSON_TYPE(details) = 'OBJECT');
-- statement
ALTER TABLE campaign ADD COLUMN reminder_armed_at DATETIME(3) NULL AFTER details_updated_at;
