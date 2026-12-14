import type {
  YutaiBaseline,
  YutaiBaselineYear,
  YutaiCandle,
  YutaiFile,
  YutaiIndexFile,
  YutaiItem,
  YutaiMonth,
  YutaiMonthFile,
  YutaiRights,
  YutaiRightsBaseline,
  YutaiRightsYear,
  YutaiDailyIndicators,
} from "../../src/lib/yutai/types";
import { prevMonthOf, yutaiListUrl } from "../../src/lib/yutai/types";

// 株主優待の先回り買いデータ（public/data/yutai/index.json と <M>.json）の純関数群。
// - 大和IR 株主優待ガイドの一覧（優待検索 API の JSON）のパース
// - Yahoo Finance の月足（chart の quotes）を JST の年月へまとめ直す
// - 権利確定月ごとに「前月の月足」を集計して YutaiFile を組み立てる
// 通信・ファイル入出力は yutai-main.ts 側で行う。

/**
 * 大和IR 株主優待ガイドのサイト。2026-12 に yutai-guide.daiwair.co.jp から移転し、画面は JavaScript で描く形になった
 * （旧 URL は /app 配下へ転送される）。一覧・詳細は画面が使う公開 API（JSON）から取る。
 */
export const DAIWAIR_ORIGIN = "https://shbg.daiwair.co.jp";
/** 優待検索の API。POST で条件を送ると、合う銘柄が 1 回で全件返る（ページ分けは画面側でしている）。 */
export const DAIWAIR_SEARCH_API = `${DAIWAIR_ORIGIN}/api/v1/public/courtesy/search`;

/** 集計に使う年数（直近 10 年。実行年を含まない暦年）。 */
export const YUTAI_YEARS = 10;
/** 「直近 5 年」の年数（実行年を含まない暦年）。 */
export const YUTAI_RECENT_YEARS = 5;

// ---------------------------------------------------------------------------
// 一覧（優待検索 API の JSON）のパース
// ---------------------------------------------------------------------------

/** 一覧 1 行ぶん（月足を付ける前）。 */
export interface YutaiListRow {
  code: string;
  name: string;
  minInvest: number | null;
  rightsMonths: number[];
  detailUrl: string;
}

/** 一覧（権利確定月 1 つぶん）のパース結果。 */
export interface YutaiListResult {
  rows: YutaiListRow[];
  /** API が返した件数（totalCount）。無ければ null */
  totalCount: number | null;
}

/** HTML エンティティをデコードする（数値参照と主要な名前付き参照）。 */
export function decodeHtmlEntities(s: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, body: string) => {
    if (body[0] === "#") {
      const cp = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return named[body] ?? m;
  });
}

/** 「5、11月」→ [5, 11]。「毎月」→ 1〜12。1〜12 以外の数（API の「随時」= 13 など）は捨てる。 */
export function parseRightsMonths(s: string): number[] {
  if (s.includes("毎月")) return Array.from({ length: 12 }, (_, i) => i + 1);
  const months = new Set<number>();
  for (const m of s.matchAll(/\d+/g)) {
    const v = Number(m[0]);
    if (v >= 1 && v <= 12) months.add(v);
  }
  return [...months].sort((a, b) => a - b);
}

/** 社名から「(株)」「（株）」「㈱」を除いて前後の空白を落とす。 */
export function cleanCompanyName(raw: string): string {
  return decodeHtmlEntities(raw)
    .replace(/\(株\)|（株）|㈱/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 銘柄詳細ページ（人が見る画面）の URL。 */
export function yutaiDetailUrl(code: string): string {
  return `${DAIWAIR_ORIGIN}/app/stock/detail/${encodeURIComponent(code)}`;
}

/** 銘柄詳細の API の URL。 */
export function yutaiDetailApiUrl(code: string): string {
  return `${DAIWAIR_ORIGIN}/api/v1/public/courtesy/${encodeURIComponent(code)}`;
}

/** 優待検索 API へ送る条件（権利確定月 M・証券コード順）。 */
export function yutaiSearchBody(month: number): { quotadateMonth: string; sortKey: number } {
  return { quotadateMonth: String(month), sortKey: 0 };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 優待検索 API の応答をパースする（利回り・PER などは使わないので読まない）。
 * 応答の形が違う（success が false・items が配列でない）ときは例外にする。
 * サイトの作りが変わったのに「0 件」として通してしまい、優待データを空で上書きした事故（2026-12-02）を防ぐため。
 */
export function parseYutaiSearchResult(json: unknown): YutaiListResult {
  if (!isRecord(json)) throw new Error("優待検索 API の応答が JSON のオブジェクトではありません");
  const app = isRecord(json.appData) ? json.appData : null;
  if (app && app.success === false) {
    throw new Error(`優待検索 API がエラーを返しました: ${typeof app.message === "string" ? app.message : "（メッセージなし）"}`);
  }
  const res = isRecord(json.resData) ? json.resData : null;
  if (!res || !Array.isArray(res.items)) throw new Error("優待検索 API の応答に resData.items がありません");

  const rows: YutaiListRow[] = [];
  for (const raw of res.items) {
    if (!isRecord(raw)) continue;
    const code = typeof raw.stockCode === "string" ? raw.stockCode.trim() : "";
    if (!/^\w{4,5}$/.test(code)) continue;
    const invest = typeof raw.divMoneyValue === "number" && Number.isFinite(raw.divMoneyValue) ? Math.round(raw.divMoneyValue) : 0;
    const months = Array.isArray(raw.quotadateMonth) ? raw.quotadateMonth.map((m) => String(m)).join("、") : "";
    rows.push({
      code,
      name: cleanCompanyName(typeof raw.jpCorpName === "string" ? raw.jpCorpName : ""),
      minInvest: invest > 0 ? invest : null,
      rightsMonths: parseRightsMonths(months),
      detailUrl: yutaiDetailUrl(code),
    });
  }
  const total = typeof res.totalCount === "number" && Number.isFinite(res.totalCount) ? res.totalCount : null;
  return { rows, totalCount: total };
}

// ---------------------------------------------------------------------------
// 月足
// ---------------------------------------------------------------------------

/** Yahoo chart の quotes 1 本（キャッシュの JSON から読むので date は文字列も許す）。 */
export interface RawMonthlyQuote {
  date: string | Date;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  close?: number | null;
  /** 配当・分割を補正した終値（2026-10-01 に取ったキャッシュには無い） */
  adjclose?: number | null;
}

/** JST の年月にまとめ直した月足 1 本。 */
export interface MonthBar {
  year: number;
  month: number;
  open: number;
  high: number | null;
  low: number | null;
  close: number;
}

const JST_OFFSET_MS = 9 * 3600 * 1000;

/** UTC の時刻を JST にして年・月・日を返す。 */
export function jstParts(d: Date): { year: number; month: number; day: number } {
  const j = new Date(d.getTime() + JST_OFFSET_MS);
  return { year: j.getUTCFullYear(), month: j.getUTCMonth() + 1, day: j.getUTCDate() };
}

/** 年月の通し番号（比較用）。 */
function ymIndex(year: number, month: number): number {
  return year * 12 + (month - 1);
}

function num(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** 補正後の 1 行（時刻つき）。 */
export interface AdjustedRow {
  t: Date;
  open: number;
  high: number | null;
  low: number | null;
  close: number;
}

/**
 * 隣り合う行（前の終値 → 次の始値）がこの倍率の外なら、Yahoo がまだ反映していない株式分割・併合とみなす。
 * 東証の値幅制限では 1 営業日でここまで動かない（ストップ安でも 7 割前後は残る）。
 * 1:1.5 の分割（0.67 倍）は値幅制限の内側と見分けられないので扱わない。
 */
const SPLIT_GAP_LOW = 0.6;
const SPLIT_GAP_HIGH = 1 / SPLIT_GAP_LOW;
/** よくある分割・併合の倍率。比率がこれらに近ければ（対数で ±0.15 以内の最も近いもの）その倍率に寄せる。 */
const SPLIT_RATIOS = [2, 2.5, 3, 4, 5, 10, 20, 25, 50, 100];

/** 隣り合う行の比率（次の始値 / 前の終値）から分割・併合の倍率を推定する。分割らしくなければ null。 */
export function splitFactorOf(ratio: number): number | null {
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  if (ratio >= SPLIT_GAP_LOW && ratio <= SPLIT_GAP_HIGH) return null;
  let best: number | null = null;
  let bestDev = 0.15;
  for (const k of SPLIT_RATIOS) {
    for (const f of [1 / k, k]) {
      const dev = Math.abs(Math.log(ratio / f));
      if (dev <= bestDev) [best, bestDev] = [f, dev];
    }
  }
  return best ?? ratio;
}

/**
 * quotes を時刻順に並べ、分割・配当を補正する。始値か終値が無い行は捨てる。
 * 1. adjclose がある行は adjclose/close の比率で始値・高値・安値・終値を補正する（配当と、Yahoo が反映済みの分割）。
 *    1 本の足の中では比率が同じなので陽線/陰線・騰落率・最大上昇は変わらず、効くのは high12/low12 など足をまたぐ比較。
 *    2026-10-01 に取った scripts/updater/.cache の月足は adjclose を保存していなかったため、この段は補正しない
 *    （キャッシュは同じ暦月の間だけ使い、翌月の実行で adjclose 付きで取り直される）。
 * 2. Yahoo は直近の分割を過去の足へすぐには反映しない（反映前は adjclose も同じ段差を持つので 1. では直らない）。
 *    例: 2026-09 末に権利落ちした 1:4 分割は、09-30 取得の月足が「9 月の足は分割前・当日のライブ行は分割後」になり、
 *    まとめると 9 月が −75% の陰線に見える。前の終値 → 次の始値が値幅制限ではありえない比率なら、
 *    それより前の行をその倍率で補正する（新しい側＝いまの株価に合わせる）。
 */
export function adjustQuotes(quotes: RawMonthlyQuote[]): AdjustedRow[] {
  const rows = quotes
    .map((q) => ({ t: new Date(q.date), q }))
    .filter(({ t, q }) => Number.isFinite(t.getTime()) && num(q.open) !== null && num(q.close) !== null)
    .sort((a, b) => a.t.getTime() - b.t.getTime())
    .map(({ t, q }): AdjustedRow => {
      const close = q.close as number;
      const adj = num(q.adjclose);
      const f = adj !== null && adj > 0 && close > 0 ? adj / close : 1;
      const high = num(q.high);
      const low = num(q.low);
      return {
        t,
        open: (q.open as number) * f,
        high: high === null ? null : high * f,
        low: low === null ? null : low * f,
        close: close * f,
      };
    });
  // 新しい側から見て、分割らしい段差より前の行に倍率を掛けていく
  let factor = 1;
  const out = rows.map((r) => ({ ...r }));
  for (let i = rows.length - 1; i >= 1; i--) {
    const prev = rows[i - 1];
    const split = prev.close > 0 ? splitFactorOf(rows[i].open / prev.close) : null;
    if (split !== null) factor *= split;
    if (factor !== 1) {
      out[i - 1] = {
        t: prev.t,
        open: prev.open * factor,
        close: prev.close * factor,
        high: prev.high === null ? null : prev.high * factor,
        low: prev.low === null ? null : prev.low * factor,
      };
    }
  }
  return out;
}

/**
 * Yahoo の月足 quotes を JST の年月ごとの足にまとめる（古い→新しい）。分割・配当は adjustQuotes で補正する。
 * - 月足の date は「前月末 15:00Z」（= JST の月初）なので、+9 時間してから年月を判定する
 * - 当日のライブ値が別の行で付くことがある（例 "2026-09-30T06:30Z"）。同じ年月の行は
 *   始値=最初の行・終値=最後の行・高値/安値=最大/最小でひとつにまとめる
 * - 始値か終値が無い行は捨てる
 */
export function toMonthBars(quotes: RawMonthlyQuote[]): MonthBar[] {
  const out: MonthBar[] = [];
  for (const { t, open, high, low, close } of adjustQuotes(quotes)) {
    const { year, month } = jstParts(t);
    const last = out[out.length - 1];
    if (last && last.year === year && last.month === month) {
      last.close = close;
      if (high !== null) last.high = last.high === null ? high : Math.max(last.high, high);
      if (low !== null) last.low = last.low === null ? low : Math.min(last.low, low);
      continue;
    }
    out.push({ year, month, open, high, low, close });
  }
  return out;
}

/**
 * 月足のキャッシュ（scratch など、取得日の分からないもの）が「実行日の前月まで揃っている」か。
 * 最後の行の時刻が前月の最終平日 15:00（JST、大引け後）以降なら揃っているとみなす。
 * （前月の途中で取ったキャッシュは前月の足が未完結なので使わない）
 */
export function coversPreviousMonth(quotes: RawMonthlyQuote[], now: Date): boolean {
  const times = quotes.map((q) => new Date(q.date).getTime()).filter((t) => Number.isFinite(t));
  if (times.length === 0) return false;
  const lastT = Math.max(...times);
  const { year, month } = jstParts(now);
  // 前月の最終平日（土日だけ見る。祝日は考えない＝安全側で取り直しになる）
  const lastDay = new Date(Date.UTC(year, month - 1, 0)); // 前月末日（UTC の日付として扱う）
  while (lastDay.getUTCDay() === 0 || lastDay.getUTCDay() === 6) lastDay.setUTCDate(lastDay.getUTCDate() - 1);
  const lastWeekdayCloseJst = lastDay.getTime() + 15 * 3600 * 1000 - JST_OFFSET_MS;
  return lastT >= lastWeekdayCloseJst;
}

// ---------------------------------------------------------------------------
// 集計
// ---------------------------------------------------------------------------

/** 前月の月足の集計結果（YutaiItem の月足まわりの項目）。 */
export type YutaiStats = Pick<
  YutaiItem,
  "candles" | "up10" | "n10" | "up5" | "n5" | "avgRet10" | "avgHighRet10" | "price" | "high12" | "low12"
>;

function round(v: number, digits: number): number {
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

/** 集計に使う暦年の範囲（実行年を含まない）。2026 年なら 10 年 = 2016〜25、5 年 = 2021〜25。 */
export function yutaiYearRange(now: Date, years: number): { from: number; to: number } {
  const { year } = jstParts(now);
  return { from: year - years, to: year - 1 };
}

/**
 * 月足から「前月 prevMonth」の集計を作る。
 * - 10 年・5 年は暦年で揃える（実行年の足は、完結していても含めない。権利確定月によって
 *   「直近 5 年」の範囲がずれないようにするため）
 * - price は最新の足（未完結の当月を含む）の終値、high12・low12 は完結した月足の直近 12 本
 */
export function summarizePrevMonth(bars: MonthBar[], prevMonth: number, now: Date): YutaiStats {
  const { year: ny, month: nm } = jstParts(now);
  const nowIdx = ymIndex(ny, nm);
  const r10 = yutaiYearRange(now, YUTAI_YEARS);
  const r5 = yutaiYearRange(now, YUTAI_RECENT_YEARS);
  const last10 = bars.filter((b) => b.month === prevMonth && b.year >= r10.from && b.year <= r10.to);
  const last5 = last10.filter((b) => b.year >= r5.from);
  const isUp = (b: MonthBar) => b.close > b.open;
  const candles: YutaiCandle[] = last10.map((b) => ({
    year: b.year,
    open: round(b.open, 1),
    close: round(b.close, 1),
    high: b.high === null ? null : round(b.high, 1),
    low: b.low === null ? null : round(b.low, 1),
  }));
  const rets = last10.filter((b) => b.open > 0).map((b) => b.close / b.open - 1);
  const avgRet10 = rets.length > 0 ? round(rets.reduce((a, b) => a + b, 0) / rets.length, 4) : null;
  // 前月中の高値まで届いた幅（高値/始値 − 1）の平均。高値が無い足は除く
  const highRets = last10
    .filter((b) => b.open > 0 && b.high !== null)
    .map((b) => (b.high as number) / b.open - 1);
  const avgHighRet10 =
    highRets.length > 0 ? round(highRets.reduce((a, b) => a + b, 0) / highRets.length, 4) : null;

  const lastBar = bars[bars.length - 1];
  const recent12 = bars.filter((b) => ymIndex(b.year, b.month) < nowIdx).slice(-12);
  const highs = recent12.map((b) => b.high).filter((v): v is number => v !== null);
  const lows = recent12.map((b) => b.low).filter((v): v is number => v !== null);

  return {
    candles,
    up10: last10.filter(isUp).length,
    n10: last10.length,
    up5: last5.filter(isUp).length,
    n5: last5.length,
    avgRet10,
    avgHighRet10,
    price: lastBar ? round(lastBar.close, 1) : null,
    high12: highs.length > 0 ? round(Math.max(...highs), 1) : null,
    low12: lows.length > 0 ? round(Math.min(...lows), 1) : null,
  };
}

/**
 * ファイル内の並び（差分を読みやすくするための既定の順）: 10 年の陽線割合（up10/n10）降順 → avgRet10 降順 → コード昇順。
 * 画面の順位（総合評価・指標別）はブラウザ側の src/lib/picks/yutai.ts で付け直すので、ここでは決めない。
 */
export function compareYutaiItems(a: YutaiItem, b: YutaiItem): number {
  const ra = a.n10 > 0 ? a.up10 / a.n10 : -1;
  const rb = b.n10 > 0 ? b.up10 / b.n10 : -1;
  if (rb !== ra) return rb - ra;
  const aa = a.avgRet10 ?? -Infinity;
  const ab = b.avgRet10 ?? -Infinity;
  if (ab !== aa) return ab - aa;
  return a.code.localeCompare(b.code);
}

function mean(xs: number[]): number | null {
  return xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function round4(v: number | null): number | null {
  return v === null ? null : round(v, 4);
}

/**
 * 月のベースライン（地合い）。items（前月の月足が取れた銘柄）の candles を、
 * 年ごと（直近 10 年の暦年）と 10 年全体でまとめる。全体は銘柄×年の全足を 1 本ずつ同じ重みで数える。
 */
export function computeYutaiBaseline(items: Pick<YutaiItem, "candles">[], now: Date): YutaiBaseline {
  const { from, to } = yutaiYearRange(now, YUTAI_YEARS);
  const stat = (cs: YutaiCandle[]) => {
    const valid = cs.filter((c) => c.open > 0);
    const highs = valid.filter((c) => c.high !== null).map((c) => (c.high as number) / c.open - 1);
    return {
      n: valid.length,
      winRate: round4(valid.length > 0 ? valid.filter((c) => c.close > c.open).length / valid.length : null),
      avgRet: round4(mean(valid.map((c) => c.close / c.open - 1))),
      avgHighRet: round4(mean(highs)),
    };
  };
  const all = items.flatMap((it) => it.candles.filter((c) => c.year >= from && c.year <= to));
  const years: YutaiBaselineYear[] = [];
  for (let y = from; y <= to; y++) years.push({ year: y, ...stat(all.filter((c) => c.year === y)) });
  const total = stat(all);
  return {
    n: items.filter((it) => it.candles.some((c) => c.year >= from && c.year <= to)).length,
    winRate10: total.winRate,
    avgRet10: total.avgRet,
    avgHighRet10: total.avgHighRet,
    years,
  };
}

/** 権利確定月 1 つぶんの一覧（取得結果）。 */
export interface YutaiMonthList {
  month: number;
  rows: YutaiListRow[];
}

/** JST の今日（YYYY-MM-DD）。 */
export function jstDateIso(now: Date): string {
  return new Date(now.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 日足ベースの集計（yutai-daily.ts）を渡すための入れ物。キーは rightsKey(month, code)。 */
export interface YutaiRightsInput {
  byKey: Map<string, YutaiRights | null>;
  baseline: (items: YutaiItem[], now: Date) => YutaiRightsBaseline | null;
  /** 銘柄コード → 日足から作った現在値まわりの指標（price/high12/low12 は月足より優先して上書きする） */
  indicatorsByCode?: Map<string, YutaiDailyIndicators>;
}

/** 日足ベースの集計のキー（権利確定月と銘柄コード）。 */
export function rightsKey(month: number, code: string): string {
  return `${month}:${code}`;
}

/**
 * 一覧と月足から YutaiFile を組み立てる。月ごとにベースライン（地合い）も付ける。
 * 直近 10 年に前月の月足が 1 本も無い銘柄（上場が浅い・月足が取れない）は items に入れない（listedCount には数える）。
 * rights を渡すと、日足ベース（権利付最終日まで）の成績を items[].rights と baseline.rights に付ける。
 */
export function buildYutaiFile(
  lists: YutaiMonthList[],
  barsByCode: Map<string, MonthBar[]>,
  now: Date,
  rights?: YutaiRightsInput,
): YutaiFile {
  const months: Record<string, YutaiMonth> = {};
  for (const { month, rows } of [...lists].sort((a, b) => a.month - b.month)) {
    const prevMonth = prevMonthOf(month);
    const items: YutaiItem[] = [];
    for (const row of rows) {
      const bars = barsByCode.get(row.code);
      if (!bars || bars.length === 0) continue;
      const stats = summarizePrevMonth(bars, prevMonth, now);
      if (stats.n10 === 0) continue;
      const item: YutaiItem = { ...row, ...stats };
      const ind = rights?.indicatorsByCode?.get(row.code);
      if (ind) {
        // 日足優先。price だけ日足、高安は日足が足りなければ月足のまま
        item.price = ind.price ?? item.price;
        item.high12 = ind.high12 ?? item.high12;
        item.low12 = ind.low12 ?? item.low12;
        item.ma25 = ind.ma25;
        item.ma75 = ind.ma75;
        item.low1m = ind.low1m;
        item.ret1m = ind.ret1m;
        item.priceAsOf = ind.priceAsOf;
      }
      if (rights) item.rights = rights.byKey.get(rightsKey(month, row.code)) ?? null;
      items.push(item);
    }
    items.sort(compareYutaiItems);
    const baseline = computeYutaiBaseline(items, now);
    if (rights) baseline.rights = rights.baseline(items, now);
    months[String(month)] = {
      month,
      prevMonth,
      listUrl: yutaiListUrl(month),
      listedCount: rows.length,
      items,
      baseline,
    };
  }
  return { generatedAt: now.toISOString(), asOf: jstDateIso(now), months };
}

/** 一覧の行を銘柄コードで重複排除する（同じ月に 2 回載っていたら最初の行）。 */
export function uniqueRows(rows: YutaiListRow[]): YutaiListRow[] {
  const seen = new Set<string>();
  return rows.filter((r) => (seen.has(r.code) ? false : (seen.add(r.code), true)));
}

// ---------------------------------------------------------------------------
// 配信用の分割ファイル（public/data/yutai/index.json と <M>.json）
// ---------------------------------------------------------------------------

/** 全体（YutaiFile）を索引と月別ファイルに分ける。 */
export function splitYutaiFile(file: YutaiFile): {
  index: YutaiIndexFile;
  months: YutaiMonthFile[];
} {
  const months = Object.values(file.months)
    .sort((a, b) => a.month - b.month)
    .map((m): YutaiMonthFile => ({ asOf: file.asOf, generatedAt: file.generatedAt, ...m }));
  const index: YutaiIndexFile = {
    generatedAt: file.generatedAt,
    asOf: file.asOf,
    months: Object.fromEntries(
      months.map((m) => [String(m.month), { listedCount: m.listedCount, itemCount: m.items.length }]),
    ),
  };
  return { index, months };
}

/** ファイル上の日足の年ごとの成績: [年, ret, maxHighRet, hit10 (1/0), posAtBuy, aboveMa75 (1/0/null), maxDrawRet]。 */
export type PackedRightsYear =
  | [number, number, number, 0 | 1]
  | [number, number, number, 0 | 1, number | null, 0 | 1 | null, number | null];

/**
 * 日足の年ごとの成績を配列に詰める。{year, ret, hit10, maxHighRet} のままだと 3 月のファイルが
 * 1.3MB ほどになるため（銘柄×10 年）。読み込み側（src/lib/yutai/file.ts）は両方の形を読む。
 */
export function packRightsYears(years: YutaiRightsYear[]): PackedRightsYear[] {
  // 末尾の null は省く（新項目が取れない年は従来の 4 要素のまま。読み込み側は足りない要素を null にする）
  const trimmed = (a: PackedRightsYear): PackedRightsYear => {
    const out = [...a];
    while (out.length > 4 && out[out.length - 1] === null) out.pop();
    return out as PackedRightsYear;
  };
  return years.map((y) => trimmed([
    y.year,
    y.ret,
    y.maxHighRet,
    y.hit10 ? 1 : 0,
    y.posAtBuy ?? null,
    y.aboveMa75 === null || y.aboveMa75 === undefined ? null : y.aboveMa75 ? 1 : 0,
    y.maxDrawRet ?? null,
  ]));
}

/** 外部ソース由来の項目（yutai-external.ts）。取れていない（null）ものと、既定値の yutaiStatus: "active" は書かない。 */
const EXTERNAL_KEYS = [
  "sector", "yutaiNote", "yutaiSince", "nextEarningsDate", "earningsSource",
  "profitTrend", "profitAsOf", "profitChange", "profitBasis",
] as const;

function stripEmptyExternal(it: YutaiItem): YutaiItem {
  const out: YutaiItem = { ...it };
  for (const k of EXTERNAL_KEYS) if (out[k] === null || out[k] === undefined) delete out[k];
  if (out.yutaiStatus === "active" || out.yutaiStatus === undefined) delete out.yutaiStatus;
  return out;
}

/**
 * 月別ファイルの文字列にする。2 スペース整形だと全体で 4.5MB ほどになるため、
 * 外側は 2 スペース整形のまま、銘柄 1 件（items の要素）だけ 1 行に詰める（差分は「銘柄 1 件 = 1 行」で読める）。
 * 日足の年ごとの成績（rights.years）は packRightsYears の配列で書く。
 */
export function serializeYutaiMonthFile(file: YutaiMonthFile): string {
  const { items: rawItems, ...head } = file;
  const items = rawItems.map((it) => {
    const slim = stripEmptyExternal(it);
    return slim.rights ? { ...slim, rights: { ...slim.rights, years: packRightsYears(slim.rights.years) } } : slim;
  });
  const headText = JSON.stringify(head, null, 2);
  // 末尾の "}" の手前に items を足す
  const body = headText.slice(0, headText.lastIndexOf("}")).trimEnd();
  const itemsText =
    items.length === 0
      ? `  "items": []`
      : `  "items": [\n${items.map((it) => `    ${JSON.stringify(it)}`).join(",\n")}\n  ]`;
  return `${body},\n${itemsText}\n}\n`;
}

/** 索引ファイルの文字列（2 スペース整形）。 */
export function serializeYutaiIndexFile(file: YutaiIndexFile): string {
  return JSON.stringify(file, null, 2) + "\n";
}

/**
 * 既存ファイルの中身（文字列）と新しい中身が generatedAt 以外同じか。
 * 同じなら書かない（毎晩の無駄な差分を出さないため）。既存が読めない・壊れていれば false。
 */
export function sameExceptGeneratedAt<T extends { generatedAt: string }>(currentText: string | null, next: T): boolean {
  if (currentText === null) return false;
  try {
    const cur = JSON.parse(currentText) as { generatedAt?: string };
    return JSON.stringify({ ...cur, generatedAt: "" }) === JSON.stringify({ ...next, generatedAt: "" });
  } catch {
    return false;
  }
}
