"use server";

import { revalidatePath } from "next/cache";
import { requirePermission } from "@/server/session";
import { ServiceError } from "@/server/leads/rules";
import { CryptoConfigError } from "@/server/crypto";
import { removeAiKey, saveAiConfig, testAiConnection, type AiTestResult } from "@/server/agent/ai-config";

export type IaState = { ok?: boolean; error?: string };
export type IaTestState = { result?: AiTestResult; error?: string };

export async function saveIaAction(_prev: IaState, fd: FormData): Promise<IaState> {
  const admin = await requirePermission("agent:configure");
  const text = (k: string) => String(fd.get(k) ?? "").trim();
  try {
    await saveAiConfig(admin, { provider: text("provider"), apiKey: String(fd.get("apiKey") ?? ""), model: text("model"), ownerModel: text("ownerModel"), dataCollection: text("dataCollection") });
  } catch (e) {
    if (e instanceof ServiceError || e instanceof CryptoConfigError) return { error: e.message };
    throw e;
  }
  revalidatePath("/config/ia");
  return { ok: true };
}

export async function removeIaKeyAction(): Promise<void> {
  const admin = await requirePermission("agent:configure");
  await removeAiKey(admin);
  revalidatePath("/config/ia");
}

export type IaModel = { id: string; name: string };
export type IaModelsState = { models?: IaModel[]; error?: string };

export async function listOpenRouterModelsAction(): Promise<IaModelsState> {
  await requirePermission("agent:configure");
  try {
    const res = await fetch("https://openrouter.ai/api/v1/models", { next: { revalidate: 3600 }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { error: `OpenRouter respondeu ${res.status}.` };
    const body = (await res.json()) as { data?: { id?: unknown; name?: unknown }[] };
    const models = (body.data ?? [])
      .filter((m): m is { id: string; name?: unknown } => typeof m.id === "string")
      .map((m) => ({ id: m.id, name: typeof m.name === "string" ? m.name : m.id }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return { models };
  } catch {
    return { error: "Não consegui carregar a lista de modelos da OpenRouter." };
  }
}

export async function testIaAction(): Promise<IaTestState> {
  const admin = await requirePermission("agent:configure");
  try {
    return { result: await testAiConnection(admin) };
  } catch (e) {
    if (e instanceof ServiceError) return { error: e.message };
    throw e;
  }
}
