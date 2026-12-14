// Refreshes the generated API reference from AgentMail's published specs.
//
//   bun --install=force scripts/sync-api-spec.ts
//
// Until AgentMail's spec export writes into this repo, the published Fern build
// is the source of truth. Once docs.agentmail.to serves this site, point
// SPEC_SOURCE at the upstream directory containing both JSON files.
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";

const SOURCE = process.env.SPEC_SOURCE ?? "https://docs.agentmail.to";

// Fern's audit pages stay reachable by URL but out of the sidebar.
const HIDDEN_TAGS = new Set(["audit-logs", "pods > audit-logs"]);

const METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);
const operationSchema = z.looseObject({
  tags: z.array(z.string()).optional(),
  operationId: z.string().optional(),
});
const specSchema = z.looseObject({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
  webhooks: z.record(z.string(), z.record(z.string(), z.unknown())),
  openapi: z.string(),
  info: z.record(z.string(), z.unknown()),
  tags: z.array(z.looseObject({ name: z.string() })),
  servers: z.array(z.unknown()),
  components: z.looseObject({ schemas: z.record(z.string(), z.unknown()) }),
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
const ref = z.object({ $ref: z.string() });
const asyncSource = await fetchJson("/asyncapi.json");
const asyncapi = z.object({
  asyncapi: z.literal("2.6.0"),
  servers: z.object({ prod: z.object({ url: z.url({ protocol: /^wss$/ }) }) }),
  channels: z.object({
    "/v0": z.object({
      publish: z.object({ message: z.object({ oneOf: z.array(ref).nonempty() }) }),
    }),
  }),
  components: z.object({
    messages: z.record(z.string(), z.object({ payload: ref })),
    schemas: z.record(z.string(), z.unknown()),
  }),
}).parse(asyncSource);

// Drive is unreleased. Hiding a tag still publishes its pages and downloads.
const schemas = spec.components.schemas;
for (const path of Object.keys(spec.paths)) {
  if (/^\/v0\/inboxes\/\{inbox_id\}\/files(?:\/|$)/.test(path)) delete spec.paths[path];
}
spec.tags = spec.tags.filter(({ name }) => name !== "inboxes > files");
for (const name of Object.keys(schemas)) {
  if (name.startsWith("files_")) delete schemas[name];
}
const fields = z.record(z.string(), z.unknown());
const permissions = fields.parse(schemas.apiKeys_ApiKeyPermissions);
const grants = fields.parse(permissions.properties);
for (const key of ["file_read", "file_create", "file_update", "file_delete"]) delete grants[key];
schemas.apiKeys_ApiKeyPermissions = { ...permissions, properties: grants };
if (/inboxes > files|inboxes_files_|#\/components\/schemas\/files_/.test(JSON.stringify(spec))) {
  throw new Error("Review new Drive references before publishing");
}

// Only create and get-by-ID return the signing secret. Mint generates samples
// from the response schema. Stop adapting each response once Fern splits it.
const list = fields.optional().parse(schemas.webhooks_ListWebhooksResponse);
const properties = fields.optional().parse(list?.properties);
const webhooks = fields.optional().parse(properties?.webhooks);
const fullItem = z.strictObject({ $ref: z.literal("#/components/schemas/webhooks_Webhook") });
const webhook = z.looseObject({
  type: z.literal("object"),
  properties: fields,
  required: z.array(z.string()),
}).safeParse(schemas.webhooks_Webhook);
if (webhook.success && "secret" in webhook.data.properties) {
  const summary = webhook.data;
  delete summary.properties.secret;
  summary.required = summary.required.filter((key) => key !== "secret");
  if (webhooks && fullItem.safeParse(webhooks.items).success) {
    schemas.webhooks_ListWebhooksResponse = {
      ...list,
      properties: { ...properties, webhooks: { ...webhooks, items: { ...summary, title: "WebhookListItem" } } },
    };
  }
  for (const scope of ["/v0", "/v0/pods/{pod_id}", "/v0/inboxes/{inbox_id}"]) {
    const item = spec.paths[`${scope}/webhooks/{webhook_id}`];
    if (!item?.patch) continue;
    const patch = fields.parse(item.patch);
    const responses = fields.parse(patch.responses);
    const ok = fields.optional().parse(responses["200"]);
    const content = fields.optional().parse(ok?.content);
    const json = fields.optional().parse(content?.["application/json"]);
    if (!json || !fullItem.safeParse(json.schema).success) continue;
    json.schema = { ...summary, title: "UpdatedWebhook" };
    responses["200"] = { ...ok, content: { ...content, "application/json": json } };
    item.patch = { ...patch, responses };
  }
}

const tags = new Set<string>();
const hidden: string[] = [];
for (const [path, item] of Object.entries(spec.paths)) {
  for (const method of Object.keys(item).filter((m) => METHODS.has(m))) {
    const operation = operationSchema.parse(item[method]);
    if (!process.env.SPEC_SOURCE && operation["x-mint"]) {
      throw new Error("This looks like Mintlify output. Set SPEC_SOURCE to the upstream export.");
    }
    const tag = operation.tags?.[0];
    if (!tag) throw new Error(`${method.toUpperCase()} ${path} has no tag`);
    if (!operation.operationId) throw new Error(`${method.toUpperCase()} ${path} has no operationId`);
    tags.add(tag);
    const isHidden = operation.tags?.some((t) => HIDDEN_TAGS.has(t)) || operation["x-hidden"] === true;
    if (isHidden) hidden.push(`${method.toUpperCase()} ${path}`);
    item[method] = {
      ...operation,
      ...(isHidden && { "x-hidden": true }),
      "x-mint": {
        href: fernHref(tag, operation.operationId),
        ...(tag.endsWith("smart-labels") && { metadata: { tag: "Labs" } }),
      },
    };
  }
}
// Webhook keys look like "webhooks_events_messageReceived" -> /api-reference/webhooks/events/message-received.
const webhookLinks = new Map<string, string>();
for (const [key, item] of Object.entries(spec.webhooks)) {
  for (const method of Object.keys(item).filter((m) => METHODS.has(m))) {
    const operation = operationSchema.parse(item[method]);
    const href = fernHref("webhooks > events", key);
    const isHidden = key === "webhooks_events_auditLogCreated" || operation["x-hidden"] === true;
    item[method] = { ...operation, ...(isHidden && { "x-hidden": true }), "x-mint": { href } };
    if (isHidden) continue;
    const body = z.object({ content: z.object({ "application/json": z.object({ schema: ref }) }) })
      .parse(operation.requestBody);
    webhookLinks.set(body.content["application/json"].schema.$ref, href);
  }
}

// Mintlify's channel renderer requires AsyncAPI 3. Keep Fern's 2.6 download intact
// and link each server event to the identical webhook body instead.
for (const [name, schema] of Object.entries(asyncapi.components.schemas)) {
  if (!name.startsWith("websockets_") && !isDeepStrictEqual(schema, spec.components.schemas[name])) {
    throw new Error(`OpenAPI and AsyncAPI disagree on ${name}`);
  }
}
const rows: string[] = [];
for (const message of asyncapi.channels["/v0"].publish.message.oneOf) {
  const payload = asyncapi.components.messages[message.$ref.replace(/^#\/components\/messages\//, "")]?.payload;
  if (!payload) throw new Error(`Missing message ${message.$ref}`);
  const name = payload.$ref.replace(/^#\/components\/schemas\//, "");
  const schema = asyncapi.components.schemas[name];
  if (!schema) throw new Error(`Missing payload ${name}`);
  if (name === "websockets_Subscribed" || name === "websockets_Error") continue;
  const href = webhookLinks.get(payload.$ref);
  if (!href) {
    throw new Error(`Review WebSocket payload ${name} before linking to its webhook`);
  }
  const event = z.object({
    required: z.array(z.string()),
    properties: z.record(z.string(), z.unknown()),
  }).parse(schema);
  const type = event.properties.event_type;
  const reference = ref.safeParse(type);
  const values = z.object({ enum: z.array(z.string().regex(/^[a-z_.]+$/)).nonempty() }).parse(
    reference.success ? asyncapi.components.schemas[reference.data.$ref.split("/").at(-1) ?? ""] : type,
  ).enum;
  const fields = Object.keys(event.properties)
    .filter((field) => !["type", "event_id", "event_type"].includes(field))
    .map((field) => `\`${field}\`${event.required.includes(field) ? "" : " (optional)"}`);
  for (const value of values) rows.push(`| [\`${value}\`](${href}) | ${fields.join(", ")} |`);
}

await Bun.write("api-reference/websockets/websockets.mdx", `---
title: "Connect"
description: "Subscribe to live email updates and see what data each event contains."
---

AgentMail sends updates over a WebSocket, a connection your application keeps open. [Connect and authenticate](/advanced/websockets#connect-and-authenticate) at \`${new URL("/v0", asyncapi.servers.prod.url)}\`. Send a \`subscribe\` frame to choose your updates. You can filter by \`event_types\`, \`inbox_ids\` or \`pod_ids\`.

\`\`\`json
{"type":"subscribe","event_types":["message.received"]}
\`\`\`

Check \`type\` on each frame. A \`subscribed\` frame confirms the subscription. An \`error\` frame includes \`name\` and \`message\`.

## Event payloads

For frames with \`type\` set to \`event\`, use \`event_id\` to deduplicate deliveries and \`event_type\` to read the fields below. Each link opens the matching webhook body. Download the [AsyncAPI specification](/api-reference/asyncapi.json) for the full channel schema.

| \`event_type\` | Additional fields |
| --- | --- |
${rows.join("\n")}
`);

// Mintlify treats .json as spec input. Serve identical JSON through static
// .txt assets so the legacy download URLs in docs.json have a public target.
for (const [name, document] of Object.entries({ openapi: spec, asyncapi: asyncSource })) {
  await Bun.write(`api-reference/${name}.json`, `${JSON.stringify(document, null, 2)}\n`);
  await Bun.write(`api-reference/${name}.txt`, `${JSON.stringify(document)}\n`);
}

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
for (const k of added) console.log(`  + ${k}`);
for (const k of removed) console.log(`  - ${k}`);
const newTags = [...tags].filter((t) => !previousTags.has(t) && !HIDDEN_TAGS.has(t));
if (newTags.length) {
  console.log("New sections now visible. Confirm each is public in fern/docs.yml:");
  for (const t of newTags) console.log(`  + ${t}`);
}
