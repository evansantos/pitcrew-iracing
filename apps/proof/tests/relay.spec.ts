import { FakeRelay } from "../src/relay.js";
import { expect, test } from "../src/test.js";

test("a pairing code pairs one relay, once", {
  tag: "@relay-pair-once",
}, async ({ owner }) => {
  const code = await owner.pairingCode();
  expect((await FakeRelay.pair(code)).status).toBe(201);
  expect((await FakeRelay.pair(code)).status).toBe(400);
});
