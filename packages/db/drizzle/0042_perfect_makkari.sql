ALTER TABLE `attempts` ADD `wait_json` text;--> statement-breakpoint
ALTER TABLE `harness_accounts` ADD `max_concurrent_runs` integer;--> statement-breakpoint
ALTER TABLE `harness_runs` ADD `pid` integer;--> statement-breakpoint
ALTER TABLE `stage_runs` ADD `wait_json` text;