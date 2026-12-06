import { loadConfig } from "../config.js";
import { migrateDatabase } from "./migrate.js";

const config = loadConfig();
await migrateDatabase(config.databaseUrl);
