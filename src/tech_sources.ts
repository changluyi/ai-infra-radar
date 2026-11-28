import { fetchSource, stripHtml } from "./rss";
import type { Source } from "./sources";

export interface TechEntry {
  title: string;
  url: string;
  detail: string;
  source: string;
  discussionUrl?: string;
  rank?: number;
}

export interface TechSources {
  news: TechEntry[];
  science: TechEntry[];
  hn: TechEntry[];
  trending: TechEntry[];
  failed: string[];
  succeeded: number;
}

type TimedEntry = TechEntry & { published: number };
type Section = "news" | "science" | "hn" | "trending";

const TECH_FEEDS: Source[] = [
  { name: "BBC 科技", url: "https://feeds.bbci.co.uk/news/technology/rss.xml" },
  { name: "Ars Technica", url: "https://arstechnica.com/feed/" },
  { name: "Google AI", url: "https://blog.google/innovation-and-ai/rss/", firstParty: true },
  { name: "OpenAI", url: "https://openai.com/news/rss.xml", firstParty: true },
  { name: "NVIDIA Developer", url: "https://developer.nvidia.com/blog/feed/", firstParty: true },
  { name: "CNCF", url: "https://www.cncf.io/feed/", firstParty: true },
];
const HN_API = "https://hacker-news.firebaseio.com/v0";
const TRENDING_URL = "https://github.com/trending";
const TRENDING_SOURCE = "GitHub Trending";
const ARXIV_SOURCE = "arXiv";
const ARXIV_QUERY = '((cat:math.* AND (abs:"Lean theorem prover" OR abs:"large language model"))' +
  ' OR ((cat:gr-qc OR cat:hep-th OR cat:astro-ph.CO) AND (abs:"large language model" OR abs:"machine learning")))';

function httpsLink(value: unknown, base?: string): string {
  if (typeof value !== "string" || !value || /\s/.test(value)) return "";
  try {
    const url = new URL(value, base);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

async function fetchPublic(url: string, accept: string): Promise<Response> {
  const response = await fetch(url, {
    headers: { "User-Agent": "ai-infra-radar/1.0", Accept: accept },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function collectFeed(src: Source, from: number, to: number, limit: number): Promise<TimedEntry[]> {
  const items = await fetchSource(src);
  if (src.name !== ARXIV_SOURCE && !items.length) throw new Error("Feed contained no readable items");
  if (src.name === ARXIV_SOURCE && items.some((item) => item.link.includes("/api/errors"))) throw new Error("arXiv rejected the query");

  const rows: TimedEntry[] = [];
  for (const item of items) {
    if (item.published < from || item.published >= to) continue;
    const link = src.name === ARXIV_SOURCE ? item.link.replace(/^http:\/\/arxiv\.org\//, "https://arxiv.org/") : item.link;
    const url = httpsLink(link, src.url);
    if (!url || (src.name === "Ars Technica" && new URL(url).pathname.startsWith("/shopping/"))) continue;
    if (src.name === ARXIV_SOURCE && !url.startsWith("https://arxiv.org/abs/")) continue;
    rows.push({ title: item.title.slice(0, 230), url, detail: item.snippet, source: src.name, published: item.published });
  }
  return rows.sort((a, b) => b.published - a.published).slice(0, limit);
}

async function collectScience(from: number, to: number): Promise<TechEntry[]> {
  const toArxivTime = (stamp: number) => new Date(stamp).toISOString().slice(0, 16).replace(/[-T:]/g, "");
  const params = new URLSearchParams({
    search_query: `${ARXIV_QUERY} AND submittedDate:[${toArxivTime(from)} TO ${toArxivTime(to)}]`,
    sortBy: "submittedDate",
    sortOrder: "descending",
    max_results: "18",
  });
  const entries = await collectFeed({ name: ARXIV_SOURCE, url: `https://export.arxiv.org/api/query?${params}`, firstParty: true }, from, to, 4);
  return entries.map(({ published, ...entry }) => entry);
}

type HnItem = { title?: string; url?: string; deleted?: boolean; dead?: boolean };

async function collectHackerNews(): Promise<TechEntry[]> {
  const response = await fetchPublic(`${HN_API}/topstories.json`, "application/json");
  const ids = await response.json() as number[];
  if (!Array.isArray(ids) || !ids.length) throw new Error("Hacker News returned no ranked items");
  const items = await Promise.allSettled(ids.slice(0, 10).map(async (id, index): Promise<TechEntry> => {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid Hacker News item id");
    const response = await fetchPublic(`${HN_API}/item/${id}.json`, "application/json");
    const item = await response.json() as HnItem | null;
    if (!item || item.deleted || item.dead || typeof item.title !== "string") throw new Error("Unreadable Hacker News item");
    const title = stripHtml(item.title).slice(0, 230);
    if (!title) throw new Error("Hacker News item contained no title");
    const discussionUrl = `https://news.ycombinator.com/item?id=${id}`;
    return { title, url: httpsLink(item.url) || discussionUrl, discussionUrl, detail: "", source: "Hacker News", rank: index + 1 };
  }));
  const entries = items.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
  if (!entries.length) throw new Error("Hacker News item requests failed");
  return entries;
}

async function readTrending(url: string): Promise<TechEntry[]> {
  const response = await fetchPublic(url, "text/html");
  const html = await response.text();
  const cards = html.matchAll(/<article\b[^>]*\bclass=["'][^"']*\bBox-row\b[^"']*["'][^>]*>([\s\S]*?)<\/article\s*>/gi);
  const entries: TechEntry[] = [];
  for (const [, card] of cards) {
    const heading = card.match(/<h2\b[^>]*>([\s\S]*?)<\/h2\s*>/i)?.[1];
    const path = heading?.match(/href=["']\s*(\/[a-z\d_.-]+\/[a-z\d_.-]+)\/?\s*["']/i)?.[1];
    if (!path || entries.some((entry) => entry.url.toLowerCase() === `https://github.com${path.toLowerCase()}`)) continue;
    const description = card.match(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/i)?.[1] ?? "";
    entries.push({
      title: path.slice(1), url: `https://github.com${path}`, detail: stripHtml(description).slice(0, 400),
      source: TRENDING_SOURCE, rank: entries.length + 1,
    });
    if (entries.length === 5) break;
  }
  if (!entries.length) throw new Error("GitHub Trending contained no repository cards");
  return entries;
}

async function collectTrending(): Promise<TechEntry[]> {
  try {
    return await readTrending(`${TRENDING_URL}?since=daily`);
  } catch {
    return readTrending(TRENDING_URL);
  }
}

export async function collectTechSources(from: number, to: number): Promise<TechSources> {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new RangeError("Invalid collection window");
  const requests: Array<[Section, string, Promise<TechEntry[]>]> = TECH_FEEDS.map((feed) => ["news", feed.name, collectFeed(feed, from, to, 5)]);
  requests.push(
    ["science", ARXIV_SOURCE, collectScience(from, to)],
    ["hn", "Hacker News 首页", collectHackerNews()],
    ["trending", TRENDING_SOURCE, collectTrending()],
  );
  const results = await Promise.allSettled(requests.map(([, , request]) => request));
  const output: TechSources = { news: [], science: [], hn: [], trending: [], failed: [], succeeded: 0 };
  const news: TimedEntry[] = [];
  results.forEach((result, index) => {
    const [section, source] = requests[index];
    if (result.status === "rejected") {
      output.failed.push(source);
      return;
    }
    output.succeeded++;
    if (section === "hn" && result.value.length < 10) output.failed.push(`${source}（部分条目未读取）`);
    if (section === "trending" && result.value.length < 5) output.failed.push(`${source}（只读取到 ${result.value.length} 个项目）`);
    if (section === "news") news.push(...result.value as TimedEntry[]);
    else output[section] = result.value;
  });
  const byUrl = new Map<string, TechEntry>();
  for (const { published, ...entry } of news.sort((a, b) => b.published - a.published)) {
    if (!byUrl.has(entry.url)) byUrl.set(entry.url, entry);
    if (byUrl.size === 24) break;
  }
  output.news = [...byUrl.values()];
  return output;
}
