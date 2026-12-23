"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { writeAudit } from "@/server/audit";
import { putSetting } from "@/server/settings";
import { requirePermission } from "@/server/session";
import { MAX_DAILY_CAP, PROSPECT_CAP_KEY } from "@/server/prospecting/cycle";
import { PlacesError, searchPlaces } from "@/server/prospecting/places";
import { MAX_IMPORT_ROWS, importProspects, readProspectCsv, type ImportResult } from "@/server/prospecting/queue";
import { SECTORS } from "@/server/prospecting/receita";
import { requestReceitaImport } from "@/server/prospecting/receita-job";

export type ProspectState = { ok?: boolean; error?: string; result?: ImportResult; message?: string };

const MAX_FILE_BYTES = 1_000_000;

export async function importCsvAction(_prev: ProspectState, fd: FormData): Promise<ProspectState> {
  const admin = await requirePermission("agent:configure");
  const file = fd.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "Escolha o arquivo CSV da planilha." };
  if (file.size > MAX_FILE_BYTES) return { error: "Arquivo grande demais. Divida a planilha em partes de até 1 MB." };
  const { rows, error } = readProspectCsv(await file.text());
  if (error) return { error };
  const result = await importProspects(rows, "planilha");
  await writeAudit({ action: "prospeccao.planilha_importada", actorId: admin.id, entity: "Prospect", meta: { arquivo: file.name.slice(0, 80), adicionadas: result.added, repetidas: result.duplicates, invalidas: result.invalid } });
  revalidatePath("/config/prospeccao");
  return { ok: true, result, message: rows.length >= MAX_IMPORT_ROWS ? `Só as primeiras ${MAX_IMPORT_ROWS} linhas foram lidas.` : undefined };
}

export async function searchPlacesAction(_prev: ProspectState, fd: FormData): Promise<ProspectState> {
  const admin = await requirePermission("agent:configure");
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return { error: "A busca no Google Maps precisa da chave GOOGLE_PLACES_API_KEY no arquivo .env do servidor." };
  const query = String(fd.get("query") ?? "").replace(/\s+/g, " ").trim();
  if (query.length < 5 || query.length > 120) return { error: 'Descreva a busca, por exemplo "indústria metalúrgica em Caxias do Sul".' };
  try {
    const result = await importProspects(await searchPlaces(query, key), "google_maps");
    await writeAudit({ action: "prospeccao.google_maps", actorId: admin.id, entity: "Prospect", meta: { busca: query, adicionadas: result.added, repetidas: result.duplicates, invalidas: result.invalid } });
    revalidatePath("/config/prospeccao");
    return { ok: true, result };
  } catch (e) {
    if (e instanceof PlacesError) return { error: e.message };
    throw e;
  }
}

export async function saveCapAction(_prev: ProspectState, fd: FormData): Promise<ProspectState> {
  const admin = await requirePermission("agent:configure");
  const cap = Number(fd.get("cap"));
  if (!Number.isInteger(cap) || cap < 1 || cap > MAX_DAILY_CAP) return { error: `Use um número de 1 a ${MAX_DAILY_CAP}.` };
  await putSetting(PROSPECT_CAP_KEY, cap, admin.id);
  await writeAudit({ action: "prospeccao.teto_diario", actorId: admin.id, entity: "Setting", entityId: PROSPECT_CAP_KEY, meta: { teto: cap } });
  revalidatePath("/config/prospeccao");
  return { ok: true, message: "Teto diário salvo." };
}

export async function receitaImportAction(_prev: ProspectState, fd: FormData): Promise<ProspectState> {
  const admin = await requirePermission("agent:configure");
  const cities = [...new Set(String(fd.get("cities") ?? "").split(/[,;\n]/).map((c) => c.replace(/\s+/g, " ").trim()).filter(Boolean))];
  const uf = String(fd.get("uf") ?? "").trim().toUpperCase();
  const picked = fd.getAll("sector").map(String);
  const extra = String(fd.get("cnaes") ?? "").split(/[,;\s]+/).map((c) => c.replace(/\D/g, "")).filter(Boolean);
  const cnaes = [...new Set([...SECTORS.filter((s) => picked.includes(s.key)).flatMap((s) => [...s.cnaes]), ...extra])];
  if (cities.length === 0 || cities.length > 40) return { error: "Informe de 1 a 40 cidades, separadas por vírgula." };
  if (!/^[A-Z]{2}$/.test(uf)) return { error: "Informe a UF com duas letras, por exemplo RS." };
  if (cnaes.length === 0 || cnaes.some((c) => c.length < 2 || c.length > 7)) return { error: "Marque ao menos um ramo, ou informe códigos CNAE de 2 a 7 números." };
  const ok = await requestReceitaImport({ cities, uf, cnaes, includeIndividual: fd.get("individual") === "on" }, admin.id);
  if (!ok) return { error: "Já existe uma importação em andamento. Espere terminar." };
  await writeAudit({ action: "prospeccao.receita_pedida", actorId: admin.id, entity: "Setting", meta: { cidades: cities.join(", "), uf, cnaes: cnaes.join(" ") } });
  revalidatePath("/config/prospeccao");
  return { ok: true, message: "Pedido registrado. A importação roda em segundo plano e pode levar algumas horas." };
}

export async function clearQueueAction(_prev: ProspectState, fd: FormData): Promise<ProspectState> {
  const admin = await requirePermission("agent:configure");
  if (fd.get("confirm") !== "on") return { error: "Marque a confirmação para esvaziar a fila." };
  const { count } = await db.prospect.deleteMany({ where: { status: "PENDENTE" } });
  await writeAudit({ action: "prospeccao.fila_esvaziada", actorId: admin.id, entity: "Prospect", meta: { removidas: count } });
  revalidatePath("/config/prospeccao");
  return { ok: true, message: `${count} empresa(s) removidas da fila.` };
}
