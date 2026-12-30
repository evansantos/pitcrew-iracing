import rule from "../rules/require-wire-parse.js";
import { createTester } from "./helpers.js";

const tester = createTester();

tester.run("require-wire-parse", rule, {
  valid: [
    {
      name: "live client parses JSON with parseWireMessage",
      filename: "apps/web/lib/live/connection.ts",
      code: `
        function onMessage(event) {
          let input;
          try {
            input = JSON.parse(event.data);
          } catch {
            return;
          }
          const parsed = parseWireMessage(input);
          if (parsed.ok) return parsed.message;
        }
      `,
    },
    {
      name: "ingest parses JSON with parseWireMessage",
      filename: "apps/server/src/ingest.ts",
      code: `
        function accept(data) {
          let input;
          try {
            input = JSON.parse(textOf(data));
          } catch {
            return;
          }
          const parsed = parseWireMessage(input);
          return parsed;
        }
      `,
    },
    {
      name: "API client parses response JSON with a schema",
      filename: "apps/web/lib/api.ts",
      code: `
        async function json(schema, response) {
          return schema.parse(await response.json());
        }
      `,
    },
    {
      name: "replay re-parses each raw frame",
      filename: "apps/web/lib/api.ts",
      code: `
        function frames(page) {
          return page.frames
            .filter(isRawFrame)
            .map((frame) => relayRawFrameMessageSchema.parse(frame));
        }
      `,
    },
    {
      name: "tests may JSON.parse fixtures",
      filename: "apps/web/lib/live/connection.test.ts",
      code: `
        const canonical = JSON.parse(raw);
      `,
    },
    {
      name: "recorder reads already-accepted stored lines",
      filename: "apps/server/src/recording.ts",
      code: `
        const parsed = JSON.parse(text) as { type?: string };
      `,
    },
    {
      name: "local clone via JSON.parse(JSON.stringify) is not wire input",
      filename: "apps/web/lib/api.ts",
      code: `
        function clone(value) {
          return JSON.parse(JSON.stringify(value));
        }
      `,
    },
    {
      name: "safeParseAsync counts as schema validation",
      filename: "apps/web/lib/api.ts",
      code: `
        async function load(schema, response) {
          return schema.safeParseAsync(await response.json());
        }
      `,
    },
  ],
  invalid: [
    {
      name: "live client uses JSON.parse without parseWireMessage",
      filename: "apps/web/lib/live/connection.ts",
      code: `
        function onMessage(event) {
          const input = JSON.parse(event.data);
          return input.payload;
        }
      `,
      errors: [{ messageId: "unparsed" }],
    },
    {
      name: "ingest trusts JSON.parse with a cast",
      filename: "apps/server/src/ingest.ts",
      code: `
        function accept(data) {
          const input = JSON.parse(textOf(data)) as { type: string };
          return input.type;
        }
      `,
      errors: [{ messageId: "unparsed" }],
    },
    {
      name: "API response JSON used without a schema",
      filename: "apps/web/lib/api.ts",
      code: `
        async function load(response) {
          const page = await response.json();
          return page.frames;
        }
      `,
      errors: [{ messageId: "unparsed" }],
    },
    {
      name: "JSON.parse through globalThis still needs a schema",
      filename: "apps/web/lib/live/connection.ts",
      code: `
        function onMessage(event) {
          const input = globalThis.JSON.parse(event.data);
          return input.payload;
        }
      `,
      errors: [{ messageId: "unparsed" }],
    },
    {
      name: "web .mts JSON.parse still needs parseWireMessage",
      filename: "apps/web/lib/live/connection.mts",
      code: `
        function onMessage(event) {
          const input = JSON.parse(event.data);
          return input.payload;
        }
      `,
      errors: [{ messageId: "unparsed" }],
    },
  ],
});
