import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

function rootFile(name: string): string {
  return readFileSync(new URL(`../../../${name}`, import.meta.url), "utf8");
}

it("passes every documented server variable through pnpm dev", () => {
  // Turbo strips what it does not list, so a missing name is ignored silently.
  const turbo = JSON.parse(rootFile("turbo.json")) as {
    tasks: { dev: { passThroughEnv: string[] } };
  };
  const documented = [
    ...rootFile(".env.example").matchAll(/^(?:# )?([A-Z][A-Z0-9_]*)=/gm),
  ]
    .map((match) => match[1])
    // Only the migration command reads it, and that does not run through dev.
    .filter((name) => name !== "MIGRATION_DATABASE_URL");
  expect(documented).toContain("OBJECT_STORAGE_BUCKET");
  expect(turbo.tasks.dev.passThroughEnv).toEqual(
    expect.arrayContaining(documented),
  );
});
