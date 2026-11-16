import { loadConfig } from "./config";
import { runMigrations } from "./db/migrate";

// Entry point of `npm run db:migrate` and of the compose stack's one-shot migrate service.
runMigrations(loadConfig().databaseUrl)
	.then(() => {
		console.log("Migrations applied");
	})
	.catch((error: unknown) => {
		console.error("Migration failed:", error instanceof Error ? error.message : error);
		process.exitCode = 1;
	});
