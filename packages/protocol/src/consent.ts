import * as z from "zod";

/**
 * `consent: true` carries a display name. `consent: false` carries null.
 * A discriminated union so `z.toJSONSchema` emits the rule for Ajv.
 * Member ids are not part of the contract.
 */
export function withDriverConsent<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.discriminatedUnion("consent", [
    z.strictObject({
      ...shape,
      consent: z.literal(true),
      displayName: z.string().min(1),
    }),
    z.strictObject({
      ...shape,
      consent: z.literal(false),
      displayName: z.null(),
    }),
  ]);
}
