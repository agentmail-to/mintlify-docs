// Rebuilds the changelog from AgentMail's Fern changelog until it has one source.
//
//   bun scripts/sync-changelog.ts . <path-to-agentmail-docs-clone>
//
// Rebuilds resources/changelog.mdx: Fern entries dated >= 2026-07-20 (converted) + our older entries from git HEAD.
import { $, Glob } from "bun";
import { z } from "zod";

const [root, fern] = process.argv.slice(2);
const docs = z
  .looseObject({ redirects: z.array(z.object({ source: z.string(), destination: z.string() })).optional() })
  .parse(await Bun.file(`${root}/docs.json`).json());
const redirects = new Map((docs.redirects ?? []).map((r) => [r.source, r.destination]));
const pageExists = async (p: string) =>
  p.startsWith("/api-reference/") || (await Bun.file(`${root}${p}.mdx`).exists()) || (await Bun.file(`${root}${p}/index.mdx`).exists());

// Fern has section landing pages (/api-reference/apps); Mintlify only has operation pages.
// Providers were renamed to apps, so old provider links go to the apps list.
const spec = z
  .looseObject({ paths: z.record(z.string(), z.record(z.string(), z.unknown())) })
  .parse(await Bun.file(`${root}/api-reference/openapi.json`).json());
const hrefs = new Set(
  Object.values(spec.paths).flatMap((item) =>
    Object.values(item).flatMap((op) => {
      const parsed = z.object({ "x-mint": z.object({ href: z.string() }) }).safeParse(op);
      return parsed.success ? [parsed.data["x-mint"].href] : [];
    }),
  ),
);
const apiHref = (p: string) =>
  hrefs.has(p) || !p.startsWith("/api-reference/")
    ? p
    : hrefs.has(`${p.replace("/providers", "/apps")}/list`)
      ? `${p.replace("/providers", "/apps")}/list`
      : p;
const unresolved: string[] = [];
const resolveLink = async (url: string) => {
  const [path, hash] = url.replace("https://docs.agentmail.to", "").split("#");
  let p = apiHref(path.replace(/\/$/, "") || "/");
  for (let i = 0; i < 5 && redirects.has(p); i++) p = redirects.get(p) ?? p;
  if (!(await pageExists(p.split("#")[0]))) unresolved.push(url);
  return p.includes("#") || !hash ? p : `${p}#${hash}`;
};

const head = await $`git -C ${root} show HEAD:resources/changelog.mdx`.text();
const note = `<Note>
  Code in each entry shows the SDKs as they were on that date, and some calls have changed since. For current usage, follow the guides and the [API reference](/api-reference/inboxes/list).
</Note>

`;
const headIntro = head.slice(0, head.indexOf("<Update"));
const intro = headIntro.includes("<Note>") ? headIntro : headIntro + note;
const ourOlder = [...head.matchAll(/<Update label="([^"]+)"[\s\S]*?<\/Update>/g)]
  .filter((m) => new Date(m[1]) < new Date("July 20, 2026"))
  .map((m) => m[0]);

const files = [...new Glob("20*.mdx").scanSync(`${fern}/fern/changelog`)].filter((f) => f >= "2026-07-20").sort().reverse();
const converted: string[] = [];
for (const f of files) {
  const src = await Bun.file(`${fern}/fern/changelog/${f}`).text();
  const fm = src.match(/^---\n([\s\S]*?)\n---\n/);
  const tags = fm?.[1].match(/tags:\s*(\[.*\])/)?.[1] ?? "[]";
  let body = src.slice(fm?.[0].length ?? 0).trim().replace(/^## Summary\s*\n+/, "");
  body = body
    .replace(/<CodeBlocks>/g, "<CodeGroup>")
    .replace(/<\/CodeBlocks>/g, "</CodeGroup>")
    .replace(/^```(\w+) title="([^"]+)"/gm, "```$1 $2");
  for (const m of [...body.matchAll(/\]\((https:\/\/docs\.agentmail\.to[^)\s]*)\)/g)]) {
    body = body.replace(`](${m[1]})`, `](${await resolveLink(m[1])})`);
  }
  const date = new Date(`${f.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  converted.push(`<Update label="${date}" tags={${tags}}>\n\n${body}\n\n</Update>`);
}

await Bun.write(`${root}/resources/changelog.mdx`, `${intro}${[...converted, ...ourOlder].join("\n\n")}\n`);
console.log(`fern entries: ${converted.length}, kept older: ${ourOlder.length}`);
if (unresolved.length) console.log("links to pages this site lacks:\n  " + [...new Set(unresolved)].join("\n  "));
