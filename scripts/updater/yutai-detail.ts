import { HTTP_TIMEOUT_MS, USER_AGENT } from "./config";
import { DAIWAIR_ORIGIN, decodeHtmlEntities, yutaiDetailApiUrl } from "./yutai";
import type { YutaiStatus } from "../../src/lib/yutai/types";

// 大和IR 株主優待ガイドの銘柄詳細（公開 API /api/v1/public/courtesy/<code> の JSON）のパース。純関数と取得。
// 応答の resData（2026-12 時点）:
//   - businessId: 業種の ID（東証 33 業種。名前は共通マスタ API の mst_business から引く）
//   - courtesyProductList[]: 優待内容（itemName・itemDetail・notes と、株数ごとの productStockList[].stockNum / detail）
//   - corpNotes / benefitPoint: 会社ごとの注記・優待のポイント（無いことが多い）
//   - tdnetList[]: 適時開示（TDnet）の見出し（title）
// 廃止・変更の注記は専用の欄が無いため、優待内容の本文と、「優待」を含む適時開示の見出しから拾う。

/** 共通マスタの API（業種名を引くのに使う）。 */
const DAIWAIR_MASTERS_API = `${DAIWAIR_ORIGIN}/api/v1/public/common/masters`;

export interface YutaiDetail {
  /** 東証 33 業種名 */
  sector: string | null;
  status: YutaiStatus;
  /** 注記（40 字まで）。無ければ null */
  note: string | null;
  /** 優待の開始年（西暦）。取れなければ null */
  since: number | null;
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " "))
    .replace(/[ \t　]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

/** 優待内容の本文で「変更」と書いてあっても優待の変更ではない定型句（交換先・贈呈時期など）。 */
const BOILERPLATE = /(毎年変更|年によって?変更|変更の可能性|変更になる?可能性|今後変更|変更する(?:場合|ことが)|変更させていただく|変更となる場合|変更される場合)[^\n。]*/g;

const ABOLISH = /廃止|終了(?:する|いたし|となり)|取りやめ|取り止め|休止|打ち切/;
const CHANGE = /変更|拡充|縮小|新設|改定|見直し|新たに導入|導入し|制度導入|優待新設|改悪|減額|増額|拡大|一部廃止/;

function snippet(text: string, re: RegExp): string | null {
  const m = re.exec(text);
  if (!m) return null;
  // 一致の前の文頭（。／改行／※）から 40 字まで
  const head = text.slice(0, m.index);
  const start = Math.max(head.lastIndexOf("。"), head.lastIndexOf("\n"), head.lastIndexOf("※"), -1) + 1;
  const s = text.slice(start, m.index + m[0].length + 40).replace(/\s+/g, " ").trim();
  return s.length > 40 ? s.slice(0, 40) : s;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** 業種マスタ（共通マスタ API の mst_business）の応答を「ID → 業種名」にする。形が違えば空。 */
export function parseSectorMaster(json: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const res = isRecord(json) && isRecord(json.resData) ? json.resData : null;
  const results = res && isRecord(res.results) ? res.results : null;
  const rows = results && Array.isArray(results.mst_business) ? results.mst_business : [];
  for (const r of rows) {
    if (!isRecord(r)) continue;
    const id = String(r.id ?? "").trim();
    const name = str(r.name).trim();
    if (id && name) out.set(id, name);
  }
  return out;
}

/** 優待内容の本文（品名・内容・注記・株数ごとの内容）を 1 つの文章にまとめる。 */
function productText(res: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const p of Array.isArray(res.courtesyProductList) ? res.courtesyProductList : []) {
    if (!isRecord(p)) continue;
    lines.push(str(p.itemName), str(p.itemDetail));
    for (const st of Array.isArray(p.productStockList) ? p.productStockList : []) {
      if (isRecord(st)) lines.push(`${str(st.stockNum)} ${str(st.detail)}`);
    }
    lines.push(str(p.notes));
  }
  lines.push(str(res.benefitPoint), str(res.corpNotes));
  return stripTags(lines.filter((l) => l.trim() !== "").join("\n"));
}

/**
 * 銘柄詳細 API の応答から業種・優待の状態・開始年を取る。
 * @param sectors 業種マスタ（ID → 業種名）。無ければ業種は null
 */
export function parseYutaiDetail(json: unknown, sectors: ReadonlyMap<string, string> = new Map()): YutaiDetail {
  const res = isRecord(json) && isRecord(json.resData) ? json.resData : null;
  if (!res) throw new Error("銘柄詳細 API の応答に resData がありません");

  const sector = sectors.get(String(res.businessId ?? "").trim()) ?? null;
  const product = productText(res).replace(BOILERPLATE, "");

  // 適時開示（TDnet）の見出しのうち「優待」を含むもの
  const titles = (Array.isArray(res.tdnetList) ? res.tdnetList : [])
    .map((t) => (isRecord(t) ? str(t.title).trim() : ""))
    .filter((s) => s.includes("優待"));

  const sources = [product, ...titles];
  let status: YutaiStatus = "active";
  let note: string | null = null;
  for (const src of sources) {
    const a = snippet(src, ABOLISH);
    if (a && /優待|制度/.test(a)) {
      status = "abolished";
      note = a;
      break;
    }
  }
  if (status === "active") {
    for (const src of sources) {
      const c = snippet(src, CHANGE);
      if (c && (src === product ? /優待|制度/.test(c) : true)) {
        status = "changed";
        note = c;
        break;
      }
    }
  }

  // 開始年: 「2019年…優待制度を導入／開始」のような記述
  let since: number | null = null;
  const sm = product.match(/(\d{4})年(?:\d{1,2}月)?[^。\n]{0,12}(?:優待(?:制度)?を?(?:導入|開始|新設|創設)|導入|開始)/);
  if (sm) {
    const y = Number(sm[1]);
    if (y >= 1980 && y <= 2100) since = y;
  }

  return { sector, status, note, since };
}

/** 業種マスタ（ID → 業種名）を取る。 */
export async function fetchSectorMaster(): Promise<Map<string, string>> {
  const res = await fetch(DAIWAIR_MASTERS_API, {
    method: "POST",
    headers: { "User-Agent": USER_AGENT, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ masters: [{ table: "mst_business", options: { sort: "id" } }] }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseSectorMaster(await res.json());
}

/** 銘柄詳細を 1 件取る。 */
export async function fetchYutaiDetail(code: string, sectors: ReadonlyMap<string, string>): Promise<YutaiDetail> {
  const res = await fetch(yutaiDetailApiUrl(code), {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseYutaiDetail(await res.json(), sectors);
}
