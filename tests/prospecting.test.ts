// Prospecção ativa: planilha, Google Maps, fila e o ciclo diário que propõe o primeiro contato por modelo.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { MockAdapter, getChannel } from "@/server/channels";
import { runExecutor } from "@/server/channels/executor";
import { decideAction, setAgentEnabled } from "@/server/agent/service";
import { isAgentEnabled, putSetting } from "@/server/settings";
import { parseCsv } from "@/server/prospecting/csv";
import { importProspects, readProspectCsv } from "@/server/prospecting/queue";
import { PlacesError, searchPlaces } from "@/server/prospecting/places";
import { PROSPECT_CAP_KEY, getDailyCap, isHoliday, runProspecting } from "@/server/prospecting/cycle";
import type { Actor } from "@/server/leads/rules";

const PREFIX = "ZZ Prosp";
const PHONES = ["5554999990001", "5554999990002", "5554999990003", "5554999990004", "5554999990005", "555432990006"];
const TUE_NOON = new Date("2026-12-22T15:00:00Z"); // terça, 12h em São Paulo
let comercial: Actor, admin: Actor;

async function cleanup() {
  const leads = await db.lead.findMany({ where: { title: { startsWith: PREFIX } }, select: { id: true } });
  const ids = leads.map((l) => l.id);
  await db.agentAction.deleteMany({ where: { leadId: { in: ids } } });
  await db.conversation.deleteMany({ where: { OR: [{ leadId: { in: ids } }, { externalId: { in: PHONES } }] } });
  await db.lead.deleteMany({ where: { id: { in: ids } } });
  await db.contact.deleteMany({ where: { OR: [{ name: { startsWith: PREFIX } }, { phoneKey: { in: PHONES } }] } });
  await db.company.deleteMany({ where: { name: { startsWith: PREFIX } } });
  await db.prospect.deleteMany({ where: { name: { startsWith: PREFIX } } });
}
const seed = (i: number, extra: Record<string, unknown> = {}) =>
  db.prospect.create({ data: { source: "planilha", name: `${PREFIX} ${i}`, phone: PHONES[i - 1], phoneKey: PHONES[i - 1], city: "Caxias do Sul", uf: "RS", createdAt: new Date(Date.now() + i), ...extra } });

beforeAll(async () => {
  const [u, a] = await Promise.all([db.user.findUniqueOrThrow({ where: { email: "comercial@flurtek.local" } }), db.user.findUniqueOrThrow({ where: { email: "admin@flurtek.local" } })]);
  comercial = { id: u.id, role: u.role, states: u.states };
  admin = { id: a.id, role: a.role, states: a.states };
  await cleanup();
});
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});
beforeEach(async () => {
  await cleanup();
  await putSetting(PROSPECT_CAP_KEY, 10);
  await db.autonomyPolicy.update({ where: { task: "criar_leads_prospeccao" }, data: { level: "APROVACAO" } });
});
afterEach(async () => {
  await db.autonomyPolicy.update({ where: { task: "criar_leads_prospeccao" }, data: { level: "APROVACAO" } });
});

describe("planilha CSV", () => {
  it("lê vírgula e ponto e vírgula, aspas, BOM e quebra de linha dentro de aspas", () => {
    expect(parseCsv('﻿empresa;telefone\r\n"Ferro; Aço ""X""";54 99999-0001\n"Linha\nquebrada";54999990002\n')).toEqual([["empresa", "telefone"], ['Ferro; Aço "X"', "54 99999-0001"], ["Linha\nquebrada", "54999990002"]]);
    expect(parseCsv("a,b\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("acha as colunas pelo título, com acento e maiúscula", () => {
    const { rows, error } = readProspectCsv("Empresa;Celular;Município;UF;Contato\nMetal Sul;(54) 99999-0001;Caxias do Sul;rs;Ana");
    expect(error).toBeUndefined();
    expect(rows).toEqual([expect.objectContaining({ name: "Metal Sul", phone: "(54) 99999-0001", city: "Caxias do Sul", uf: "RS", contactName: "Ana" })]);
  });

  it("explica quando falta coluna obrigatória", () => {
    expect(readProspectCsv("empresa,cidade\nX,Y").error).toContain("telefone");
    expect(readProspectCsv("telefone\n5499").error).toContain("nome");
    expect(readProspectCsv("empresa,telefone").error).toContain("ao menos uma empresa");
  });
});

describe("fila de prospecção", () => {
  it("entram as válidas; repetidas e sem telefone ficam de fora", async () => {
    await seed(1);
    const r = await importProspects(
      [
        { name: `${PREFIX} A`, phone: "(54) 99999-0002" },
        { name: `${PREFIX} B`, phone: "54999990002" }, // repetida no lote
        { name: `${PREFIX} C`, phone: "54 99999-0001" }, // já está na fila
        { name: `${PREFIX} D`, phone: "123" },
        { name: "", phone: "54999990003" },
      ],
      "planilha",
    );
    expect(r).toMatchObject({ added: 1, duplicates: 2, invalid: 2 });
    expect(r.problems).toHaveLength(2);
    expect(await db.prospect.count({ where: { name: { startsWith: PREFIX } } })).toBe(2);
  });
});

describe("Google Maps", () => {
  it("monta a busca e converte o resultado", async () => {
    let seen: { headers: Record<string, string>; body: Record<string, unknown> } | null = null;
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      seen = { headers: init!.headers as Record<string, string>, body: JSON.parse(init!.body as string) };
      return new Response(
        JSON.stringify({
          places: [{ displayName: { text: "Metal Sul" }, internationalPhoneNumber: "+55 54 99999-0001", websiteUri: "https://metal.example", addressComponents: [{ longText: "Caxias do Sul", types: ["administrative_area_level_2"] }, { longText: "Rio Grande do Sul", shortText: "RS", types: ["administrative_area_level_1"] }] }],
        }),
        { status: 200 },
      );
    };
    const out = await searchPlaces("metalúrgica em Caxias do Sul", "chave", { fetchImpl });
    expect(out).toEqual([{ name: "Metal Sul", phone: "+55 54 99999-0001", website: "https://metal.example", city: "Caxias do Sul", uf: "RS", segment: "metalúrgica em Caxias do Sul" }]);
    expect(seen!.headers["x-goog-api-key"]).toBe("chave");
    expect(seen!.body).toMatchObject({ textQuery: "metalúrgica em Caxias do Sul", regionCode: "BR", languageCode: "pt-BR" });
  });

  it("erro do Google vira mensagem sem vazar a chave", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: { message: "API key not valid" } }), { status: 403 });
    await expect(searchPlaces("x y z w", "cxk_segredo", { fetchImpl })).rejects.toThrow(PlacesError);
    await expect(searchPlaces("x y z w", "cxk_segredo", { fetchImpl })).rejects.not.toThrow(/cxk_segredo/);
  });
});

describe("ciclo diário", () => {
  it("cria empresa, contato e lead e propõe o primeiro contato por modelo, para aprovação", async () => {
    const p = await seed(1, { contactName: `${PREFIX} Ana`, cnpj: "11222333000181", segment: "metalurgia" });
    const r = await runProspecting(TUE_NOON);
    expect(r).toEqual({ proposed: 1, discarded: 0 });
    const done = await db.prospect.findUniqueOrThrow({ where: { id: p.id } });
    expect(done.status).toBe("CONTATADO");
    const lead = await db.lead.findUniqueOrThrow({ where: { id: done.leadId! }, include: { company: true, contact: true, actions: true, events: true } });
    expect(lead).toMatchObject({ source: "PROSPECCAO_IA", agentOwned: true, stage: "NOVO", consentAt: null });
    expect(lead.company).toMatchObject({ name: p.name, cnpj: "11222333000181", city: "Caxias do Sul" });
    expect(lead.contact).toMatchObject({ phoneKey: PHONES[0], optOutAt: null });
    expect(lead.events.some((e) => e.kind === "prospeccao")).toBe(true);
    expect(lead.actions).toHaveLength(1);
    const a = lead.actions[0]!;
    expect(a).toMatchObject({ kind: "primeiro_contato_prospeccao", status: "PENDENTE" });
    expect(a.draft).toBe("Oiii! Aqui é a Luah, da Flurtek.\nVocês usam água desmineralizada aí?");
    expect(a.output).toMatchObject({ needsTemplate: true, template: { name: "prospeccao_catalogo", params: [] } });
  });

  it("aprovada por uma pessoa, sai pelo modelo no WhatsApp", async () => {
    if (!(await isAgentEnabled())) await setAgentEnabled(admin, true);
    const p = await seed(1);
    await runProspecting(TUE_NOON);
    const lead = await db.lead.findFirstOrThrow({ where: { title: p.name }, include: { actions: true } });
    await decideAction(comercial, lead.actions[0]!.id, "APROVAR");
    const ch = new MockAdapter();
    const r = await runExecutor({ channel: ch });
    expect(r.actionsSent).toBe(1);
    expect(ch.sent).toHaveLength(0);
    expect(ch.sentTemplates).toEqual([{ to: PHONES[0], name: "prospeccao_catalogo", params: [] }]);
  });

  it("respeita o teto do dia", async () => {
    await putSetting(PROSPECT_CAP_KEY, 2);
    for (const i of [1, 2, 3]) await seed(i);
    expect((await runProspecting(TUE_NOON)).proposed).toBe(2);
    expect((await runProspecting(TUE_NOON)).proposed).toBe(0);
    expect(await db.prospect.count({ where: { name: { startsWith: PREFIX }, status: "PENDENTE" } })).toBe(1);
    // Com aprovação não acumula: no dia seguinte só entra outra quando uma das que esperam for decidida.
    const amanha = new Date("2026-12-23T15:00:00Z");
    expect((await runProspecting(amanha)).proposed).toBe(0);
    const um = await db.agentAction.findFirstOrThrow({ where: { kind: "primeiro_contato_prospeccao", status: "PENDENTE" } });
    await decideAction(comercial, um.id, "REJEITAR");
    expect((await runProspecting(amanha)).proposed).toBe(1);
  });

  it("descarta fixo, quem já é contato e empresa já cadastrada, sem criar lead", async () => {
    await seed(6); // fixo
    await seed(2);
    await db.contact.create({ data: { name: `${PREFIX} Antigo`, phone: PHONES[1], phoneKey: PHONES[1], optOutAt: new Date() } });
    await seed(3, { cnpj: "99888777000166" });
    await db.company.create({ data: { name: `${PREFIX} Existente`, cnpj: "99888777000166" } });
    const r = await runProspecting(TUE_NOON);
    expect(r).toEqual({ proposed: 0, discarded: 3 });
    const reasons = (await db.prospect.findMany({ where: { name: { startsWith: PREFIX }, status: "DESCARTADO" } })).map((x) => x.discardReason);
    expect(reasons).toEqual(expect.arrayContaining([expect.stringContaining("fixo"), expect.stringContaining("já é contato"), expect.stringContaining("já cadastrada")]));
    expect(await db.lead.count({ where: { title: { startsWith: PREFIX }, source: "PROSPECCAO_IA" } })).toBe(0);
  });

  it("só em dia útil, no horário comercial e com a prospecção liberada", async () => {
    await seed(1);
    expect((await runProspecting(new Date("2026-12-26T15:00:00Z"))).proposed).toBe(0); // sábado
    expect((await runProspecting(new Date("2026-12-22T11:00:00Z"))).proposed).toBe(0); // 8h
    expect((await runProspecting(new Date("2026-12-22T21:00:00Z"))).proposed).toBe(0); // 18h
    await db.autonomyPolicy.update({ where: { task: "criar_leads_prospeccao" }, data: { level: "HUMANO" } });
    expect((await runProspecting(TUE_NOON)).proposed).toBe(0);
    expect(await db.prospect.count({ where: { name: { startsWith: PREFIX }, status: "PENDENTE" } })).toBe(1);
  });

  it("teto diário fica entre 1 e 50", async () => {
    await putSetting(PROSPECT_CAP_KEY, 999);
    expect(await getDailyCap()).toBe(50);
    await putSetting(PROSPECT_CAP_KEY, 0);
    expect(await getDailyCap()).toBe(1);
    await putSetting(PROSPECT_CAP_KEY, "abc");
    expect(await getDailyCap()).toBe(10);
  });
});

describe("envio automático", () => {
  const actions = () => db.agentAction.findMany({ where: { kind: "primeiro_contato_prospeccao", lead: { title: { startsWith: PREFIX } } }, orderBy: { createdAt: "asc" } });
  const auto = () => db.autonomyPolicy.update({ where: { task: "criar_leads_prospeccao" }, data: { level: "AUTOMATICO" } });
  const after = (min: number) => new Date(TUE_NOON.getTime() + min * 60_000);

  beforeEach(async () => {
    if (!(await isAgentEnabled())) await setAgentEnabled(admin, true);
  });

  it("aprova sozinho, um por vez, espaçado ao longo do dia", async () => {
    await auto();
    await seed(1);
    await seed(2);
    expect((await runProspecting(TUE_NOON)).proposed).toBe(1);
    const [a] = await actions();
    expect(a).toMatchObject({ status: "APROVADA" });
    expect(a!.draft).toContain("Aqui é a Luah");
    // Enquanto o anterior não sai, não entra outro.
    expect((await runProspecting(after(60))).proposed).toBe(0);
    const ch = new MockAdapter();
    expect((await runExecutor({ channel: ch })).actionsSent).toBe(1);
    expect(ch.sentTemplates).toEqual([{ to: PHONES[0], name: "prospeccao_catalogo", params: [] }]);
    expect((await runProspecting(after(5))).proposed).toBe(0); // cedo demais: 10 por dia dá um a cada 48 min
    expect((await runProspecting(after(49))).proposed).toBe(1);
  });

  it("o que esperava aprovação sai primeiro, com o texto atual", async () => {
    await seed(1);
    await runProspecting(TUE_NOON);
    const [antes] = await actions();
    await db.agentAction.update({ where: { id: antes!.id }, data: { draft: "texto antigo" } });
    await seed(2);
    await auto();
    expect((await runProspecting(new Date("2026-12-23T15:00:00Z"))).proposed).toBe(1);
    const depois = await actions();
    expect(depois).toHaveLength(1);
    expect(depois[0]).toMatchObject({ id: antes!.id, status: "APROVADA" });
    expect(depois[0]!.draft).toContain("Aqui é a Luah");
  });

  it("o que foi retirado da fila de aprovação também sai pelo automático", async () => {
    await seed(1);
    await runProspecting(TUE_NOON);
    const [a] = await actions();
    await db.agentAction.update({ where: { id: a!.id }, data: { status: "REJEITADA", output: { requeue: true } } });
    await auto();
    expect((await runProspecting(new Date("2026-12-23T15:00:00Z"))).proposed).toBe(1);
    expect((await actions())[0]).toMatchObject({ id: a!.id, status: "APROVADA" });
  });

  it("não sai nada com o modelo em análise, com o agente pausado ou depois de falhas", async () => {
    await auto();
    await seed(1);
    const ch = getChannel() as MockAdapter;
    ch.statuses.prospeccao_catalogo = "PENDING";
    expect((await runProspecting(TUE_NOON)).proposed).toBe(0);
    ch.statuses.prospeccao_catalogo = "APPROVED";

    await setAgentEnabled(admin, false);
    expect((await runProspecting(TUE_NOON)).proposed).toBe(0);
    await setAgentEnabled(admin, true);

    await seed(2);
    const lead = await db.lead.create({ data: { title: `${PREFIX} falha` } });
    for (let i = 0; i < 3; i++) {
      await db.agentAction.create({ data: { leadId: lead.id, tool: "agente_operacao", kind: "primeiro_contato_prospeccao", status: "FALHOU", decidedAt: TUE_NOON } });
    }
    expect((await runProspecting(TUE_NOON)).proposed).toBe(0);
  });

  it("não escreve em feriado", async () => {
    await auto();
    await seed(1);
    expect((await runProspecting(new Date("2027-01-01T15:00:00Z"))).proposed).toBe(0); // sexta, Ano Novo
    for (const d of ["2027-01-01", "2027-02-09", "2027-03-26", "2027-05-27", "2027-09-20"]) expect(isHoliday(d), d).toBe(true);
    for (const d of ["2026-12-22", "2026-12-31", "2027-02-11"]) expect(isHoliday(d), d).toBe(false);
  });
});
