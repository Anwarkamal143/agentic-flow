CREATE TABLE `budget_periods` (
	`budget_id` text NOT NULL,
	`period` text NOT NULL,
	`added` real NOT NULL,
	`accepted_unknown_runs` integer NOT NULL,
	`accepted_unenforceable` integer NOT NULL,
	`warned_at` text,
	PRIMARY KEY(`budget_id`, `period`),
	FOREIGN KEY (`budget_id`) REFERENCES `budgets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `budgets` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`subject_id` text NOT NULL,
	`unit` text NOT NULL,
	`warn` real,
	`soft` real,
	`hard` real,
	`cancel_on_hard` integer NOT NULL,
	`version` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `budgets_subject` ON `budgets` (`scope`,`subject_id`,`unit`);--> statement-breakpoint
ALTER TABLE `harness_runs` ADD `stop_requested_by` text;