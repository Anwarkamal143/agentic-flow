CREATE TABLE `artifact_removals` (
	`artifact_id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`content_hash` text NOT NULL,
	`bytes` integer NOT NULL,
	`state` text NOT NULL,
	`removed_at` text,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `retention_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `retention` (
	`id` text PRIMARY KEY NOT NULL,
	`enabled_days` integer,
	`enabled_at` text,
	`enabled_by` text,
	`preview_id` text,
	`preview_days` integer,
	`version` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `retention_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`days` integer NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`files` integer NOT NULL,
	`bytes` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `retention_runs_running` ON `retention_runs` (`state`) WHERE "state" = 'running';