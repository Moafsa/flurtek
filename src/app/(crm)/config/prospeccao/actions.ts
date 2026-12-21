"use server";

import { revalidatePath } from "next/cache";
import { writeAudit } from "@/server/audit";
import { putSetting } from "@/server/settings";
import { requirePermission } from "@/server/session";
import { MAX_DAILY_CAP, PROSPECT_CAP_KEY } from "@/server/prospecting/cycle";
import { PlacesError, searchPlaces } from "@/server/prospecting/places";
import { MAX_IMPORT_ROWS, importProspects, readProspectCsv, type ImportResult } from "@/server/prospecting/queue";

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
