import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/lib/db";
import { requirePermission } from "@/server/session";
import { levelFor } from "@/server/agent/operation";
import { MAX_DAILY_CAP, getDailyCap } from "@/server/prospecting/cycle";
import { SECTORS } from "@/server/prospecting/receita";
import { getReceitaJob, isActive } from "@/server/prospecting/receita-job";
import { CapForm, ClearQueueForm, CsvForm, PlacesForm, ReceitaForm } from "./prospect-forms";

export const metadata: Metadata = { title: "Prospecção" };
export const dynamic = "force-dynamic";

const STATUS = { PENDENTE: "na fila", CONTATADO: "em contato", DESCARTADO: "descartada" } as const;

const PAGE_SIZE = 30;
const pageLink = "inline-flex min-h-11 items-center rounded-lg border border-line bg-white px-3 font-semibold";

export default async function ProspeccaoPage({ searchParams }: { searchParams: Promise<{ pagina?: string }> }) {
  await requirePermission("agent:configure");
  const total = await db.prospect.count();
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Math.floor(Number((await searchParams).pagina)) || 1));
  const [counts, rows, cap, policy, job] = await Promise.all([
    db.prospect.groupBy({ by: ["status"], _count: true }),
    // A importação grava muitas empresas no mesmo instante: o id desempata para nenhuma repetir ou sumir entre páginas.
    db.prospect.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    getDailyCap(),
    levelFor("criar_leads_prospeccao"),
    getReceitaJob(),
  ]);
  const n = (s: keyof typeof STATUS) => counts.find((c) => c.status === s)?._count ?? 0;
  const goTo = (to: number, label: string) =>
    to === page ? (
      <span aria-disabled="true" className={`${pageLink} opacity-40`}>{label}</span>
    ) : (
      <Link href={`/config/prospeccao?pagina=${to}#empresas`} className={`${pageLink} hover:border-olive`}>{label}</Link>
    );

  return (
    <main className="grid grid-cols-1 gap-5">
      <div>
        <h1 className="font-display text-2xl font-bold tracking-tight">Prospecção</h1>
        <p className="mt-1 text-sm text-muted">
          O agente pega empresas desta fila, cria o lead e faz o primeiro contato por WhatsApp com um modelo aprovado pela Meta.{" "}
          {policy === "AUTOMATICO" ? "O envio é automático." : "Nada sai sem a sua aprovação em Agente IA."}
        </p>
      </div>

      <section className="rounded-2xl border border-line bg-card p-4 text-sm" aria-label="Situação">
        <p>
          <b>Na fila:</b> {n("PENDENTE")} · <b>Em contato:</b> {n("CONTATADO")} · <b>Descartadas:</b> {n("DESCARTADO")}
        </p>
        {policy === "HUMANO" ? <p className="mt-1 text-warn">Prospecção pausada: as mensagens frias estão só com pessoas. Para voltar, mande RETOMAR MENSAGENS FRIAS ao agente.</p> : null}
        {n("PENDENTE") > 0 ? <ClearQueueForm pendingCount={n("PENDENTE")} /> : null}
      </section>

      <section className="rounded-2xl border border-line bg-card p-5" aria-label="Teto diário">
        <CapForm cap={cap} max={MAX_DAILY_CAP} />
      </section>
      <section className="grid gap-4 rounded-2xl border border-line bg-card p-5" aria-label="Base de CNPJ da Receita Federal">
        <div>
          <h2 className="font-display text-lg font-bold">Base de CNPJ da Receita Federal</h2>
          <p className="text-sm text-muted">Gratuita. Traz empresas ativas com celular, pela cidade e pelo ramo. Telefones repetidos em várias empresas (em geral do contador) ficam de fora.</p>
        </div>
        {job ? (
          <p role="status" className={`rounded-lg px-3 py-2 text-sm ${job.status === "erro" ? "bg-bad-bg text-bad" : "bg-ok-bg text-ok"}`}>
            {isActive(job)
              ? `${job.status === "pedida" ? "Aguardando o worker" : (job.progress ?? "Importando")} · ${job.filter.cities.join(", ")}. Recarregue a página para acompanhar.`
              : job.status === "erro"
                ? job.error
                : `Última importação (base ${job.month}): ${job.result?.added ?? 0} empresas entraram na fila. Ficaram de fora ${job.result?.duplicates ?? 0} repetidas, ${job.result?.sharedPhone ?? 0} com telefone compartilhado e ${job.result?.individual ?? 0} individuais/MEI.`}
          </p>
        ) : null}
        <ReceitaForm sectors={SECTORS.map(({ key, label }) => ({ key, label }))} busy={isActive(job)} />
      </section>
      <section className="rounded-2xl border border-line bg-card p-5" aria-label="Importar planilha">
        <CsvForm />
      </section>
      <section className="rounded-2xl border border-line bg-card p-5" aria-label="Google Maps">
        <PlacesForm hasKey={Boolean(process.env.GOOGLE_PLACES_API_KEY)} />
      </section>

      <section id="empresas" className="scroll-mt-24 overflow-x-auto rounded-2xl border border-line bg-card" aria-label="Empresas">
        <table className="w-full min-w-[640px] border-collapse text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wider text-muted">
              <th className="px-4 py-3">Empresa</th>
              <th className="px-4 py-3">Cidade</th>
              <th className="px-4 py-3">Fonte</th>
              <th className="px-4 py-3">Situação</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id} className="border-t border-line">
                <td className="px-4 py-3 font-semibold">{p.name}</td>
                <td className="px-4 py-3 text-muted">{[p.city, p.uf].filter(Boolean).join(" / ") || "—"}</td>
                <td className="px-4 py-3 text-muted">{p.source === "google_maps" ? "Google Maps" : p.source === "receita" ? "Receita Federal" : "Planilha"}</td>
                <td className="px-4 py-3">
                  {STATUS[p.status]}
                  {p.discardReason ? <span className="block text-xs text-muted">{p.discardReason}</span> : null}
                </td>
              </tr>
            ))}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-muted">
                  A fila está vazia. Importe da base da Receita ou por planilha.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </section>
      {pages > 1 ? (
        <nav className="flex flex-wrap items-center justify-center gap-2 text-sm" aria-label="Páginas">
          {goTo(1, "« Primeira")}
          {goTo(Math.max(1, page - 1), "‹ Anterior")}
          <span className="px-2 text-muted">
            Página {page} de {pages} · {total.toLocaleString("pt-BR")} empresas
          </span>
          {goTo(Math.min(pages, page + 1), "Próxima ›")}
          {goTo(pages, "Última »")}
        </nav>
      ) : null}
    </main>
  );
}
