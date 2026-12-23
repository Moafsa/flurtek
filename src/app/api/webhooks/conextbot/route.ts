import { handleWebhook } from "@/server/channels/webhook-service";
import { safeEqual as same, validSignature } from "@/server/channels/signature";

export const dynamic = "force-dynamic";
const MAX_BODY = 1_000_000;

// null = liberado; senão, o motivo da recusa (vai para o log, nunca com o token).
function refusal(req: Request, raw: string): string | null {
  const token = process.env.CONEXTBOT_WEBHOOK_TOKEN;
  if (!token) return "CONEXTBOT_WEBHOOK_TOKEN não configurado";
  const given = new URL(req.url).searchParams.get("token") ?? req.headers.get("x-webhook-token") ?? "";
  if (!given) return "chamada sem token";
  if (!same(given, token)) return `token diferente (chegou com ${given.length} caracteres)`;
  const secret = process.env.CONEXTBOT_WEBHOOK_SECRET;
  if (!secret) return null;
  const header =
    req.headers.get("x-conext-signature") ?? req.headers.get("x-hub-signature-256") ?? req.headers.get("x-signature") ?? req.headers.get("x-conextbot-signature");
  if (!header) return "sem assinatura";
  return validSignature(raw, header, secret) ? null : "assinatura não confere com CONEXTBOT_WEBHOOK_SECRET";
}

function logRefusal(req: Request, reason: string) {
  const agent = (req.headers.get("user-agent") ?? "?").slice(0, 80);
  console.warn(`[webhook conextbot] ${req.method} recusado: ${reason} · de ${agent}`);
}

// Verificação de endereço (algumas plataformas chamam por GET antes de ativar o webhook).
export async function GET(req: Request) {
  const reason = refusal(req, "");
  if (reason) {
    if (process.env.CONEXTBOT_WEBHOOK_SECRET) return new Response("ok", { status: 200 }); // sem corpo para assinar
    logRefusal(req, reason);
    return new Response("não autorizado", { status: 401 });
  }
  const challenge = new URL(req.url).searchParams.get("hub.challenge");
  return new Response(challenge ?? "ok", { status: 200 });
}

export async function POST(req: Request) {
  if (!process.env.CONEXTBOT_WEBHOOK_TOKEN) return new Response("webhook não configurado", { status: 503 });
  const raw = await req.text();
  if (raw.length > MAX_BODY) return new Response("corpo grande demais", { status: 413 });
  const reason = refusal(req, raw);
  if (reason) {
    logRefusal(req, reason);
    return new Response("não autorizado", { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response("json inválido", { status: 400 });
  }
  try {
    const summary = await handleWebhook(payload);
    return Response.json({ ok: true, ...summary });
  } catch (error) {
    // Respondemos 200 para o ConextBot não repetir sem parar; o erro fica gravado no WebhookEvent.
    console.error("[webhook conextbot]", error);
    return Response.json({ ok: false });
  }
}
