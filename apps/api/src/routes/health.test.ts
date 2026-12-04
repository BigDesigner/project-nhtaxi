import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import app, { generateOpenApiJson } from "../app";
import worker from "../index";

describe("GET /api/healthz", () => {
  it("returns ok status", async () => {
    const res = await app.request("/api/healthz", {}, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: "ok", environment: env.ENVIRONMENT });
  });
});

describe("GET /api/openapi.json", () => {
  it("serves the packaged document with the same bytes as the current schemas", async () => {
    const res = await worker.fetch(new Request("https://api.nhtaxi.com/api/openapi.json"), env, createExecutionContext());

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.text()).toBe(generateOpenApiJson());
  });
});
