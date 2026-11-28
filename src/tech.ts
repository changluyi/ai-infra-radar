import { getDigest, saveNewDigest } from "./db";
import { type Env } from "./env";
import { buildK8sDaily, K8S_DIGEST, localizeBrief, recentReportWindow, type K8sDaily } from "./k8s";
import { collectTechSources, type TechEntry } from "./tech_sources";

export const TECH_DIGEST = "tech";

export interface TechDaily {
  date: string;
  from: number;
  to: number;
  capturedAt: number;
  featured: TechEntry[];
  k8s: K8sDaily["entries"];
  hasK8s: boolean;
  science: TechEntry[];
  hn: TechEntry[];
  trending: TechEntry[];
  failed: string[];
}

export async function buildTechDaily(env: Env, now = Date.now()) {
  const { date, from, to } = recentReportWindow(now);
  const existing = await getDigest<TechDaily>(env, TECH_DIGEST, date);
  if (existing) return existing;

  const [collected, upstream] = await Promise.all([
    collectTechSources(from, to),
    getDigest<K8sDaily>(env, K8S_DIGEST, date),
  ]);
  if (!collected.succeeded) throw new Error("科技日报本期未能读取任何信源");

  const k8s = upstream?.data.entries ?? [];
  const importantChanges = k8s.filter((entry) => entry.category === "release" ||
    entry.category === "security" || ["network", "scheduling"].includes(entry.category) && entry.status === "已合并");
  const lead = importantChanges.slice(0, 2).map((item) => ({ ...item, source: `Kubernetes 上游 · ${item.status}` }));
  const leadUrls = new Set(lead.map((entry) => entry.url));
  const news = collected.news.filter((entry) => !leadUrls.has(entry.url)).slice(0, 5 - lead.length);
  const science = collected.science.slice(0, 4);
  const candidates = [...news, ...science, ...collected.hn, ...collected.trending];
  const edited = await localizeBrief(env, candidates, "科技");
  let offset = 0;
  const take = (count: number) => {
    const items = edited.slice(offset, offset + count);
    offset += count;
    return items;
  };
  const featured = [...lead, ...take(news.length)];
  const data: TechDaily = {
    date, from, to, capturedAt: now,
    featured,
    k8s: k8s.filter((entry) => !leadUrls.has(entry.url)).slice(0, 6),
    hasK8s: Boolean(upstream),
    science: take(science.length),
    hn: take(collected.hn.length),
    trending: take(collected.trending.length),
    failed: collected.failed,
  };
  await saveNewDigest(env, TECH_DIGEST, date, data);
  return getDigest<TechDaily>(env, TECH_DIGEST, date);
}

export async function buildRadarBriefs(env: Env, now = Date.now()) {
  try {
    await buildK8sDaily(env, now);
  } catch (error) {
    console.error("[k8s] 生成失败", error);
  }
  return buildTechDaily(env, now);
}
