CREATE TABLE `backups` (
	`id` text PRIMARY KEY NOT NULL,
	`directory` text NOT NULL,
	`state` text NOT NULL,
	`requested_by` text NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`error` text,
	`files` integer,
	`bytes` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `backups_running` ON `backups` (`state`) WHERE "state" = 'running';--> statement-breakpoint
CREATE TABLE `restores` (
	`id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`backed_up_at` text NOT NULL,
	`version` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `restores_unreleased` ON `restores` ((1)) WHERE "state" <> 'released';