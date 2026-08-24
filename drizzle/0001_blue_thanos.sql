CREATE TABLE IF NOT EXISTS `style_profiles` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`config` text NOT NULL,
	`semantics` text NOT NULL,
	`evidence` text NOT NULL,
	`reference_count` integer DEFAULT 1 NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `style_profiles_name_unique` ON `style_profiles` (`name`);