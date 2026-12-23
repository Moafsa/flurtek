// Porta de entrada do webhook do ConextBot: quem passa, quem é recusado e o que vai para o log.
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { GET, POST } from "@/app/api/webhooks/conextbot/route";

const URL_BASE = "https://exemplo/api/webhooks/conextbot";
const TOKEN = "token-de-teste-123";
const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
const post = (query: string, headers: Record<string, string> = {}) => POST(new Request(`${URL_BASE}${query}`, { method: "POST", body, headers }));

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.stubEnv("CONEXTBOT_WEBHOOK_TOKEN", TOKEN);
  vi.stubEnv("CONEXTBOT_WEBHOOK_SECRET", "");
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllEnvs();
  warn.mockRestore();
  await db.webhookEvent.deleteMany({ where: { payload: { path: ["entry"], equals: [] } } });
});

describe("webhook do ConextBot", () => {
  it("recusa sem token ou com token errado e anota o motivo sem o token", async () => {
    expect((await post("")).status).toBe(401);
    expect((await post("?token=errado")).status).toBe(401);
    expect((await GET(new Request(`${URL_BASE}?token=${TOKEN.slice(0, -1)}`))).status).toBe(401);
    const log = warn.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(log).toContain("chamada sem token");
    expect(log).toContain("token diferente (chegou com 6 caracteres)");
    expect(log).not.toContain(TOKEN.slice(0, -1));
  });

  it("aceita o token certo sem anotar recusa", async () => {
    expect((await post(`?token=${TOKEN}`)).status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
  });

  it("com segredo, confere a assinatura no cabeçalho X-Conext-Signature", async () => {
    vi.stubEnv("CONEXTBOT_WEBHOOK_SECRET", "segredo");
    const good = `sha256=${createHmac("sha256", "segredo").update(body).digest("hex")}`;
    expect((await post(`?token=${TOKEN}`, { "x-conext-signature": good })).status).toBe(200);
    expect((await post(`?token=${TOKEN}`, { "x-conext-signature": "sha256=00" })).status).toBe(401);
  });
});
