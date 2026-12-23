// Fila de prospecção: recebe empresas de qualquer fonte (planilha, Google Maps) e tira as repetidas.
// Nada daqui envia mensagem. Quem decide e propõe o primeiro contato é o ciclo diário (cycle.ts).
import { db } from "@/lib/db";
import { normalizePhone } from "@/lib/phone";
import { parseCsv } from "@/server/prospecting/csv";

export type ProspectInput = {
  name: string;
  phone?: string | null;
  contactName?: string | null;
  email?: string | null;
  cnpj?: string | null;
  segment?: string | null;
  city?: string | null;
  uf?: string | null;
  website?: string | null;
};

export type ImportResult = { added: number; duplicates: number; invalid: number; problems: string[] };

export const MAX_IMPORT_ROWS = 2000;

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z ]/g, "").trim();
const COLUMNS: Record<keyof ProspectInput, string[]> = {
  name: ["empresa", "nome", "razao social", "nome fantasia", "company", "name"],
  phone: ["telefone", "celular", "whatsapp", "fone", "phone"],
  contactName: ["contato", "responsavel", "nome do contato", "contact"],
  email: ["email", "e mail"],
  cnpj: ["cnpj"],
  segment: ["segmento", "ramo", "atividade", "cnae"],
  city: ["cidade", "municipio", "city"],
  uf: ["uf", "estado"],
  website: ["site", "website"],
};

// Lê a planilha pelo nome das colunas (a primeira linha). Devolve também o que não deu para entender.
export function readProspectCsv(text: string): { rows: ProspectInput[]; error?: string } {
  const table = parseCsv(text);
  if (table.length < 2) return { rows: [], error: "A planilha precisa de uma linha de títulos e ao menos uma empresa." };
  const header = table[0]!.map(norm);
  const index = {} as Record<keyof ProspectInput, number>;
  for (const key of Object.keys(COLUMNS) as (keyof ProspectInput)[]) index[key] = header.findIndex((h) => COLUMNS[key].includes(h));
  if (index.name < 0) return { rows: [], error: 'Não achei a coluna do nome. Use um título como "empresa" ou "nome".' };
  if (index.phone < 0) return { rows: [], error: 'Não achei a coluna do telefone. Use um título como "telefone", "celular" ou "whatsapp".' };
  const cell = (r: string[], key: keyof ProspectInput) => (index[key] >= 0 ? (r[index[key]] ?? "").trim() : "") || null;
  const rows = table.slice(1, MAX_IMPORT_ROWS + 1).map((r) => ({
    name: cell(r, "name") ?? "",
    phone: cell(r, "phone"),
    contactName: cell(r, "contactName"),
    email: cell(r, "email"),
    cnpj: cell(r, "cnpj"),
    segment: cell(r, "segment"),
    city: cell(r, "city"),
    uf: cell(r, "uf")?.toUpperCase().slice(0, 2) ?? null,
    website: cell(r, "website"),
  }));
  return { rows };
}

export async function importProspects(rows: ProspectInput[], source: string): Promise<ImportResult> {
  const out: ImportResult = { added: 0, duplicates: 0, invalid: 0, problems: [] };
  const seen = new Set<string>();
  const keys = rows.map((r) => normalizePhone(r.phone)).filter((k): k is string => Boolean(k));
  const existing = new Set((await db.prospect.findMany({ where: { phoneKey: { in: keys } }, select: { phoneKey: true } })).map((p) => p.phoneKey));
  for (const [i, r] of rows.entries()) {
    const name = r.name.replace(/\s+/g, " ").trim();
    const phoneKey = normalizePhone(r.phone);
    if (name.length < 2 || !phoneKey) {
      out.invalid++;
      if (out.problems.length < 5) out.problems.push(`Linha ${i + 2}: ${name.length < 2 ? "sem nome" : "telefone inválido"}.`);
      continue;
    }
    if (seen.has(phoneKey) || existing.has(phoneKey)) {
      out.duplicates++;
      continue;
    }
    seen.add(phoneKey);
    await db.prospect.create({
      data: {
        source,
        name: name.slice(0, 160),
        phone: r.phone,
        phoneKey,
        contactName: r.contactName?.slice(0, 120) ?? null,
        email: r.email?.slice(0, 160) ?? null,
        cnpj: r.cnpj?.replace(/[^0-9a-z]/gi, "").toUpperCase().slice(0, 14) || null,
        segment: r.segment?.slice(0, 120) ?? null,
        city: r.city?.slice(0, 80) ?? null,
        uf: r.uf ?? null,
        website: r.website?.slice(0, 200) ?? null,
      },
    });
    out.added++;
  }
  return out;
}
