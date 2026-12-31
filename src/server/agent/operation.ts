// Agente de operação: transforma mensagens e eventos em classificação, respostas, escalonamentos,
// follow-ups e lembretes de recompra, SEMPRE dentro da política de autonomia e das travas.
// Ele nunca envia nada: cria ações que o executor (canal) envia depois, quando permitido.
import type { AutonomyLevel, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { writeAudit } from "@/server/audit";
import { getBrain } from "@/server/agent/brain-select";
import { type Brain, type BrainContext, type Decision, type ReplyKind } from "@/server/agent/brain";
import { BrainError } from "@/server/agent/claude-brain";
import { detectSensitive, draftIssues, ESCALATION_HOLD, TOPIC_LABEL, type DraftIssue } from "@/server/agent/guardrails";
import { searchKnowledge } from "@/server/agent/knowledge";
import { insideWindow } from "@/server/channels/types";
import { restockInfo } from "@/server/customers/service";
import { isAgentEnabled } from "@/server/settings";
import { notifyOwners } from "@/server/owner/notify";
import type { TemplateName, TemplateUse } from "@/server/channels/templates";

export type OperationSummary = {
  skipped?: string;
  conversations: number;
  replies: number;
  autoApproved: number;
  pending: number;
  escalations: number;
  classified: number;
  followUps: number;
  repurchase: number;
  newLeads: number;
  errors: number;
};
const empty = (): OperationSummary => ({ conversations: 0, replies: 0, autoApproved: 0, pending: 0, escalations: 0, classified: 0, followUps: 0, repurchase: 0, newLeads: 0, errors: 0 });

export const POLICY_BY_KIND: Record<Exclude<ReplyKind, "escalonamento">, string> = {
  duvida_tecnica: "responder_duvida_tecnica",
  qualificacao: "primeiro_contato_inbound",
  cotacao: "enviar_cotacao",
  followup: "follow_up",
  suporte: "suporte_pos_venda",
};

export async function levelFor(task: string): Promise<AutonomyLevel> {
  return (await db.autonomyPolicy.findUnique({ where: { task } }))?.level ?? "APROVACAO";
}

// Nível final de uma resposta. As travas valem acima da configuração do administrador: texto com valor,
// desconto ou promessa, ou de baixa confiança, não sai sozinho. Com aprovação, espera na fila; no
// automático não há fila, o caso vai direto para uma pessoa (HUMANO).
export function resolveLevel(input: { policy: AutonomyLevel; kind: ReplyKind; confidence: number; issues: DraftIssue[] }): { level: AutonomyLevel; forcedBy: string[] } {
  const forcedBy: string[] = [];
  if (input.kind === "escalonamento") return { level: "AUTOMATICO", forcedBy }; // texto fixo, sem conteúdo
  if (input.policy === "HUMANO") return { level: "HUMANO", forcedBy };
  if (input.issues.some((i) => i === "contem_valor" || i === "contem_desconto" || i === "contem_promessa")) forcedBy.push(`texto: ${input.issues.join(", ")}`);
  if (input.issues.includes("muito_longo")) forcedBy.push("texto longo");
  if (input.confidence < 60) forcedBy.push(`confiança baixa (${input.confidence}%)`);
  if (forcedBy.length) return { level: input.policy === "AUTOMATICO" ? "HUMANO" : "APROVACAO", forcedBy };
  return { level: input.policy, forcedBy };
}

async function firstCommercial(): Promise<string | null> {
  return (await db.user.findFirst({ where: { active: true, role: "COMERCIAL" }, orderBy: { createdAt: "asc" } }))?.id ?? null;
}

type LeadRow = NonNullable<Awaited<ReturnType<typeof loadLead>>>;
async function loadLead(id: string) {
  return db.lead.findUnique({ where: { id }, include: { company: true, contact: true } });
}

async function applyClassification(lead: LeadRow, d: Decision, brain: Brain): Promise<boolean> {
  if ((await levelFor("classificar_lead")) !== "AUTOMATICO") return false;
  const c = d.classification;
  const data: Prisma.LeadUpdateInput = {};
  const changes: string[] = [];
  const set = <K extends "product" | "volume" | "city" | "uf">(k: K, v: string | null) => {
    if (v && lead[k] !== v) {
      (data as Record<string, unknown>)[k] = v;
      changes.push(`${k === "product" ? "produto" : k === "volume" ? "volume" : k === "city" ? "cidade" : "estado"}: ${v}`);
    }
  };
  set("product", c.product);
  set("volume", c.volume);
  set("city", c.city);
  if (!lead.uf) set("uf", c.uf);
  if (lead.temperature !== c.temperature) {
    data.temperature = c.temperature;
    changes.push(`temperatura: ${c.temperature.toLowerCase()}`);
  }
  if (Math.abs(lead.score - c.score) >= 5) {
    data.score = c.score;
    changes.push(`pontuação: ${c.score}`);
  }
  if (c.segment && !lead.company?.segment && lead.companyId) {
    await db.company.update({ where: { id: lead.companyId }, data: { segment: c.segment } });
    changes.push(`segmento: ${c.segment}`);
  }
  if (!changes.length) return false;
  await db.$transaction([
    db.lead.update({ where: { id: lead.id }, data }),
    db.leadEvent.create({ data: { leadId: lead.id, actorType: "AGENTE", kind: "agente", text: `Classificou o lead (${changes.join("; ")}).`, meta: { brain: brain.name, intent: d.intent } } }),
  ]);
  return true;
}

export async function createAction(a: {
  leadId: string;
  conversationId: string | null;
  kind: string;
  draft: string;
  confidence: number;
  reason: string;
  level: AutonomyLevel;
  forcedBy: string[];
  decision?: Decision;
  needsTemplate?: boolean;
  template?: TemplateUse;
  brain: string;
}): Promise<"auto" | "pending" | "human"> {
  const auto = a.level === "AUTOMATICO";
  if (a.level === "HUMANO") return "human";
  const row = await db.agentAction.create({
    data: {
      leadId: a.leadId,
      conversationId: a.conversationId,
      tool: "agente_operacao",
      kind: a.kind,
      draft: a.draft,
      confidence: a.confidence,
      reason: a.reason,
      status: auto ? "APROVADA" : "PENDENTE",
      decidedAt: auto ? new Date() : null,
      output: { brain: a.brain, level: a.level, forcedBy: a.forcedBy, needsTemplate: a.needsTemplate ?? false, template: a.template ?? null, intent: a.decision?.intent ?? null } as Prisma.InputJsonValue,
    },
  });
  await writeAudit({ action: auto ? "agente.acao_automatica" : "agente.acao_proposta", actorType: "AGENTE", entity: "AgentAction", entityId: row.id, meta: { kind: a.kind, forcedBy: a.forcedBy } });
  return auto ? "auto" : "pending";
}

async function escalate(lead: LeadRow, convId: string | null, reason: string, opts: { hold: boolean; brain: string; sensitive?: string[] }) {
  const assignee = lead.ownerId ?? (await firstCommercial());
  const ops: Prisma.PrismaPromise<unknown>[] = [
    db.task.create({ data: { leadId: lead.id, assigneeId: assignee, title: `Retornar ao cliente: ${reason}`.slice(0, 160), dueAt: new Date(Date.now() + 4 * 3_600_000) } }),
    db.leadEvent.create({ data: { leadId: lead.id, actorType: "AGENTE", kind: "agente", text: `Escalou para a equipe: ${reason}`, meta: { brain: opts.brain, sensitive: opts.sensitive ?? [] } } }),
  ];
  if (convId) {
    ops.push(db.conversation.update({ where: { id: convId }, data: { mode: "HUMANO" } }));
    ops.push(db.message.create({ data: { conversationId: convId, author: "SISTEMA", body: `Conversa entregue à equipe: ${reason}` } }));
  }
  await db.$transaction(ops);
  if (opts.hold && convId) {
    await createAction({ leadId: lead.id, conversationId: convId, kind: "escalonamento", draft: ESCALATION_HOLD, confidence: 100, reason: "Aviso padrão ao cliente enquanto a equipe assume.", level: "AUTOMATICO", forcedBy: [], brain: opts.brain });
  }
  await writeAudit({ action: "agente.escalou", actorType: "AGENTE", entity: "Lead", entityId: lead.id, meta: { reason } });
  // O dono fica sabendo, uma vez por dia por lead, sem repetir.
  await notifyOwners(`*${lead.title}* precisa de uma pessoa: ${reason}
Criei a tarefa para a equipe. Responda STATUS ${lead.title} para ver o andamento.`, { dedupeKey: `esc:${lead.id}:${new Date().toISOString().slice(0, 10)}`, template: { name: "dono_precisa_de_pessoa", args: [lead.title] } });
}

// A cotação espera uma pessoa; o cliente não pode ficar no silêncio. Texto fixo, sem valores.
export const QUOTE_HOLD = "Anotei tudo! Nossa equipe vai preparar a cotação e te responde por aqui.";
export const QUOTE_HOLD_CHAT = "Anotei tudo! Nossa equipe vai preparar a cotação. Qual o seu nome e WhatsApp para te enviarmos?";

// Visitante do chat sem telefone nem e-mail: sem pedir o contato, a cotação não tem para onde ir.
const isAnonymous = (lead: LeadRow, conv: { channel: string }) => conv.channel === "CHAT_SITE" && !lead.contact?.phoneKey && !lead.contact?.email;

// Chamado a cada pedido de cotação: cria a tarefa de preço e, se a resposta não saiu sozinha, avisa o cliente.
async function holdQuote(lead: LeadRow, conv: { id: string; channel: string }, d: Decision, opts: { createTask: boolean; notice: boolean; brain: string }) {
  // Uma vez por dia: se o cliente escrever de novo, nem o aviso nem a tarefa se repetem.
  const since = new Date(Date.now() - 86_400_000);
  const sent = opts.notice ? await db.agentAction.count({ where: { conversationId: conv.id, draft: { in: [QUOTE_HOLD, QUOTE_HOLD_CHAT] }, createdAt: { gte: since } } }) : 0;
  const tasked = await db.task.count({ where: { leadId: lead.id, title: { startsWith: "Preparar cotação" }, createdAt: { gte: since } } });
  if (sent || (!opts.notice && tasked)) return;
  const c = d.classification;
  const summary = [c.product ?? lead.product, c.volume ?? lead.volume, c.city ?? lead.city].filter(Boolean).join(", ");
  if (opts.createTask) {
    await db.task.create({ data: { leadId: lead.id, assigneeId: lead.ownerId ?? (await firstCommercial()), title: `Preparar cotação: ${summary}`.slice(0, 160), dueAt: new Date(Date.now() + 4 * 3_600_000) } });
  }
  if (opts.notice) await createAction({ leadId: lead.id, conversationId: conv.id, kind: "escalonamento", draft: isAnonymous(lead, conv) ? QUOTE_HOLD_CHAT : QUOTE_HOLD, confidence: 100, reason: "Aviso padrão ao cliente enquanto a equipe prepara a cotação.", level: "AUTOMATICO", forcedBy: [], brain: opts.brain });
  await notifyOwners(`*${lead.title}* pediu cotação: ${summary}`, { dedupeKey: `cot:${lead.id}:${new Date().toISOString().slice(0, 10)}`, template: { name: "dono_precisa_de_pessoa", args: [lead.title] } });
}

// ------------------------------------------------------------------------------------------------

// Quem escreve no WhatsApp costuma mandar várias mensagens seguidas. O agente espera a pessoa parar
// e responde a tudo de uma vez. No chat do site a espera é menor, porque o visitante está olhando.
export const REPLY_QUIET_MS = 20_000;
export const CHAT_QUIET_MS = 3_000;
const SAME_BURST_MS = 10 * 60_000;
const NEW_TALK_MS = 7 * 24 * 3_600_000;

// Depois de um longo silêncio é outra conversa: um pedido antigo não é o assunto de agora.
export function currentTalk<T extends { receivedAt: Date }>(history: T[]): T[] {
  for (let i = history.length - 1; i > 0; i--) {
    if (history[i]!.receivedAt.getTime() - history[i - 1]!.receivedAt.getTime() > NEW_TALK_MS) return history.slice(i);
  }
  return history;
}

// Mensagens seguidas do cliente viram uma só para o cérebro e para as travas de assunto sensível.
export function joinBursts<T extends { author: string; body: string; receivedAt: Date }>(history: T[]): { author: T["author"]; text: string }[] {
  const out: { author: T["author"]; text: string; at: Date }[] = [];
  for (const m of history) {
    const last = out.at(-1);
    if (last && m.author === "CLIENTE" && last.author === "CLIENTE" && m.receivedAt.getTime() - last.at.getTime() <= SAME_BURST_MS) {
      last.text += `\n${m.body}`;
      last.at = m.receivedAt;
    } else out.push({ author: m.author, text: m.body, at: m.receivedAt });
  }
  return out.map(({ author, text }) => ({ author, text }));
}

// Uma resposta nova cobre o que o cliente disse depois: as sugestões antigas ainda não aprovadas saem da fila.
async function supersedePending(conversationId: string) {
  const { count } = await db.agentAction.updateMany({
    where: { conversationId, status: "PENDENTE", tool: "agente_operacao", kind: { not: "escalonamento" } },
    data: { status: "REJEITADA", decidedAt: new Date(), reason: "Substituída: o cliente mandou outra mensagem antes da aprovação." },
  });
  if (count) await writeAudit({ action: "agente.acao_substituida", actorType: "AGENTE", entity: "Conversation", entityId: conversationId, meta: { quantidade: count } });
}

export async function processConversation(conversationId: string, opts: { brain?: Brain } = {}): Promise<OperationSummary> {
  const out = empty();
  const brain = opts.brain ?? getBrain();
  const conv = await db.conversation.findUnique({ where: { id: conversationId } });
  if (!conv || conv.kind !== "CLIENTE" || conv.mode !== "AGENTE" || !conv.lastInboundAt) return out;
  const fresh = await db.message.count({ where: { conversationId: conv.id, author: "CLIENTE", ...(conv.agentProcessedAt ? { receivedAt: { gt: conv.agentProcessedAt } } : {}) } });
  if (fresh === 0) return out;

  // Trava otimista: só um processador por mensagem nova.
  const claimedAt = new Date();
  const claim = await db.conversation.updateMany({ where: { id: conv.id, agentProcessedAt: conv.agentProcessedAt }, data: { agentProcessedAt: claimedAt } });
  if (claim.count === 0) return out;
  out.conversations = 1;

  const lead = conv.leadId ? await loadLead(conv.leadId) : null;
  if (!lead) return out;
  if (lead.contact?.optOutAt) return out;

  const history = await db.message.findMany({ where: { conversationId: conv.id, author: { in: ["CLIENTE", "AGENTE", "EQUIPE"] } }, orderBy: { receivedAt: "desc" }, take: 20 });
  const messages = joinBursts(currentTalk(history.reverse())).map((m) => ({ author: m.author as "CLIENTE" | "AGENTE" | "EQUIPE", text: m.text }));
  const lastClient = [...messages].reverse().find((m) => m.author === "CLIENTE")?.text ?? "";
  const knowledge = await searchKnowledge(lastClient, 3);
  const isFirstContact = !messages.some((m) => m.author === "AGENTE");
  const ctx: BrainContext = {
    lead: { title: lead.title, stage: lead.stage, product: lead.product, volume: lead.volume, uf: lead.uf, city: lead.city, segment: lead.company?.segment ?? null, isFirstContact },
    messages,
    knowledge,
  };

  let decision: Decision;
  try {
    decision = await brain.decide(ctx);
  } catch (e) {
    out.errors++;
    const why = e instanceof BrainError ? e.message : "Erro inesperado no agente.";
    await escalate(lead, conv.id, `IA indisponível (${why})`, { hold: false, brain: brain.name });
    out.escalations++;
    return out;
  }

  // O cliente escreveu enquanto a resposta era preparada: descarta esta e refaz com tudo junto.
  if (await db.message.count({ where: { conversationId: conv.id, author: "CLIENTE", receivedAt: { gt: claimedAt } } })) {
    await db.conversation.updateMany({ where: { id: conv.id, agentProcessedAt: claimedAt }, data: { agentProcessedAt: conv.agentProcessedAt } });
    out.conversations = 0;
    return out;
  }

  // Trava: assunto sensível na mensagem do cliente sempre vai para uma pessoa, mesmo que a IA discorde.
  const sensitive = detectSensitive(lastClient);
  if (sensitive.length) {
    decision = { ...decision, reply: null, escalate: { reason: `Assunto sensível: ${sensitive.map((t) => TOPIC_LABEL[t]).join(", ")}.` } };
  }

  if (await applyClassification(lead, decision, brain)) out.classified++;
  if (decision.reply || decision.escalate) await supersedePending(conv.id);

  if (decision.escalate) {
    const suspicious = sensitive.includes("ordem_suspeita");
    await escalate(lead, conv.id, decision.escalate.reason, { hold: !suspicious, brain: brain.name, sensitive });
    out.escalations++;
    await writeAudit({ action: "agente.decisao", actorType: "AGENTE", entity: "Conversation", entityId: conv.id, meta: { intent: decision.intent, escalou: true, brain: brain.name } });
    return out;
  }

  if (decision.reply) {
    const issues = draftIssues(decision.reply.text);
    if (issues.includes("vazio")) {
      await escalate(lead, conv.id, "Resposta do agente veio vazia.", { hold: false, brain: brain.name });
      out.escalations++;
      return out;
    }
    const kind = decision.reply.kind;
    const policyTask = kind === "escalonamento" ? "classificar_lead" : POLICY_BY_KIND[kind];
    const { level, forcedBy } = resolveLevel({ policy: await levelFor(policyTask), kind, confidence: decision.confidence, issues });
    const reason = `Intenção: ${decision.intent}.${knowledge.length ? ` Base: ${knowledge.map((k) => k.title).join("; ")}.` : ""}${forcedBy.length ? ` Aprovação exigida: ${forcedBy.join("; ")}.` : ""}`;
    // Trava no automático: nada fica esperando aprovação, a conversa vai para a equipe e o cliente é avisado.
    if (level === "HUMANO" && forcedBy.length) {
      await escalate(lead, conv.id, `Resposta precisa de uma pessoa (${forcedBy.join("; ")}).`, { hold: true, brain: brain.name });
      out.escalations++;
      return out;
    }
    const askContact = kind === "cotacao" && level === "AUTOMATICO" && isAnonymous(lead, conv) && !(await db.agentAction.count({ where: { conversationId: conv.id, draft: QUOTE_HOLD_CHAT } }));
    const draft = askContact ? QUOTE_HOLD_CHAT : decision.reply.text;
    const result = await createAction({ leadId: lead.id, conversationId: conv.id, kind: policyTask, draft, confidence: decision.confidence, reason, level, forcedBy, decision, brain: brain.name });
    if (result === "human") {
      await db.$transaction([
        db.conversation.update({ where: { id: conv.id }, data: { mode: "HUMANO" } }),
        db.leadEvent.create({ data: { leadId: lead.id, actorType: "AGENTE", kind: "agente", text: `Tarefa só para pessoas (${policyTask.replaceAll("_", " ")}). Sugestão do agente: “${decision.reply.text.slice(0, 300)}”` } }),
        db.task.create({ data: { leadId: lead.id, assigneeId: lead.ownerId ?? (await firstCommercial()), title: `Responder ao cliente (${policyTask.replaceAll("_", " ")})`, dueAt: new Date(Date.now() + 4 * 3_600_000) } }),
      ]);
      out.escalations++;
    } else {
      out.replies++;
      if (result === "auto") out.autoApproved++;
      else out.pending++;
    }
    if (kind === "cotacao") await holdQuote(lead, conv, decision, { createTask: result !== "human", notice: result !== "auto", brain: brain.name });
  }
  await writeAudit({ action: "agente.decisao", actorType: "AGENTE", entity: "Conversation", entityId: conv.id, meta: { intent: decision.intent, confidence: decision.confidence, brain: brain.name } });
  return out;
}

// ---------- follow-up ----------

export const FOLLOW_UP_HOURS = [24, 72, 168];
export const FOLLOW_UP_TEXTS = [
  "Olá! Passando para saber se a cotação que preparamos ajudou. Posso ajustar o volume ou o prazo de entrega para você?",
  "Olá! Ainda posso ajudar com a sua cotação. Se quiser, envio a ficha técnica do produto e tiro qualquer dúvida.",
  "Olá! Esta é a minha última mensagem sobre a cotação, para não incomodar. Se precisar de água desmineralizada ou aditivo para radiador, é só chamar.",
];

export async function runFollowUps(now = new Date(), opts: { force?: boolean } = {}): Promise<OperationSummary> {
  const out = empty();
  const leads = await db.lead.findMany({ where: { stage: "COTACAO", agentOwned: true, contact: { is: { optOutAt: null } } }, include: { contact: true } });
  for (const lead of leads) {
    const attempts = await db.leadEvent.count({ where: { leadId: lead.id, kind: "followup" } });
    if (attempts >= FOLLOW_UP_HOURS.length) continue;
    const lastFollow = await db.leadEvent.findFirst({ where: { leadId: lead.id, kind: "followup" }, orderBy: { createdAt: "desc" } });
    const touches = [lead.lastContactAt, lastFollow?.createdAt, lead.createdAt].filter(Boolean) as Date[];
    const lastTouch = new Date(Math.max(...touches.map((d) => d.getTime())));
    if (!opts.force && now.getTime() - lastTouch.getTime() < FOLLOW_UP_HOURS[attempts]! * 3_600_000) continue;
    if (await db.agentAction.count({ where: { leadId: lead.id, kind: "follow_up", status: { in: ["PENDENTE", "APROVADA"] }, executedAt: null } })) continue;

    const conv = await db.conversation.findFirst({ where: { leadId: lead.id, channel: "WHATSAPP", kind: "CLIENTE" }, orderBy: { updatedAt: "desc" } });
    if (!conv && !lead.contact?.phoneKey) continue; // sem canal de WhatsApp, a equipe decide
    const needsTemplate = !insideWindow(conv?.lastInboundAt, now);
    const text = FOLLOW_UP_TEXTS[attempts]!;
    const { level, forcedBy } = resolveLevel({ policy: await levelFor("follow_up"), kind: "followup", confidence: 90, issues: draftIssues(text) });
    const result = await createAction({ leadId: lead.id, conversationId: conv?.id ?? null, kind: "follow_up", draft: text, confidence: 90, reason: `Follow-up ${attempts + 1} de ${FOLLOW_UP_HOURS.length}: sem resposta desde ${lastTouch.toISOString().slice(0, 10)}.`, level, forcedBy, needsTemplate, template: { name: `followup_cotacao_${attempts + 1}` as TemplateName, params: [] }, brain: "regras" });
    if (result === "human") continue;
    await db.leadEvent.create({ data: { leadId: lead.id, actorType: "AGENTE", kind: "followup", text: `Preparou o follow-up ${attempts + 1} de ${FOLLOW_UP_HOURS.length}.`, createdAt: now } });
    out.followUps++;
    if (result === "auto") out.autoApproved++;
    else out.pending++;
  }
  return out;
}

// ---------- recompra ----------

export async function runRepurchase(now = new Date()): Promise<OperationSummary> {
  const out = empty();
  const customers = await db.customer.findMany({
    include: { company: { include: { contacts: true, leads: { orderBy: { createdAt: "desc" }, take: 1 } } }, orders: { orderBy: { orderedAt: "desc" }, take: 1 } },
  });
  for (const c of customers) {
    const last = c.orders[0];
    const lead = c.company.leads[0];
    const contact = c.company.contacts.find((x) => x.phoneKey && !x.optOutAt);
    if (!last || !lead || !contact) continue;
    const { daysToRestock } = restockInfo(last.orderedAt, c.cycleDays, now);
    if (daysToRestock > 5 || daysToRestock < -14) continue;
    if (await db.agentAction.count({ where: { leadId: lead.id, kind: "lembrete_recompra", createdAt: { gte: new Date(now.getTime() - 7 * 86_400_000) } } })) continue;
    const conv = await db.conversation.findFirst({ where: { leadId: lead.id, channel: "WHATSAPP", kind: "CLIENTE" }, orderBy: { updatedAt: "desc" } });
    const needsTemplate = !insideWindow(conv?.lastInboundAt, now);
    const text = `Olá! Pelo seu ritmo de consumo, está chegando a hora de repor ${last.product}. Quer que eu prepare uma cotação?`;
    const { level, forcedBy } = resolveLevel({ policy: await levelFor("lembrete_recompra"), kind: "followup", confidence: 85, issues: draftIssues(text) });
    const result = await createAction({ leadId: lead.id, conversationId: conv?.id ?? null, kind: "lembrete_recompra", draft: text, confidence: 85, reason: `Ciclo de ${c.cycleDays} dias: a reposição de ${last.product} ${daysToRestock < 0 ? `está atrasada ${-daysToRestock} dia(s)` : `vence em ${daysToRestock} dia(s)`}.`, level, forcedBy, needsTemplate, template: { name: "lembrete_recompra", params: [last.product] }, brain: "regras" });
    if (result === "human") continue;
    out.repurchase++;
    if (result === "auto") out.autoApproved++;
    else out.pending++;
  }
  return out;
}

// ---------- leads novos do site (sem conversa ainda) ----------

export async function processNewLeads(opts: { brain?: Brain; limit?: number } = {}): Promise<OperationSummary> {
  const out = empty();
  const brain = opts.brain ?? getBrain();
  const leads = await db.lead.findMany({
    where: { agentOwned: true, source: { in: ["SITE_FORMULARIO", "SITE_LISTA_ESPERA"] }, events: { none: { kind: "agente" } } },
    include: { company: true, contact: true, events: { where: { kind: "criado" }, take: 1 } },
    orderBy: { createdAt: "asc" },
    take: opts.limit ?? 10,
  });
  for (const lead of leads) {
    out.newLeads++;
    const row = (await loadLead(lead.id))!;
    const text = lead.events[0]?.text ?? lead.title;
    let decision: Decision;
    try {
      decision = await brain.decide({
        lead: { title: lead.title, stage: lead.stage, product: lead.product, volume: lead.volume, uf: lead.uf, city: lead.city, segment: lead.company?.segment ?? null, isFirstContact: true },
        messages: [{ author: "CLIENTE", text }],
        knowledge: [],
      });
    } catch {
      out.errors++;
      await db.leadEvent.create({ data: { leadId: lead.id, actorType: "AGENTE", kind: "agente", text: "Pré-análise indisponível; a equipe deve abrir o lead." } });
      continue;
    }
    if (await applyClassification(row, decision, brain)) out.classified++;
    await db.leadEvent.create({ data: { leadId: lead.id, actorType: "AGENTE", kind: "agente", text: `Pré-análise feita (intenção: ${decision.intent}, confiança ${decision.confidence}%).`, meta: { brain: brain.name } } });
    // Lead de formulário não tem janela de 24 h aberta: o primeiro contato por WhatsApp exige modelo aprovado.
    // Sem telefone ou na lista de espera, não há mensagem a propor.
    if (lead.source === "SITE_LISTA_ESPERA" || !lead.contact?.phoneKey) continue;
    const draft = `Olá, ${lead.contact.name.split(" ")[0]}! Aqui é a Flurtek. Recebemos o seu pedido pelo site e já estamos cuidando dele. Para preparar a cotação, pode confirmar o volume mensal e a cidade de entrega?`;
    const { level, forcedBy } = resolveLevel({ policy: await levelFor("primeiro_contato_inbound"), kind: "qualificacao", confidence: 85, issues: draftIssues(draft) });
    const r = await createAction({ leadId: lead.id, conversationId: null, kind: "primeiro_contato_inbound", draft, confidence: 85, reason: "Cliente pediu contato pelo site e consentiu. Primeiro contato exige modelo aprovado.", level, forcedBy, needsTemplate: true, template: { name: "primeiro_contato_site", params: [lead.contact.name.split(" ")[0]!] }, brain: brain.name });
    if (r === "pending") out.pending++;
    if (r === "auto") out.autoApproved++;
  }
  return out;
}

export async function runAgentCycle(opts: { brain?: Brain; now?: Date; quietMs?: number } = {}): Promise<OperationSummary> {
  if (!(await isAgentEnabled())) return { ...empty(), skipped: "agente_pausado" };
  const total = empty();
  const add = (s: OperationSummary) => {
    for (const k of Object.keys(total) as (keyof OperationSummary)[]) if (typeof total[k] === "number") (total[k] as number) += (s[k] as number) ?? 0;
  };
  const candidates = await db.conversation.findMany({
    where: { kind: "CLIENTE", mode: "AGENTE", lastInboundAt: { not: null } },
    select: { id: true, channel: true, agentProcessedAt: true, messages: { where: { author: "CLIENTE" }, orderBy: { receivedAt: "desc" }, take: 1, select: { receivedAt: true } } },
    take: 100,
  });
  const at = (opts.now ?? new Date()).getTime();
  const quiet = (channel: string) => opts.quietMs ?? (channel === "CHAT_SITE" ? CHAT_QUIET_MS : REPLY_QUIET_MS);
  const pending = candidates.filter(
    (c) => c.messages[0] && (!c.agentProcessedAt || c.messages[0].receivedAt > c.agentProcessedAt) && at - c.messages[0].receivedAt.getTime() >= quiet(c.channel),
  );
  for (const c of pending.slice(0, 20)) {
    try {
      add(await processConversation(c.id, { brain: opts.brain }));
    } catch (e) {
      console.error("[agente] erro na conversa", c.id, e);
      total.errors++;
    }
  }
  for (const step of [() => processNewLeads({ brain: opts.brain }), () => runFollowUps(opts.now), () => runRepurchase(opts.now)]) {
    try {
      add(await step());
    } catch (e) {
      console.error("[agente] erro", e);
      total.errors++;
    }
  }
  return total;
}
