/**
 * The CORS origin to answer with. `CORS_ORIGIN` may list several sites, comma-separated (for example Skim's own
 * site and a partner app such as Taskify); the request's origin is echoed back when it is on the list.
 */
export function corsFor(allowed: string, requestOrigin: string | undefined): string {
  const list = allowed.split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean);
  if (list.includes("*")) return "*";
  if (requestOrigin && list.includes(requestOrigin)) return requestOrigin;
  return list[0] ?? "";
}
