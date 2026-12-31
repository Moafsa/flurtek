// Ciclo diário de prospecção ativa. Pega empresas da fila (Prospect), cria empresa, contato e lead
// ("Prospecção IA") e propõe o primeiro contato por WhatsApp com o modelo aprovado.
// A política "criar_leads_prospeccao" decide: só pessoas, com aprovação ou automático.
// Travas: teto por dia, horário comercial em dia útil, só celular com WhatsApp, nunca quem já é contato
// ou pediu para sair. No automático, os envios são espaçados ao longo do dia, só com o modelo aprovado
// pela Meta, e param se o agente estiver pausado, houver envio represado ou falhas seguidas.
import { db } from "@/lib/db";
import { normalizePhone, samePhone } from "@/lib/phone";
import { createAction, levelFor, resolveLevel } from "@/server/agent/operation";
import { draftIssues } from "@/server/agent/guardrails";
import { getChannel } from "@/server/channels";
import { renderTemplate, type TemplateUse } from "@/server/channels/templates";
import { writeAudit } from "@/server/audit";
import { getSetting, hourInSP, isAgentEnabled } from "@/server/settings";
import type { Prisma } from "@prisma/client";

export const PROSPECT_CAP_KEY = "prospecting.dailyCap";
export const DEFAULT_DAILY_CAP = 10;
export const MAX_DAILY_CAP = 50;
const FIRST_HOUR = 9;
const LAST_HOUR = 17;
const KIND = "primeiro_contato_prospeccao";
const TEMPLATE = "prospeccao_catalogo";
const MAX_FAILURES_PER_DAY = 3;

export async function getDailyCap(): Promise<number> {
  const v = Number(await getSetting<number>(PROSPECT_CAP_KEY, DEFAULT_DAILY_CAP));
  return Number.isFinite(v) ? Math.min(MAX_DAILY_CAP, Math.max(1, Math.floor(v))) : DEFAULT_DAILY_CAP;
}

const WEEKDAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);
const spDay = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(now);
const spWeekday = (now: Date) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", weekday: "short" }).format(now);

// Feriados nacionais e do RS: mensagem de venda em feriado só gera bloqueio.
export function isHoliday(day: string): boolean {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  if (["01-01", "04-21", "05-01", "09-07", "09-20", "10-12", "11-02", "11-15", "11-20", "12-25"].includes(day.slice(5))) return true;
  // Páscoa (algoritmo de Meeus): Carnaval, Sexta-feira Santa e Corpus Christi se movem com ela.
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const n = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
  const easter = Date.UTC(y, Math.floor(n / 31) - 1, (n % 31) + 1);
  return [-48, -47, -2, 60].includes(Math.round((Date.UTC(y, m - 1, d) - easter) / 86_400_000));
}

const catalogo: TemplateUse = { name: TEMPLATE, params: [] };

// Propostas que estavam na fila de aprovação quando o envio virou automático (ainda lá, ou já retiradas
// dela com output.requeue): saem uma por vez, com o texto atual.
async function releaseWaiting(now: Date): Promise<boolean> {
  const a = await db.agentAction.findFirst({ where: { kind: KIND, OR: [{ status: "PENDENTE" }, { status: "REJEITADA", output: { path: ["requeue"], equals: true } }] }, orderBy: { createdAt: "asc" } });
  if (!a) return false;
  const p = a.leadId ? await db.prospect.findFirst({ where: { leadId: a.leadId } }) : null;
  const claim = await db.agentAction.updateMany({
    where: { id: a.id, status: a.status },
    data: { status: "APROVADA", decidedAt: now, draft: renderTemplate(TEMPLATE, []), output: { ...(a.output as Prisma.JsonObject), level: "AUTOMATICO", forcedBy: [], requeue: false, template: catalogo } },
  });
  if (claim.count === 0) return false;
  if (p) await db.prospect.update({ where: { id: p.id }, data: { processedAt: now } });
  await writeAudit({ action: "agente.acao_automatica", actorType: "AGENTE", entity: "AgentAction", entityId: a.id, meta: { kind: KIND } });
  return true;
}

export type ProspectingSummary = { proposed: number; discarded: number };

export async function runProspecting(now = new Date()): Promise<ProspectingSummary> {
  const out: ProspectingSummary = { proposed: 0, discarded: 0 };
  const policy = await levelFor("criar_leads_prospeccao");
  if (policy === "HUMANO") return out;
  const hour = hourInSP(now);
  if (!WEEKDAYS.has(spWeekday(now)) || isHoliday(spDay(now)) || hour < FIRST_HOUR || hour >= LAST_HOUR) return out;

  const startOfDay = new Date(`${spDay(now)}T00:00:00-03:00`);
  const doneToday = await db.prospect.count({ where: { status: "CONTATADO", processedAt: { gte: startOfDay } } });
  const cap = await getDailyCap();
  const auto = policy === "AUTOMATICO";
  let room = cap - doneToday;
  if (auto) {
    if (room <= 0 || !(await isAgentEnabled())) return out;
    if (await db.agentAction.count({ where: { kind: KIND, status: "APROVADA", executedAt: null } })) return out;
    if ((await db.agentAction.count({ where: { kind: KIND, status: "FALHOU", decidedAt: { gte: startOfDay } } })) >= MAX_FAILURES_PER_DAY) return out;
    const last = await db.prospect.findFirst({ where: { status: "CONTATADO", processedAt: { gte: startOfDay } }, orderBy: { processedAt: "desc" } });
    const spacing = ((LAST_HOUR - FIRST_HOUR) * 3_600_000) / cap;
    if (last?.processedAt && now.getTime() - last.processedAt.getTime() < spacing) return out;
    let status: string | undefined;
    try {
      status = (await getChannel().templateStatuses?.())?.[TEMPLATE];
    } catch {
      return out;
    }
    if (status !== "APPROVED") return out; // ainda em análise na Meta, recusado ou pausado
    if (await releaseWaiting(now)) {
      out.proposed++;
      return out;
    }
    room = 1;
  } else {
    // Com aprovação, não acumula: só entram outras quando as que esperam forem decididas.
    room = Math.min(room, cap - (await db.agentAction.count({ where: { kind: KIND, status: "PENDENTE" } })));
    if (room <= 0) return out;
  }

  const batch = await db.prospect.findMany({ where: { status: "PENDENTE" }, orderBy: { createdAt: "asc" }, take: room * 3 });
  for (const p of batch) {
    if (room <= 0) break;
    const discard = async (reason: string) => {
      await db.prospect.update({ where: { id: p.id }, data: { status: "DESCARTADO", discardReason: reason, processedAt: now } });
      out.discarded++;
    };

    const key = normalizePhone(p.phone);
    // O WhatsApp só atende celular: 55 + DDD + 9 + 8 dígitos. Fixo e formato antigo ficam de fora.
    if (!key || key.length !== 13 || key[4] !== "9") {
      await discard("telefone sem WhatsApp (fixo ou inválido)");
      continue;
    }
    const sameContact = (await db.contact.findMany({ where: { phoneKey: { not: null } }, select: { phoneKey: true } })).some((c) => samePhone(c.phoneKey, key));
    if (sameContact) {
      await discard("já é contato (cliente, lead ou pediu para sair)");
      continue;
    }
    if (p.cnpj && (await db.company.findUnique({ where: { cnpj: p.cnpj } }))) {
      await discard("empresa já cadastrada");
      continue;
    }

    const draft = renderTemplate(TEMPLATE, []);
    const { level, forcedBy } = resolveLevel({ policy, kind: "qualificacao", confidence: 80, issues: draftIssues(draft) });
    const lead = await db.$transaction(async (tx) => {
      const company = await tx.company.create({ data: { name: p.name, cnpj: p.cnpj, segment: p.segment, city: p.city, uf: p.uf, website: p.website } });
      const contact = await tx.contact.create({ data: { companyId: company.id, name: p.contactName ?? p.name, email: p.email, phone: p.phone, phoneKey: key } });
      const l = await tx.lead.create({
        data: { companyId: company.id, contactId: contact.id, title: p.name, source: "PROSPECCAO_IA", sourceDetail: `Prospecção · ${p.source}`, agentOwned: true, uf: p.uf, city: p.city, nextAction: "Aguardar resposta ao primeiro contato" },
      });
      await tx.leadEvent.create({ data: { leadId: l.id, actorType: "AGENTE", kind: "prospeccao", text: `Empresa encontrada em ${p.source}. Primeiro contato proposto por modelo aprovado.` } });
      return l;
    });
    const r = await createAction({
      leadId: lead.id,
      conversationId: null,
      kind: KIND,
      draft,
      confidence: 80,
      reason: `Prospecção ativa (${p.source}): empresa nova, primeiro contato exige modelo aprovado.`,
      level,
      forcedBy,
      needsTemplate: true,
      template: catalogo,
      brain: "regras",
    });
    await db.prospect.update({ where: { id: p.id }, data: { status: "CONTATADO", leadId: lead.id, processedAt: now } });
    if (r !== "human") {
      out.proposed++;
      room--;
    }
  }
  return out;
}
