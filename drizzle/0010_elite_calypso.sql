CREATE TABLE `cron_state` (
	`job` text PRIMARY KEY NOT NULL,
	`cursor` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
ALTER TABLE `holding` ADD `settle_version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `orders` ADD `settle_token` text;