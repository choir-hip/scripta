import { describe, expect, it } from "vitest";
import {
  requestOriginIsMobileApp,
  requestOriginIsTrusted,
} from "../origins";

describe("origins", () => {
  const prodEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    FRONTEND_URL: "https://app.example.org",
  };

  it("recognizes Capacitor bundled mobile origins only", () => {
    expect(requestOriginIsMobileApp("capacitor://localhost")).toBe(true);
    expect(requestOriginIsMobileApp("https://localhost")).toBe(true);

    expect(requestOriginIsMobileApp("http://localhost")).toBe(false);
    expect(requestOriginIsMobileApp("https://localhost:3000")).toBe(false);
    expect(requestOriginIsMobileApp("capacitor://localhost:8080")).toBe(false);
    expect(requestOriginIsMobileApp("capacitor://evil.example")).toBe(false);
    expect(requestOriginIsMobileApp("https://app.example.org")).toBe(false);
    expect(requestOriginIsMobileApp(undefined)).toBe(false);
    expect(requestOriginIsMobileApp("not-a-url")).toBe(false);
  });

  it("never grants cookie-CSRF trust to mobile origins in production", () => {
    expect(requestOriginIsTrusted("https://app.example.org", prodEnv)).toBe(
      true,
    );
    expect(requestOriginIsTrusted("capacitor://localhost", prodEnv)).toBe(
      false,
    );
    expect(requestOriginIsTrusted("https://localhost", prodEnv)).toBe(false);
    expect(requestOriginIsTrusted("https://attacker.example", prodEnv)).toBe(
      false,
    );
  });
});
