"use client";

import { useActionState } from "react";
import { clearQueueAction, importCsvAction, receitaImportAction, saveCapAction, searchPlacesAction, type ProspectState } from "./actions";

const field = "min-h-11 rounded-lg border border-line bg-white px-3 text-sm font-normal";
const hint = "text-xs font-normal text-muted";
const btn = "min-h-11 rounded-lg bg-lime px-5 font-display font-semibold text-on-lime hover:bg-lime-dark disabled:opacity-60";

function Feedback({ s }: { s: ProspectState }) {
  return (
    <>
      {s.error ? <p role="alert" className="rounded-lg bg-bad-bg px-3 py-2 text-sm text-bad">{s.error}</p> : null}
      {s.ok ? (
        <p role="status" className="rounded-lg bg-ok-bg px-3 py-2 text-sm text-ok">
          {s.result
            ? `${s.result.added} empresa(s) entraram na fila. ${s.result.duplicates} repetida(s) e ${s.result.invalid} inválida(s) ficaram de fora.${s.result.problems.length ? ` ${s.result.problems.join(" ")}` : ""}`
            : s.message}
          {s.result && s.message ? ` ${s.message}` : ""}
        </p>
      ) : null}
    </>
  );
}

export function CsvForm() {
  const [s, action, pending] = useActionState(importCsvAction, {} as ProspectState);
  return (
    <form action={action} className="grid gap-3">
      <label className="grid gap-1.5 text-sm font-semibold">
        Planilha (CSV)
        <input name="file" type="file" accept=".csv,text/csv" className={field} />
        <span className={hint}>A primeira linha traz os títulos. Obrigatórios: empresa (ou nome) e telefone (ou celular, whatsapp). Opcionais: contato, email, cnpj, segmento, cidade, uf, site. No Excel ou Google Planilhas, use Arquivo &gt; Baixar &gt; CSV.</span>
      </label>
      <Feedback s={s} />
      <div>
        <button disabled={pending} className={btn}>{pending ? "Importando…" : "Importar para a fila"}</button>
      </div>
    </form>
  );
}

export function PlacesForm({ hasKey }: { hasKey: boolean }) {
  const [s, action, pending] = useActionState(searchPlacesAction, {} as ProspectState);
  return (
    <form action={action} className="grid gap-3">
      <label className="grid gap-1.5 text-sm font-semibold">
        Buscar no Google Maps
        <input name="query" maxLength={120} placeholder="indústria metalúrgica em Caxias do Sul" disabled={!hasKey} className={field} />
        <span className={hint}>{hasKey ? "Traz até 60 empresas por busca. Só entram as que têm celular com WhatsApp na hora do contato." : "Desligado: falta a chave GOOGLE_PLACES_API_KEY no arquivo .env do servidor."}</span>
      </label>
      <Feedback s={s} />
      <div>
        <button disabled={pending || !hasKey} className={btn}>{pending ? "Buscando…" : "Buscar e importar"}</button>
      </div>
    </form>
  );
}

export function CapForm({ cap, max }: { cap: number; max: number }) {
  const [s, action, pending] = useActionState(saveCapAction, {} as ProspectState);
  return (
    <form action={action} className="grid gap-3">
      <label className="grid gap-1.5 text-sm font-semibold">
        Primeiros contatos por dia
        <input name="cap" type="number" min={1} max={max} defaultValue={cap} className={`${field} w-32`} />
        <span className={hint}>O agente propõe no máximo isto por dia útil, entre 9h e 17h (Brasília). Comece baixo: a Meta mede a qualidade do número.</span>
      </label>
      <Feedback s={s} />
      <div>
        <button disabled={pending} className={btn}>{pending ? "Salvando…" : "Salvar"}</button>
      </div>
    </form>
  );
}

export function ReceitaForm({ sectors, busy }: { sectors: { key: string; label: string }[]; busy: boolean }) {
  const [s, action, pending] = useActionState(receitaImportAction, {} as ProspectState);
  return (
    <form action={action} className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-[1fr_6rem]">
        <label className="grid gap-1.5 text-sm font-semibold">
          Cidades
          <input name="cities" defaultValue="Caxias do Sul" className={`${field} w-full min-w-0`} />
        </label>
        <label className="grid gap-1.5 text-sm font-semibold">
          UF
          <input name="uf" maxLength={2} defaultValue="RS" className={`${field} w-full min-w-0`} />
        </label>
      </div>
      <span className={hint}>Várias cidades separadas por vírgula. A fila começa pela primeira.</span>
      <fieldset className="grid gap-2 text-sm">
        <legend className="mb-1 font-semibold">Ramos</legend>
        {sectors.map((x) => (
          <label key={x.key} className="flex items-center gap-2">
            <input type="checkbox" name="sector" value={x.key} defaultChecked={["metal", "oficinas", "laboratorios"].includes(x.key)} className="size-4" />
            {x.label}
          </label>
        ))}
      </fieldset>
      <label className="grid gap-1.5 text-sm font-semibold">
        Outros códigos CNAE (opcional)
        <input name="cnaes" placeholder="2330, 3314710" className={field} />
        <span className={hint}>Vale o começo do código: 25 pega toda a divisão de produtos de metal.</span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="individual" className="mt-0.5 size-4" />
        <span>
          Incluir empresários individuais e MEI
          <span className={`block ${hint}`}>O telefone deles costuma ser o pessoal do dono. Deixe desmarcado para falar só com empresas.</span>
        </span>
      </label>
      <Feedback s={s} />
      <div>
        <button disabled={pending || busy} className={btn}>{busy ? "Importação em andamento" : pending ? "Registrando…" : "Importar da Receita"}</button>
      </div>
    </form>
  );
}

export function ClearQueueForm({ pendingCount }: { pendingCount: number }) {
  const [s, action, pending] = useActionState(clearQueueAction, {} as ProspectState);
  return (
    <form action={action} className="mt-3 grid gap-2 text-sm">
      <label className="flex items-center gap-2">
        <input type="checkbox" name="confirm" className="size-4" />
        Remover as {pendingCount} empresas que ainda estão na fila
      </label>
      <Feedback s={s} />
      <div>
        <button disabled={pending} className="min-h-10 rounded-lg border border-line px-4 font-semibold disabled:opacity-60">Esvaziar fila</button>
      </div>
    </form>
  );
}
