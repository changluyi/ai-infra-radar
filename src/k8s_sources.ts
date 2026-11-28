import { fetchSource } from "./rss";

export type K8sEntry = {
  title: string;
  url: string;
  detail: string;
  category: "release" | "security" | "network" | "scheduling" | "node" | "api" | "kep" | "community";
  status: string;
  publishedAt: number;
};

type GitHubItem = {
  number: number;
  title: string;
  created_at: string;
  draft?: boolean;
  labels?: Array<{ name: string }>;
  milestone?: { title: string } | null;
  pull_request?: { merged_at?: string | null };
};

type GitHubRelease = {
  tag_name: string;
  published_at: string | null;
  prerelease: boolean;
  draft: boolean;
};

type CveAnnouncement = {
  id: string;
  summary: string;
  url: string;
  date_published: string;
};

type SourceResult = { entries: K8sEntry[]; partial?: boolean };
type UpstreamRepo = "kubernetes/kubernetes" | "kubernetes/enhancements";
type SearchKind = "merged" | "open" | "issue";

const GITHUB_API = "https://api.github.com";
const CVE_FEED = "https://kubernetes.io/docs/reference/issues-security/official-cve-feed/index.json";
const KUBERNETES_BLOG = { name: "Kubernetes 官方博客", url: "https://kubernetes.io/feed.xml", firstParty: true };
const RELEASE_FEED = { name: "Kubernetes Releases", url: "https://github.com/kubernetes/kubernetes/releases.atom", firstParty: true };
const RELEASE_TAG_URL = "https://github.com/kubernetes/kubernetes/releases/tag/";
const SEARCH_TOPICS = {
  merged: "is:pr is:merged",
  open: "is:pr is:open",
  issue: "is:issue is:open",
} as const;
const SIG_CATEGORIES: ReadonlyArray<[string, K8sEntry["category"]]> = [
  ["sig/network", "network"],
  ["sig/scheduling", "scheduling"],
  ["sig/node", "node"],
  ["sig/api-machinery", "api"],
];

async function fetchJson<T>(url: string, githubToken?: string): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "k8s-radar" };
  if (url.startsWith(`${GITHUB_API}/`)) {
    headers.Accept = "application/vnd.github+json";
    headers["X-GitHub-Api-Version"] = "2022-11-28";
    if (githubToken) headers.Authorization = `Bearer ${githubToken}`;
  }
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as T;
}

function utcSearchTime(value: number): string {
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, "Z");
}

async function collectGitHubItems(
  repo: UpstreamRepo, kind: SearchKind, from: number, to: number, githubToken?: string,
): Promise<SourceResult> {
  const timeField = kind === "merged" ? "merged" : "created";
  const query = `repo:${repo} ${SEARCH_TOPICS[kind]} ${timeField}:${utcSearchTime(from)}..${utcSearchTime(to)}`;
  const url = `${GITHUB_API}/search/issues?per_page=100&sort=updated&order=desc&q=${encodeURIComponent(query)}`;
  const result = await fetchJson<{ items: GitHubItem[]; total_count: number; incomplete_results: boolean }>(url, githubToken);
  if (!Array.isArray(result.items)) throw new Error("Unexpected GitHub search response");

  const entries: K8sEntry[] = [];
  for (const item of result.items) {
    if (!Number.isInteger(item.number) || item.number <= 0 || typeof item.title !== "string" || !item.title.trim()) continue;
    const publishedAt = Date.parse((kind === "merged" ? item.pull_request?.merged_at : item.created_at) ?? "");
    if (!Number.isFinite(publishedAt) || publishedAt < from || publishedAt >= to) continue;

    const labels = (item.labels ?? []).map((label) => label.name);
    const category = repo === "kubernetes/enhancements" ? "kep" :
      SIG_CATEGORIES.find(([label]) => labels.includes(label))?.[1] ?? "community";
    const isIssue = kind === "issue";
    const status = kind === "merged" ? "已合并" : isIssue ? "新议题" : item.draft ? "草稿" : "开放";
    const tags = labels.filter((label) => /^(sig|kind|stage)\//.test(label) || label === "release-note-action-required");
    const detail = [`${repo} ${isIssue ? "Issue" : "PR"} #${item.number}`, ...tags.slice(0, 6)];
    if (item.milestone?.title) detail.push(`里程碑 ${item.milestone.title}`);
    entries.push({
      title: item.title.trim(), url: `https://github.com/${repo}/${isIssue ? "issues" : "pull"}/${item.number}`,
      detail: detail.join(" · "), category, status, publishedAt,
    });
  }
  return { entries, partial: result.incomplete_results || result.total_count > result.items.length };
}

async function collectReleases(githubToken?: string): Promise<SourceResult> {
  let releases: GitHubRelease[];
  try {
    releases = await fetchJson<GitHubRelease[]>(`${GITHUB_API}/repos/kubernetes/kubernetes/releases?per_page=30`, githubToken);
    if (!Array.isArray(releases)) throw new Error("Unexpected GitHub releases response");
  } catch {
    const notes = await fetchSource(RELEASE_FEED);
    if (!notes.length) throw new Error("Kubernetes releases feed contained no readable items");
    return {
      partial: true,
      entries: notes.filter((note) => note.link.startsWith(RELEASE_TAG_URL) && /^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(note.title)).map((note) => ({
        title: `Kubernetes ${note.title}`, url: note.link, category: "release", publishedAt: note.published,
        status: note.title.includes("-") ? "预发布记录" : "正式版记录",
        detail: "时间为订阅源记录的更新时间。发布时间和升级说明见上游发布记录。",
      })),
    };
  }
  const entries: K8sEntry[] = [];
  for (const release of releases) {
    if (release.draft || !release.published_at || typeof release.tag_name !== "string" || !release.tag_name) continue;
    const status = release.prerelease ? "预发布" : "正式发布";
    entries.push({
      title: `Kubernetes ${release.tag_name}`, url: `${RELEASE_TAG_URL}${encodeURIComponent(release.tag_name)}`,
      detail: "版本变更和升级说明见上游发布记录。", category: "release", status, publishedAt: Date.parse(release.published_at),
    });
  }
  return { entries };
}

async function collectSecurity(): Promise<SourceResult> {
  const feed = await fetchJson<{ items: CveAnnouncement[] }>(CVE_FEED);
  if (!Array.isArray(feed.items)) throw new Error("Unexpected Kubernetes CVE feed response");
  const entries: K8sEntry[] = [];
  for (const item of feed.items) {
    if (!/^CVE-\d{4}-\d+$/.test(item.id) || !/^https:\/\/github\.com\/kubernetes\/kubernetes\/issues\/\d+$/.test(item.url)) continue;
    entries.push({
      title: `${item.id}${item.summary ? ` · ${item.summary}` : ""}`, url: item.url,
      detail: "受影响版本、缓解措施和修复信息见官方公告。", category: "security", status: "已披露", publishedAt: Date.parse(item.date_published),
    });
  }
  return { entries };
}

async function collectBlog(): Promise<SourceResult> {
  const articles = await fetchSource(KUBERNETES_BLOG);
  if (!articles.length) throw new Error("Kubernetes Blog feed contained no readable items");
  return {
    entries: articles.filter((article) => article.link.startsWith("https://kubernetes.io/blog/")).map((article) => ({
      title: article.title, url: article.link, detail: article.snippet, category: "community", status: "官方博客", publishedAt: article.published,
    })),
  };
}

export async function collectK8sSources(
  from: number, to: number, githubToken?: string,
): Promise<{ entries: K8sEntry[]; failed: string[]; succeeded: number }> {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new RangeError("Invalid collection window");
  const sources: Array<[string, Promise<SourceResult>]> = [
    ["Kubernetes Releases", collectReleases(githubToken)],
    ["Kubernetes 官方 CVE", collectSecurity()],
    ["Kubernetes 已合并 PR", collectGitHubItems("kubernetes/kubernetes", "merged", from, to, githubToken)],
    ["Kubernetes 新开 PR", collectGitHubItems("kubernetes/kubernetes", "open", from, to, githubToken)],
    ["KEP 已合并 PR", collectGitHubItems("kubernetes/enhancements", "merged", from, to, githubToken)],
    ["KEP 新开 PR", collectGitHubItems("kubernetes/enhancements", "open", from, to, githubToken)],
    ["KEP 新开议题", collectGitHubItems("kubernetes/enhancements", "issue", from, to, githubToken)],
    [KUBERNETES_BLOG.name, collectBlog()],
  ];
  const results = await Promise.allSettled(sources.map(([, run]) => run));
  const byUrl = new Map<string, K8sEntry>();
  const failed: string[] = [];
  let succeeded = 0;
  results.forEach((result, index) => {
    const [name] = sources[index];
    if (result.status === "rejected") {
      failed.push(name);
      return;
    }
    succeeded++;
    if (result.value.partial) failed.push(`${name}（结果不完整）`);
    for (const entry of result.value.entries) {
      if (entry.publishedAt >= from && entry.publishedAt < to && !byUrl.has(entry.url)) byUrl.set(entry.url, entry);
    }
  });
  return { entries: [...byUrl.values()].sort((a, b) => b.publishedAt - a.publishedAt), failed, succeeded };
}
