// Busca de empresas no Google Maps (Places API, Text Search). Precisa de GOOGLE_PLACES_API_KEY no .env.
// Devolve só o que a API trouxe; telefone vem como o Google publica (muitas empresas só têm fixo).
import type { ProspectInput } from "@/server/prospecting/queue";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type Place = {
  displayName?: { text?: string };
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  websiteUri?: string;
  addressComponents?: { longText?: string; shortText?: string; types?: string[] }[];
};

const FIELDS = ["places.displayName", "places.nationalPhoneNumber", "places.internationalPhoneNumber", "places.websiteUri", "places.addressComponents", "nextPageToken"].join(",");

export class PlacesError extends Error {}

export async function searchPlaces(query: string, apiKey: string, opts: { pages?: number; fetchImpl?: FetchLike } = {}): Promise<ProspectInput[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const out: ProspectInput[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < (opts.pages ?? 3); page++) {
    let res: Response;
    try {
      res = await fetchImpl("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey, "x-goog-fieldmask": FIELDS },
        body: JSON.stringify({ textQuery: query, languageCode: "pt-BR", regionCode: "BR", pageSize: 20, ...(pageToken ? { pageToken } : {}) }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new PlacesError("Sem resposta do Google Maps (rede ou tempo esgotado).");
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new PlacesError(`Google Maps recusou a busca: ${body.error?.message ?? `HTTP ${res.status}`}`.slice(0, 300));
    }
    const json = (await res.json()) as { places?: Place[]; nextPageToken?: string };
    for (const p of json.places ?? []) {
      const comp = (type: string) => p.addressComponents?.find((c) => c.types?.includes(type));
      out.push({
        name: p.displayName?.text ?? "",
        phone: p.internationalPhoneNumber ?? p.nationalPhoneNumber ?? null,
        website: p.websiteUri ?? null,
        city: comp("administrative_area_level_2")?.longText ?? comp("locality")?.longText ?? null,
        uf: comp("administrative_area_level_1")?.shortText ?? null,
        segment: query.slice(0, 120),
      });
    }
    pageToken = json.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}
