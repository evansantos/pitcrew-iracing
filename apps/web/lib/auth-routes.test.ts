import { describe, expect, it } from "vitest";
import {
  isProtectedPath,
  localeOfPath,
  signInPath,
  signUpPath,
} from "./auth-routes";

describe("auth routes", () => {
  it("reads the locale from the path", () => {
    expect(localeOfPath("/pt-BR/sessions")).toBe("pt-BR");
    expect(localeOfPath("/en")).toBe("en");
    expect(localeOfPath("/sessions")).toBe("en");
    expect(localeOfPath("/fr/sessions")).toBe("en");
  });

  it("builds locale-prefixed sign-in and sign-up paths", () => {
    expect(signInPath("pt-BR")).toBe("/pt-BR/sign-in");
    expect(signUpPath("en")).toBe("/en/sign-up");
  });

  it("protects sessions and relay, and leaves the spectator view public", () => {
    for (const path of [
      "/sessions",
      "/en/sessions",
      "/pt-BR/sessions/",
      "/en/sessions/6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
      "/pt-BR/sessions/6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b/replay",
      "/en/relay",
      "/pt-BR/relay",
    ]) {
      expect(isProtectedPath(path), path).toBe(true);
    }
    for (const path of [
      "/",
      "/en",
      "/pt-BR/sign-in",
      "/en/sessionsx",
      "/en/about/sessions",
      "/en/view",
      "/pt-BR/view",
      "/view",
    ]) {
      expect(isProtectedPath(path), path).toBe(false);
    }
  });
});
