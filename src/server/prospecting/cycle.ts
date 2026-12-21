// Ciclo diário de prospecção ativa. Pega empresas da fila (Prospect), cria empresa, contato e lead
// ("Prospecção IA") e propõe o primeiro contato por WhatsApp com o modelo aprovado.
// Travas: política "criar_leads_prospeccao" (pessoas ou aprovação), teto por dia, horário comercial de
// segunda a sexta, só celular com WhatsApp, nunca quem já é contato ou pediu para sair. Toda mensagem
// fora da janela de 24 h passa por aprovação humana antes de sair.
import { db } from "@/lib/db";
import { normalizePhone, samePhone } from "@/lib/phone";
import { createAction, levelFor, resolveLevel } from "@/server/agent/operation";
import { draftIssues } from "@/server/agent/guardrails";
import { renderTemplate } from "@/server/channels/templates";
import { getSetting, hourInSP } from "@/server/settings";

export const PROSPECT_CAP_KEY = "prospecting.dailyCap";
export const DEFAULT_DAILY_CAP = 10;
export const MAX_DAILY_CAP = 50;
const FIRST_HOUR = 9;
const LAST_HOUR = 17;

export async function getDailyCap(): Promise<number> {
  const v = Number(await getSetting<number>(PROSPECT_CAP_KEY, DEFAULT_DAILY_CAP));
  return Number.isFinite(v) ? Math.min(MAX_DAILY_CAP, Math.max(1, Math.floor(v))) : DEFAULT_DAILY_CAP;
}

const WEEKDAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);
const spDay = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(now);
const spWeekday = (now: Date) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", weekday: "short" }).format(now);

export type ProspectingSummary = { proposed: number; discarded: number };

export async function runProspecting(now = new Date()): Promise<ProspectingSummary> {
  const out: ProspectingSummary = { proposed: 0, discarded: 0 };
  const policy = await levelFor("criar_leads_prospeccao");
  if (policy === "HUMANO") return out;
  const hour = hourInSP(now);
  if (!WEEKDAYS.has(spWeekday(now)) || hour < FIRST_HOUR || hour >= LAST_HOUR) return out;

  const startOfDay = new Date(`${spDay(now)}T00:00:00-03:00`);
  const doneToday = await db.prospect.count({ where: { status: "CONTATADO", processedAt: { gte: startOfDay } } });
  let room = (await getDailyCap()) - doneToday;
  if (room <= 0) return out;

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

    const draft = renderTemplate("prospeccao_primeiro_contato", [p.name]);
    const { level, forcedBy } = resolveLevel({ policy, kind: "qualificacao", confidence: 80, issues: draftIssues(draft), needsTemplate: true });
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
      kind: "primeiro_contato_prospeccao",
      draft,
      confidence: 80,
      reason: `Prospecção ativa (${p.source}): empresa nova, primeiro contato exige modelo aprovado.`,
      level,
      forcedBy,
      needsTemplate: true,
      template: { name: "prospeccao_primeiro_contato", params: [p.name] },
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
