import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

export type AppDatabase = PostgresJsDatabase<typeof schema>;

export function openDatabase(
  databaseUrl: string,
  poolMax = 10,
): {
  db: AppDatabase;
  close: () => Promise<void>;
} {
  const client = postgres(databaseUrl, { max: poolMax });
  return {
    db: drizzle(client, { schema }),
    close: async () => {
      await client.end();
    },
  };
}
