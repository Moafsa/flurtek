"use client";

import { useActionState } from "react";
import { importCsvAction, saveCapAction, searchPlacesAction, type ProspectState } from "./actions";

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
