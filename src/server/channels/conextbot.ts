// Envio pelo ConextBot (API oficial da Meta): POST {base}/api/v1/messages com Bearer cxk_…
// Texto: { to, type: "text", text: { body } }. Modelo: { to, type: "template", template: { name, language, components } }.
// Modelos: GET {base}/api/v1/templates lista com a situação de cada um (APPROVED, PENDING, REJECTED, PAUSED).
import { ChannelError, type ChannelAdapter, type OutboundTemplate, type OutboundText, type SendResult } from "@/server/channels/types";
import { TEMPLATE_LANGUAGE, cleanParam } from "@/server/channels/templates";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const STATUS_CACHE_MS = 5 * 60_000;

export class ConextBotAdapter implements ChannelAdapter {
  readonly name = "conextbot";
  private statusCache: { at: number; value: Record<string, string> } | null = null;

  constructor(
    private baseUrl: string,
    private apiKey: string,
    private fetchImpl: FetchLike = fetch,
  ) {}

  async sendText({ to, body }: OutboundText): Promise<SendResult> {
    return this.send({ to, type: "text", text: { body } });
  }

  async sendTemplate({ to, name, params }: OutboundTemplate): Promise<SendResult> {
    const components = params.length ? [{ type: "body", parameters: params.map((p) => ({ type: "text", text: cleanParam(p) })) }] : undefined;
    return this.send({ to, type: "template", template: { name, language: { code: TEMPLATE_LANGUAGE }, ...(components ? { components } : {}) } });
  }

  // Guarda a lista por alguns minutos: o executor roda a cada poucos segundos.
  async templateStatuses(): Promise<Record<string, string>> {
    if (this.statusCache && Date.now() - this.statusCache.at < STATUS_CACHE_MS) return this.statusCache.value;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}/api/v1/templates`, {
        headers: { authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ChannelError("Sem resposta do ConextBot ao listar os modelos.", true);
    }
    if (!res.ok) throw new ChannelError(`ConextBot não listou os modelos: HTTP ${res.status}`, res.status === 429 || res.status >= 500);
    const json = (await res.json().catch(() => ({}))) as { templates?: { name?: unknown; status?: unknown; language?: unknown }[] };
    const value: Record<string, string> = {};
    for (const t of json.templates ?? []) {
      if (typeof t.name !== "string" || typeof t.status !== "string") continue;
      if (typeof t.language === "string" && t.language !== TEMPLATE_LANGUAGE) continue;
      value[t.name] = t.status.toUpperCase();
    }
    this.statusCache = { at: Date.now(), value };
    return value;
  }

  private async send(payload: Record<string, unknown>): Promise<SendResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}/api/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ChannelError("Sem resposta do ConextBot (rede ou tempo esgotado).", true);
    }

    const text = await res.text().catch(() => "");
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text);
    } catch {
      /* resposta sem JSON */
    }
    if (!res.ok) {
      const detail = typeof json.error === "string" ? json.error : typeof json.message === "string" ? json.message : `HTTP ${res.status}`;
      // 401/403: chave inválida. 429/5xx: pode tentar de novo. 4xx: erro do pedido, não repete.
      throw new ChannelError(`ConextBot recusou o envio: ${detail}`.slice(0, 300), res.status === 429 || res.status >= 500);
    }
    return { externalId: pickMessageId(json) ?? `conextbot-${Date.now()}-${Math.random().toString(16).slice(2, 8)}` };
  }
}

// A resposta de sucesso é { success, messages: [{ id }], contacts }; os outros formatos ficam como plano B.
export function pickMessageId(json: Record<string, unknown>): string | null {
  const messages = json.messages as { id?: unknown }[] | undefined;
  if (Array.isArray(messages) && typeof messages[0]?.id === "string") return messages[0].id;
  for (const k of ["message_id", "messageId", "id"]) if (typeof json[k] === "string") return json[k] as string;
  const data = json.data as Record<string, unknown> | undefined;
  if (data && typeof data === "object") return pickMessageId(data);
  return null;
}
