import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { type AppDatabase, openDatabase } from "./client.js";
import { migrateDatabase } from "./migrate.js";

export interface TestDatabase {
  db: AppDatabase;
  databaseUrl: string;
  close: () => Promise<void>;
}

/**
 * A migrated, empty database for one test file.
 *
 * With PITCREW_TEST_DATABASE_URL set (a Postgres 16 server the tests may
 * create databases on), each call creates and later drops its own database
 * there. Otherwise it starts a throwaway postgres:16-alpine container.
 */
export async function startTestDatabase(): Promise<TestDatabase> {
  const serverUrl = process.env.PITCREW_TEST_DATABASE_URL;
  if (serverUrl !== undefined && serverUrl !== "") {
    return createOnServer(serverUrl);
  }
  return startContainer();
}

async function createOnServer(serverUrl: string): Promise<TestDatabase> {
  const name = `pitcrew_test_${randomBytes(6).toString("hex")}`;
  const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${name}`);
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const databaseUrl = url.toString();
  await migrateDatabase(databaseUrl);
  const opened = openDatabase(databaseUrl);
  return {
    db: opened.db,
    databaseUrl,
    close: async () => {
      await opened.close();
      await admin.unsafe(`drop database if exists ${name} with (force)`);
      await admin.end();
    },
  };
}

async function startContainer(): Promise<TestDatabase> {
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
  const container = await new PostgreSqlContainer("postgres:16-alpine").start();
  const databaseUrl = container.getConnectionUri();
  await migrateDatabase(databaseUrl);
  const opened = openDatabase(databaseUrl);
  return {
    db: opened.db,
    databaseUrl,
    close: async () => {
      await opened.close();
      await container.stop();
    },
  };
}
