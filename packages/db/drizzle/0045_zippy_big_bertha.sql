CREATE TABLE `account_changes` (
	`id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`from_account_id` text NOT NULL,
	`to_account_id` text,
	`to_name` text NOT NULL,
	`harness_json` text NOT NULL,
	`confirmed_by` text NOT NULL,
	`confirmed_at` text NOT NULL,
	`ended_at` text,
	`failed_check` text,
	`config_written` integer NOT NULL,
	FOREIGN KEY (`from_account_id`) REFERENCES `harness_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`to_account_id`) REFERENCES `harness_accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `account_changes_pending` ON `account_changes` (`state`) WHERE "state" = 'pending';--> statement-breakpoint
ALTER TABLE `harness_accounts` ADD `harness_json` text;--> statement-breakpoint
ALTER TABLE `harness_accounts` ADD `config_mismatch` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `held_by_account_change` text;