// Refreshes the generated API reference from AgentMail's published specs.
//
//   bun scripts/sync-api-spec.ts
//
// Until AgentMail's spec export writes into this repo, the published Fern build
// is the source of truth. Once docs.agentmail.to serves this site, point
// SPEC_SOURCE at wherever the export lands, or this script reads its own output.
import { z } from "zod";

const SOURCE = process.env.SPEC_SOURCE ?? "https://docs.agentmail.to";

// Mirrors the `hidden: true` sections in fern/docs.yml (agentmail-to/agentmail-docs):
// pages stay reachable by URL but stay out of the sidebar.
const HIDDEN_TAGS = new Set(["inboxes > files", "audit-logs", "pods > audit-logs"]);

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);
const operationSchema = z.looseObject({
  tags: z.array(z.string()).optional(),
  operationId: z.string().optional(),
});
const specSchema = z.looseObject({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
  webhooks: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

// Fern's page URL: the tag path plus the operationId's last segment in kebab case,
// e.g. tag "inboxes > messages" + "inboxes_messages_batchGet" -> /api-reference/inboxes/messages/batch-get.
// Pinning these keeps every published docs.agentmail.to/api-reference link working after cutover.
const kebab = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
const fernHref = (tag: string, operationId: string) =>
  `/api-reference/${tag.split(">").map((t) => t.trim()).join("/")}/${kebab(operationId.split("_").at(-1) ?? operationId)}`;

const fetchJson = async (path: string) => {
  const res = await fetch(`${SOURCE}${path}`);
  if (!res.ok) throw new Error(`GET ${SOURCE}${path} returned ${res.status}`);
  return res.json();
};

const operationKeys = (spec: z.infer<typeof specSchema>) =>
  new Set(
    Object.entries(spec.paths).flatMap(([path, item]) =>
      Object.keys(item)
        .filter((method) => METHODS.has(method))
        .map((method) => `${method.toUpperCase()} ${path}`),
    ),
  );

const previous = specSchema.parse(await Bun.file("api-reference/openapi.json").json());
const spec = specSchema.parse(await fetchJson("/openapi.json"));
const asyncapi = z.looseObject({ asyncapi: z.string() }).parse(await fetchJson("/asyncapi.json"));

const tags = new Set<string>();
const hidden: string[] = [];
for (const [path, item] of Object.entries(spec.paths)) {
  for (const method of Object.keys(item).filter((m) => METHODS.has(m))) {
    const operation = operationSchema.parse(item[method]);
    const tag = operation.tags?.[0] ?? "";
    if (!operation.operationId) throw new Error(`${method.toUpperCase()} ${path} has no operationId`);
    tags.add(tag);
    const isHidden = HIDDEN_TAGS.has(tag);
    if (isHidden) hidden.push(`${method.toUpperCase()} ${path}`);
    item[method] = {
      ...operation,
      ...(isHidden && { "x-hidden": true }),
      "x-mint": { href: fernHref(tag, operation.operationId) },
    };
  }
}
// Webhook keys look like "webhooks_events_messageReceived" -> /api-reference/webhooks/events/message-received.
for (const [key, item] of Object.entries(spec.webhooks ?? {})) {
  for (const method of Object.keys(item)) {
    const operation = operationSchema.parse(item[method]);
    item[method] = { ...operation, "x-mint": { href: fernHref("webhooks > events", key) } };
  }
}

await Bun.write("api-reference/openapi.json", `${JSON.stringify(spec, null, 2)}\n`);
await Bun.write("api-reference/asyncapi.json", `${JSON.stringify(asyncapi, null, 2)}\n`);

const before = operationKeys(previous);
const after = operationKeys(spec);
const added = [...after].filter((k) => !before.has(k));
const removed = [...before].filter((k) => !after.has(k));
const previousTags = new Set(
  Object.values(previous.paths).flatMap((item) =>
    Object.entries(item)
      .filter(([m]) => METHODS.has(m))
      .map(([, op]) => operationSchema.parse(op).tags?.[0] ?? ""),
  ),
);

console.log(`${after.size} operations (${after.size - hidden.length} visible, ${hidden.length} hidden)`);
console.log(`added ${added.length}, removed ${removed.length}`);
for (const k of removed) console.log(`  - ${k}`);
const newTags = [...tags].filter((t) => !previousTags.has(t) && !HIDDEN_TAGS.has(t));
if (newTags.length) {
  console.log("New sections now visible. Confirm each is public in fern/docs.yml:");
  for (const t of newTags) console.log(`  + ${t}`);
}
