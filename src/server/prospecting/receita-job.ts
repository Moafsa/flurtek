// A importação da Receita leva bastante tempo: o painel só registra o pedido e o worker executa em segundo plano.
import { writeAudit } from "@/server/audit";
import { getSetting, putSetting } from "@/server/settings";
import { importProspects, type ImportResult } from "@/server/prospecting/queue";
import { ReceitaError, collectReceita, latestMonth, receitaFiles, type OpenFile, type ReceitaFilter, type ReceitaStats } from "@/server/prospecting/receita";

export const RECEITA_JOB_KEY = "prospecting.receitaJob";

export type ReceitaJob = {
  status: "pedida" | "rodando" | "concluida" | "erro";
  filter: ReceitaFilter;
  requestedById: string;
  requestedAt: string;
  progress?: string;
  month?: string;
  result?: ImportResult & ReceitaStats;
  error?: string;
};

export const getReceitaJob = () => getSetting<ReceitaJob | null>(RECEITA_JOB_KEY, null);
export const isActive = (job: ReceitaJob | null) => job?.status === "pedida" || job?.status === "rodando";

export async function requestReceitaImport(filter: ReceitaFilter, userId: string): Promise<boolean> {
  if (isActive(await getReceitaJob())) return false;
  const job: ReceitaJob = { status: "pedida", filter, requestedById: userId, requestedAt: new Date().toISOString() };
  await putSetting(RECEITA_JOB_KEY, job, userId);
  return true;
}

let running = false;

// Chamada a cada ciclo do worker, sem esperar terminar. Um pedido "rodando" sem processo (worker reiniciado) recomeça.
export async function runPendingReceitaImport(source?: { month: string; open: OpenFile }): Promise<boolean> {
  if (running) return false;
  running = true;
  try {
    let job = await getReceitaJob();
    if (!job || !isActive(job)) return false;
    let writes = Promise.resolve();
    const save = (patch: Partial<ReceitaJob>) => {
      job = { ...job!, ...patch };
      const value = job;
      writes = writes.then(() => putSetting(RECEITA_JOB_KEY, value)).catch((e) => console.error("[receita] não salvou o andamento", e));
      return writes;
    };
    try {
      await save({ status: "rodando", progress: "Procurando o mês mais recente", error: undefined });
      const month = source?.month ?? (await latestMonth());
      await save({ month });
      const { rows, stats } = await collectReceita(job.filter, source?.open ?? receitaFiles(month), (progress) => {
        console.log(`[receita] ${progress}`);
        void save({ progress });
      });
      await save({ progress: `Gravando ${rows.length} empresas na fila` });
      const result = { ...(await importProspects(rows, "receita")), ...stats };
      await writeAudit({ action: "prospeccao.receita", actorId: job.requestedById, entity: "Prospect", meta: { mes: month, cidades: job.filter.cities.join(", "), adicionadas: result.added } });
      await save({ status: "concluida", progress: undefined, result });
    } catch (e) {
      console.error("[receita] erro", e);
      await save({ status: "erro", progress: undefined, error: e instanceof ReceitaError ? e.message : "Falha inesperada na importação. Veja o log do worker." });
    }
    return true;
  } finally {
    running = false;
  }
}
