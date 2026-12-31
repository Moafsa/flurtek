// Modelos de WhatsApp (templates da Meta) que o agente usa fora da janela de 24 h.
// Os textos abaixo são os mesmos enviados para aprovação no ConextBot: mudar aqui sem recadastrar lá
// faz o envio ser recusado. {{n}} são as variáveis, na ordem.

export const TEMPLATE_LANGUAGE = "pt_BR";

export const TEMPLATES = {
  primeiro_contato_site: "Olá, {{1}}! Aqui é a Flurtek. Recebemos o seu pedido pelo site e já estamos cuidando dele. Para preparar a cotação, pode confirmar o volume mensal e a cidade de entrega?",
  followup_cotacao_1: "Olá! Passando para saber se a cotação que preparamos ajudou. Posso ajustar o volume ou o prazo de entrega para você?",
  followup_cotacao_2: "Olá! Ainda posso ajudar com a sua cotação. Se quiser, envio a ficha técnica do produto e tiro qualquer dúvida.",
  followup_cotacao_3: "Olá! Esta é a minha última mensagem sobre a cotação, para não incomodar. Se precisar de água desmineralizada ou aditivo para radiador, é só chamar.",
  lembrete_recompra: "Olá! Pelo seu ritmo de consumo, está chegando a hora de repor {{1}}. Quer que eu prepare uma cotação?",
  lembrete_cobranca: "Olá! Aqui é a Flurtek. Identificamos que a cobrança de {{1}} do seu pedido de {{2}} está em aberto. Se já pagou, desconsidere.\n\nPara pagar, use este link: {{3}}\n\nEm caso de dúvida, responda esta mensagem.",
  prospeccao_primeiro_contato: "Olá! Aqui é a Flurtek, fabricante de água desmineralizada e aditivo para radiador em Caxias do Sul (RS). Atendemos empresas com entrega programada. Posso enviar uma cotação para a empresa {{1}} ainda esta semana?",
  prospeccao_catalogo: "Oiii! Aqui é a Luah, da Flurtek.\nVocês usam água desmineralizada aí?",
  dono_resumo_diario: "Bom dia, {{1}}! O resumo diário da Flurtek está pronto. Responda esta mensagem para receber o relatório completo.",
  dono_precisa_de_pessoa: "Atenção, {{1}}: o lead {{2}} precisa de uma pessoa da equipe. Responda esta mensagem para ver o motivo e decidir.",
  dono_aviso_financeiro: "Olá, {{1}}! Há uma novidade financeira na Flurtek, como pagamento recebido, estorno ou cobrança vencida. Responda esta mensagem para ver os detalhes.",
  dono_cliente_respondeu: "Olá, {{1}}! O lead {{2}} respondeu à sua mensagem. Responda esta mensagem para ver a conversa.",
} as const;

// Folder que vai anexado quando o modelo foi cadastrado na Meta com cabeçalho de documento.
export const FOLDER_FILE = "Flurtek-agua-desmineralizada.pdf";
export const folderUrl = () => `${(process.env.SITE_URL || "https://flurtek.com.br").replace(/\/$/, "")}/site/folder-flurtek.pdf`;

export type TemplateName = keyof typeof TEMPLATES;
export type TemplateUse = { name: TemplateName; params: string[] };

const countParams = (text: string) => new Set(text.match(/\{\{\d+\}\}/g) ?? []).size;

export function isTemplateName(name: unknown): name is TemplateName {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(TEMPLATES, name);
}

// A Meta recusa variáveis com quebra de linha, tabulação ou muitos espaços seguidos.
export function cleanParam(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 1000);
}

export function renderTemplate(name: TemplateName, params: string[]): string {
  return TEMPLATES[name].replace(/\{\{(\d+)\}\}/g, (_, n: string) => cleanParam(params[Number(n) - 1] ?? ""));
}

// Compara o texto aprovado por uma pessoa com o que o modelo vai mostrar ao cliente.
export const sameText = (a: string, b: string) => cleanParam(a) === cleanParam(b);

// Lê o modelo guardado em AgentAction.output. Devolve null se faltar, não existir ou tiver variáveis a menos.
export function templateOf(output: unknown): TemplateUse | null {
  const t = (output as { template?: { name?: unknown; params?: unknown } } | null)?.template;
  if (!t || !isTemplateName(t.name) || !Array.isArray(t.params) || !t.params.every((p) => typeof p === "string")) return null;
  if ((t.params as string[]).length < countParams(TEMPLATES[t.name])) return null;
  return { name: t.name, params: t.params as string[] };
}
