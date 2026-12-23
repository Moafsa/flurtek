// Importador da base de CNPJ da Receita: leitura do zip em fluxo, filtro por cidade e ramo, e o pedido em segundo plano.
import { crc32, deflateRawSync } from "node:zlib";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { ReceitaError, collectReceita, companyName, download, latestMonth, mobileFromReceita, readZipLines, type ReceitaFilter } from "@/server/prospecting/receita";
import { RECEITA_JOB_KEY, getReceitaJob, requestReceitaImport, runPendingReceitaImport } from "@/server/prospecting/receita-job";

// Um zip mínimo como o da Receita: cabeçalho local, dados em deflate e o diretório no fim.
function zip(lines: string[]): Buffer {
  const data = Buffer.from(lines.join("\n") + "\n", "latin1");
  const body = deflateRawSync(data);
  const name = Buffer.from("K3241.CSV");
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0);
  head.writeUInt16LE(8, 8);
  head.writeUInt32LE(crc32(data), 14);
  head.writeUInt32LE(body.length, 18);
  head.writeUInt32LE(data.length, 22);
  head.writeUInt16LE(name.length, 26);
  return Buffer.concat([head, name, body, Buffer.from("PK\u0001\u0002diretorio-central-do-zip")]);
}
async function* chunks(buf: Buffer, size = 7) {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
}
const row = (values: string[]) => values.map((v) => `"${v}"`).join(";");
function est(o: { basic: string; trade?: string; status?: string; cnae?: string; uf?: string; city?: string; ddd?: string; phone?: string }) {
  const f = Array<string>(30).fill("");
  f[0] = o.basic;
  f[1] = "0001";
  f[2] = "91";
  f[4] = o.trade ?? "";
  f[5] = o.status ?? "02";
  f[11] = o.cnae ?? "2539001";
  f[19] = o.uf ?? "RS";
  f[20] = o.city ?? "8599";
  f[21] = o.ddd ?? "54";
  f[22] = o.phone ?? "";
  return row(f);
}

const files: Record<string, string[]> = {
  "Municipios.zip": [row(["8599", "CAXIAS DO SUL"]), row(["8655", "FARROUPILHA"]), row(["0001", "SAO JOSE"])],
  "Estabelecimentos0.zip": [
    est({ basic: "11111111", trade: "ZZ METAL SUL", phone: "91110001" }), // formato antigo: ganha o 9
    est({ basic: "22222222", phone: "999110002", city: "8655" }),
    est({ basic: "33333333", phone: "32220003" }), // fixo
    est({ basic: "44444444", phone: "999110004", status: "08" }), // baixada
    est({ basic: "55555555", phone: "999110005", cnae: "4711302" }), // outro ramo
    est({ basic: "66666666", phone: "999110006", uf: "SC" }),
  ],
  "Estabelecimentos1.zip": [
    est({ basic: "77777777", phone: "999110007" }), // MEI
    // telefone de contador: três empresas, uma delas fora do ramo
    est({ basic: "88888888", phone: "999110008" }),
    est({ basic: "88888889", phone: "999110008" }),
    est({ basic: "88888890", phone: "999110008", cnae: "4711302" }),
  ],
  "Empresas0.zip": [row(["11111111", "ZZ METALURGICA SUL LTDA", "2062"]), row(["22222222", "ZZ PECAS DA SERRA LTDA - ME", "2062"])],
  "Empresas1.zip": [row(["77777777", "ZZ JOAO DA SILVA 12345678900", "2135"])],
};
const open = (name: string) => chunks(zip(files[name] ?? []));
const filter: ReceitaFilter = { cities: ["Caxias do Sul", "Farroupilha"], uf: "RS", cnaes: ["25"], includeIndividual: false };

async function cleanup() {
  await db.prospect.deleteMany({ where: { name: { startsWith: "Zz " } } });
  await db.setting.deleteMany({ where: { key: RECEITA_JOB_KEY } });
}
beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

describe("leitura dos arquivos", () => {
  it("descompacta em pedaços e ignora o diretório no fim do zip", async () => {
    const lines: string[] = [];
    const many = Array.from({ length: 20_000 }, (_, i) => `"linha ${i} ção"`);
    await readZipLines(chunks(zip(many), 911), (l) => lines.push(l));
    expect(lines).toEqual(many);
  });

  it("arquivo cortado ou que não é zip dá erro", async () => {
    const whole = zip(Array.from({ length: 5000 }, (_, i) => `linha ${i}`));
    await expect(readZipLines(chunks(whole.subarray(0, 2000), 100), () => {})).rejects.toThrow();
    await expect(readZipLines(chunks(Buffer.from("<html>erro</html>".repeat(5))), () => {})).rejects.toThrow(ReceitaError);
  });

  it("celular e nome", () => {
    expect(mobileFromReceita("54", "91110001")).toBe("5554991110001");
    expect(mobileFromReceita("054", "999110002")).toBe("5554999110002");
    expect(mobileFromReceita("54", "32220003")).toBeNull();
    expect(mobileFromReceita("", "999110002")).toBeNull();
    expect(companyName("", "METALURGICA SAO JOSE LTDA - ME")).toBe("Metalurgica Sao Jose");
    expect(companyName("", "12.345.678 MARIA DOS SANTOS 12345678900")).toBe("Maria dos Santos");
    expect(companyName("CASA DA SOLDA", "X LTDA")).toBe("Casa da Solda");
  });

  it("retoma o download do ponto em que caiu", async () => {
    const ranges: (string | undefined)[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const range = (init!.headers as Record<string, string>).range;
      ranges.push(range);
      let sent = false;
      const body = new ReadableStream({
        pull(c) {
          if (range) {
            c.enqueue(new TextEncoder().encode("def"));
            c.close();
          } else if (!sent) {
            sent = true;
            c.enqueue(new TextEncoder().encode("abc"));
          } else c.error(new Error("conexão caiu"));
        },
      });
      return new Response(body, { status: range ? 206 : 200 });
    }) as unknown as typeof fetch;
    let out = "";
    for await (const c of download("https://exemplo/x.zip", fetchImpl, 1)) out += c.toString();
    expect(out).toBe("abcdef");
    expect(ranges).toEqual([undefined, "bytes=3-"]);
  });

  it("acha o mês mais recente", async () => {
    const xml = "<d:href>/public.php/webdav/2026-11/</d:href><d:href>/public.php/webdav/2026-12/</d:href><d:href>/public.php/webdav/2026-02/</d:href>";
    expect(await latestMonth((async () => new Response(xml, { status: 207 })) as unknown as typeof fetch)).toBe("2026-12");
  });
});

describe("filtro da base", () => {
  it("fica só com empresa ativa, do ramo, da cidade, com celular próprio", async () => {
    const { rows, stats } = await collectReceita(filter, open);
    expect(rows.map((r) => [r.name, r.phone, r.city, r.cnpj])).toEqual([
      ["Zz Metal Sul", "5554991110001", "Caxias do Sul", "11111111000191"],
      ["Zz Pecas da Serra", "5554999110002", "Farroupilha", "22222222000191"],
    ]);
    expect(stats).toEqual({ matched: 5, sharedPhone: 2, individual: 1 });
  });

  it("MEI entra quando pedido", async () => {
    const { rows } = await collectReceita({ ...filter, includeIndividual: true }, open);
    expect(rows.map((r) => r.name)).toContain("Zz Joao da Silva");
  });

  it("cidade escrita errada é avisada", async () => {
    await expect(collectReceita({ ...filter, cities: ["Caxias do Sol"] }, open)).rejects.toThrow("Caxias do Sol");
  });
});

describe("pedido em segundo plano", () => {
  it("registra, importa para a fila e não aceita dois ao mesmo tempo", async () => {
    const admin = await db.user.findUniqueOrThrow({ where: { email: "admin@flurtek.local" } });
    expect(await requestReceitaImport(filter, admin.id)).toBe(true);
    expect(await requestReceitaImport(filter, admin.id)).toBe(false);
    expect(await runPendingReceitaImport({ month: "2026-12", open })).toBe(true);
    const job = await getReceitaJob();
    expect(job).toMatchObject({ status: "concluida", month: "2026-12", result: { added: 2, sharedPhone: 2, individual: 1 } });
    expect(await db.prospect.count({ where: { source: "receita", name: { startsWith: "Zz " } } })).toBe(2);
    expect(await runPendingReceitaImport({ month: "2026-12", open })).toBe(false);
  });

  it("falha vira aviso no painel", async () => {
    const admin = await db.user.findUniqueOrThrow({ where: { email: "admin@flurtek.local" } });
    await requestReceitaImport({ ...filter, cities: ["Nenhuma"] }, admin.id);
    await runPendingReceitaImport({ month: "2026-12", open });
    expect(await getReceitaJob()).toMatchObject({ status: "erro", error: expect.stringContaining("Nenhuma") });
  });
});
