// Importador da base aberta de CNPJ da Receita Federal (gratuita, sem chave, atualizada todo mês).
// Filtra por cidade e ramo (CNAE principal) e devolve só empresas ativas com celular.
// Os arquivos (vários GB) são lidos direto da rede, descompactando em fluxo: nada é gravado em disco.
import { Readable } from "node:stream";
import { createInflateRaw } from "node:zlib";
import type { ProspectInput } from "@/server/prospecting/queue";

export const SECTORS = [
  { key: "metal", label: "Metalmecânica (metalurgia, peças, máquinas, carrocerias)", cnaes: ["24", "25", "28", "29"] },
  { key: "oficinas", label: "Oficinas e autopeças", cnaes: ["4520", "4530"] },
  { key: "transporte", label: "Transportadoras de carga", cnaes: ["4930"] },
  { key: "laboratorios", label: "Laboratórios e análises", cnaes: ["864020", "7120"] },
  { key: "hospitais", label: "Hospitais", cnaes: ["8610"] },
  { key: "alimentos", label: "Alimentos e bebidas", cnaes: ["10", "11"] },
  { key: "quimicos", label: "Químicos, cosméticos e farmacêuticos", cnaes: ["20", "21"] },
  { key: "plasticos", label: "Plásticos e borracha", cnaes: ["22"] },
] as const;

export type ReceitaFilter = { cities: string[]; uf: string; cnaes: string[]; includeIndividual: boolean };
export type ReceitaStats = { matched: number; sharedPhone: number; individual: number };
export type OpenFile = (name: string) => AsyncIterable<Buffer>;

export class ReceitaError extends Error {}

const BASE = "https://arquivos.receitafederal.gov.br/public.php/webdav";
// Código do compartilhamento público da Receita (não é senha). Se mudarem, troque pelo .env.
const DEFAULT_SHARE = "YggdBLfdninEJX9";
const ACTIVE = "02";
const INDIVIDUAL = "2135"; // empresário individual, inclui MEI
const SHARED_PHONE = 3; // o mesmo telefone em 3 empresas ou mais costuma ser do contador
const PARALLEL = 3;

export const normCity = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['’]/g, "").replace(/\s+/g, " ").trim().toUpperCase();

// A base guarda muito celular no formato antigo (8 dígitos, começando em 6 a 9): falta o 9 na frente.
export function mobileFromReceita(ddd: string, phone: string): string | null {
  const area = ddd.replace(/\D/g, "").replace(/^0+/, "");
  let n = phone.replace(/\D/g, "");
  if (area.length !== 2) return null;
  if (n.length === 8 && /^[6-9]/.test(n)) n = `9${n}`;
  return n.length === 9 && n.startsWith("9") ? `55${area}${n}` : null;
}

const SMALL_WORDS = new Set(["de", "da", "do", "das", "dos", "e", "em", "para"]);
// "METALURGICA SAO JOSE LTDA - ME" -> "Metalurgica Sao Jose". Tira também CPF/CNPJ que a base cola no nome de MEI.
export function companyName(tradeName: string, legalName: string): string {
  const raw = (tradeName.trim() || legalName.trim())
    .replace(/^\d{2}\.?\d{3}\.?\d{3}\s+/, "")
    .replace(/[\s-]*\d{8,14}\s*$/, "")
    .replace(/(\s*[-,]?\s+(LTDA|ME|EPP|EIRELI|S\/A|S\.A\.?|SA)\.?)+\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return raw
    .toLowerCase()
    .split(" ")
    .map((w, i) => (i > 0 && SMALL_WORDS.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

// Cada .zip da Receita tem um único arquivo: pula o cabeçalho do zip e descompacta o resto em fluxo.
async function* stripZipHeader(source: AsyncIterable<Buffer>) {
  let head = Buffer.alloc(0);
  let done = false;
  for await (const chunk of source) {
    if (done) {
      yield chunk;
      continue;
    }
    head = Buffer.concat([head, chunk]);
    if (head.length < 30) continue;
    if (head.readUInt32LE(0) !== 0x04034b50 || head.readUInt16LE(8) !== 8) throw new ReceitaError("Arquivo da Receita em formato inesperado (não é um zip comum).");
    const start = 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    if (head.length < start) continue;
    done = true;
    yield head.subarray(start);
  }
  if (!done) throw new ReceitaError("Arquivo da Receita veio vazio ou incompleto.");
}

// Sem pipeline(): o zip tem um diretório depois dos dados, e o descompactador encerra antes de a origem acabar.
// Arquivo cortado continua dando erro ("unexpected end of file").
export async function readZipLines(source: AsyncIterable<Buffer>, onLine: (line: string) => void): Promise<void> {
  const input = Readable.from(stripZipHeader(source));
  const inflate = createInflateRaw();
  input.on("error", (e) => inflate.destroy(e));
  input.pipe(inflate);
  let rest = "";
  try {
    for await (const chunk of inflate as AsyncIterable<Buffer>) {
      const lines = (rest + chunk.toString("latin1")).split("\n");
      rest = lines.pop() ?? "";
      for (const l of lines) onLine(l);
    }
  } finally {
    input.destroy();
  }
  if (rest) onLine(rest);
}

// '"a";"b";"c"' -> ["a","b","c"]
const fields = (line: string) => line.replace(/^"|"\r?$/g, "").split('";"');

async function pool<T>(items: T[], size: number, run: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item);
    }),
  );
}

type Candidate = { basic: string; cnpj: string; tradeName: string; phone: string; city: number; cnae: string; email: string };

export async function collectReceita(
  filter: ReceitaFilter,
  open: OpenFile,
  onProgress: (text: string) => void = () => {},
): Promise<{ rows: ProspectInput[]; stats: ReceitaStats }> {
  const wanted = filter.cities.map(normCity);
  const codes = new Map<string, number>(); // código da Receita -> posição da cidade no pedido
  const found = new Set<string>();
  onProgress("Lendo a lista de municípios");
  await readZipLines(open("Municipios.zip"), (line) => {
    const [code, name] = fields(line);
    const i = wanted.indexOf(normCity(name ?? ""));
    if (i >= 0 && code) {
      codes.set(code, i);
      found.add(wanted[i]!);
    }
  });
  const missing = filter.cities.filter((c) => !found.has(normCity(c)));
  if (missing.length) throw new ReceitaError(`Cidade não encontrada na base da Receita: ${missing.join(", ")}.`);

  const uf = filter.uf.toUpperCase();
  const needle = `";"${uf}";"`;
  const candidates = new Map<string, Candidate>();
  const owners = new Map<string, Set<string>>(); // telefone -> empresas que o usam (em todos os ramos)
  const parts = Array.from({ length: 10 }, (_, i) => i);
  let done = 0;
  onProgress("Lendo estabelecimentos (0 de 10)");
  await pool(parts, PARALLEL, async (i) => {
    await readZipLines(open(`Estabelecimentos${i}.zip`), (line) => {
      if (!line.includes(needle)) return;
      const f = fields(line);
      const city = codes.get(f[20] ?? "");
      if (city === undefined || f[19] !== uf || f[5] !== ACTIVE) return;
      const basic = f[0]!;
      const first = mobileFromReceita(f[21] ?? "", f[22] ?? "");
      const second = mobileFromReceita(f[23] ?? "", f[24] ?? "");
      for (const p of [first, second]) {
        if (!p) continue;
        const set = owners.get(p) ?? new Set<string>();
        if (set.size < SHARED_PHONE) set.add(basic);
        owners.set(p, set);
      }
      const cnae = f[11] ?? "";
      const phone = first ?? second;
      if (!phone || !filter.cnaes.some((c) => cnae.startsWith(c))) return;
      const cnpj = `${basic}${f[1]}${f[2]}`;
      candidates.set(cnpj, { basic, cnpj, tradeName: f[4] ?? "", phone, city, cnae, email: (f[27] ?? "").toLowerCase() });
    });
    onProgress(`Lendo estabelecimentos (${++done} de 10)`);
  });

  const stats: ReceitaStats = { matched: candidates.size, sharedPhone: 0, individual: 0 };
  for (const [k, c] of candidates) {
    if ((owners.get(c.phone)?.size ?? 0) >= SHARED_PHONE) {
      candidates.delete(k);
      stats.sharedPhone++;
    }
  }

  // Razão social e natureza jurídica ficam em outro conjunto de arquivos.
  const basics = new Set([...candidates.values()].map((c) => c.basic));
  const companies = new Map<string, { legalName: string; nature: string }>();
  done = 0;
  if (basics.size) {
    onProgress("Lendo nomes das empresas (0 de 10)");
    await pool(parts, PARALLEL, async (i) => {
      await readZipLines(open(`Empresas${i}.zip`), (line) => {
        const basic = line.slice(1, 9);
        if (!basics.has(basic)) return;
        const f = fields(line);
        companies.set(basic, { legalName: f[1] ?? "", nature: f[2] ?? "" });
      });
      onProgress(`Lendo nomes das empresas (${++done} de 10)`);
    });
  }

  const rows: (ProspectInput & { order: number })[] = [];
  for (const c of candidates.values()) {
    const company = companies.get(c.basic);
    if (!filter.includeIndividual && company?.nature === INDIVIDUAL) {
      stats.individual++;
      continue;
    }
    const name = companyName(c.tradeName, company?.legalName ?? "");
    if (name.length < 2) continue;
    rows.push({ order: c.city, name, phone: c.phone, cnpj: c.cnpj, email: c.email || null, segment: `CNAE ${c.cnae}`, city: filter.cities[c.city]!, uf });
  }
  // A fila anda na ordem de entrada: primeiro a primeira cidade pedida.
  rows.sort((a, b) => a.order - b.order);
  return { rows: rows.map(({ order: _order, ...r }) => r), stats };
}

const auth = () => ({ authorization: `Basic ${Buffer.from(`${process.env.RECEITA_SHARE_TOKEN || DEFAULT_SHARE}:`).toString("base64")}` });

export async function latestMonth(fetchImpl: typeof fetch = fetch): Promise<string> {
  const res = await fetchImpl(`${BASE}/`, { method: "PROPFIND", headers: { ...auth(), depth: "1" }, signal: AbortSignal.timeout(90_000) });
  if (!res.ok) throw new ReceitaError(`A Receita não liberou a lista de arquivos (HTTP ${res.status}).`);
  const months = [...(await res.text()).matchAll(/\/(\d{4}-\d{2})\/</g)].map((m) => m[1]!).sort();
  const last = months.at(-1);
  if (!last) throw new ReceitaError("Não achei nenhum mês publicado na base da Receita.");
  return last;
}

// Baixa em fluxo e, se a conexão cair ou travar, retoma do ponto em que parou.
export async function* download(url: string, fetchImpl: typeof fetch = fetch, retryMs = 5000): AsyncGenerator<Buffer> {
  let received = 0;
  let failures = 0;
  for (;;) {
    const abort = new AbortController();
    let idle: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => abort.abort(), 120_000);
    };
    try {
      arm();
      const res = await fetchImpl(url, { headers: { ...auth(), ...(received ? { range: `bytes=${received}-` } : {}) }, signal: abort.signal });
      if (!res.ok || !res.body || (received && res.status !== 206)) throw new ReceitaError(`A Receita respondeu HTTP ${res.status}.`);
      const expected = Number(res.headers.get("content-length") ?? 0);
      let got = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(idle); // o tempo de processar o trecho não conta como rede parada
        got += chunk.length;
        received += chunk.length;
        failures = 0;
        yield Buffer.from(chunk);
        arm();
      }
      if (expected && got < expected) throw new ReceitaError("Download incompleto.");
      return;
    } catch (e) {
      if (++failures > 6) throw new ReceitaError(`Não consegui baixar ${url.split("/").at(-1)}: ${e instanceof Error ? e.message : "falha de rede"}`);
      await new Promise((r) => setTimeout(r, retryMs * failures));
    } finally {
      clearTimeout(idle);
    }
  }
}

export const receitaFiles = (month: string): OpenFile => (name) => download(`${BASE}/${month}/${name}`);
