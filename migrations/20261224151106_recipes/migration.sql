CREATE TABLE `recipes` (
	`id` text PRIMARY KEY,
	`user_id` text NOT NULL,
	`household_id` text,
	`title` text NOT NULL,
	`content_json` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT `fk_recipes_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`)
);
--> statement-breakpoint
CREATE INDEX `recipes_user_updated` ON `recipes` (`user_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `recipes_household_updated` ON `recipes` (`household_id`,`updated_at`);