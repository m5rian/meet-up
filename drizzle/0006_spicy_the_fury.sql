-- Manual "free" overrides (busy = 0) were retired when availability became
-- everything-free-by-default; only busy = 1 (custom unavailability) remains.
DELETE FROM `manual_blocks` WHERE `busy` = 0;--> statement-breakpoint
ALTER TABLE `events` DROP COLUMN `time_window_start`;--> statement-breakpoint
ALTER TABLE `events` DROP COLUMN `time_window_end`;--> statement-breakpoint
ALTER TABLE `events` DROP COLUMN `slot_granularity_minutes`;