export const issueFilters = ["queue", "attention", "backlog", "done"] as const;
export type IssueFilter = (typeof issueFilters)[number];

export function readIssueFilter(params: URLSearchParams): IssueFilter {
  const filter = params.get("filter");
  return issueFilters.find((value) => value === filter) ?? "queue";
}

/** Carry list context into detail/create URLs so their back links restore it. */
export function issueListSearch(params: URLSearchParams) {
  const query = new URLSearchParams();
  const filter = readIssueFilter(params);
  if (filter !== "queue") query.set("filter", filter);
  if (params.get("q")) query.set("q", params.get("q")!);
  return query.size ? `?${query}` : "";
}

export function issueLinkFromHome(href: string, pathname: string) {
  const source = pathname.match(/^\/agents\/([^/]+)\/home\/?$/)?.[1];
  const target = href.match(/^\/agents\/([^/]+)\/(?:issues|tasks)\//)?.[1];
  if (!source || !target) return href;
  const url = new URL(href, "http://localhost");
  url.searchParams.set("from", "home");
  if (target !== source) url.searchParams.set("fromAgent", source);
  else url.searchParams.delete("fromAgent");
  return `${url.pathname}${url.search}${url.hash}`;
}
