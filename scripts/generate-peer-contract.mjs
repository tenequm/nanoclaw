import { readFile, writeFile } from 'node:fs/promises';
import { compile } from 'json-schema-to-typescript';
import { parse } from 'yaml';
import { format } from 'prettier';

const dir = new URL('../src/channels/peer/', import.meta.url);
const { components } = parse(await readFile(new URL('openapi.yaml', dir), 'utf8'));
const enumConstants = [];
function openEnums(schema, name) {
  if (schema['x-amesh-open']) {
    enumConstants.push(
      `export const ${name} = ${JSON.stringify(Object.fromEntries(schema.enum.map((value) => [value, value])))} as const;`,
    );
    delete schema.enum;
  }
  for (const [field, child] of Object.entries(schema.properties ?? {}))
    openEnums(child, name + field.replace(/(?:^|_)([a-z])/g, (_, letter) => letter.toUpperCase()));
  if (schema.items) openEnums(schema.items, name + 'Item');
  for (const variant of [...(schema.oneOf ?? []), ...(schema.anyOf ?? []), ...(schema.allOf ?? [])])
    openEnums(variant, name);
}
for (const [name, schema] of Object.entries(components.schemas)) openEnums(schema, name);
const definitions = JSON.parse(
  JSON.stringify(components.schemas).replaceAll('#/components/schemas/', '#/definitions/'),
  (_key, schema) =>
    schema?.type === 'object' && !schema.properties && schema.additionalProperties === undefined
      ? { ...schema, additionalProperties: true }
      : schema,
);
const properties = Object.fromEntries(
  Object.keys(definitions).map((name) => [name, { $ref: '#/definitions/' + name }]),
);
const types = await compile(
  { type: 'object', properties, required: Object.keys(properties), definitions },
  'PeerSchemas',
  {
    additionalProperties: false,
    maxItems: -1,
    bannerComment: '',
    style: { singleQuote: true, printWidth: 120, trailingComma: 'all' },
  },
);
await writeFile(
  new URL('types.ts', dir),
  await format([types, ...enumConstants].join('\n'), { parser: 'typescript', singleQuote: true, printWidth: 120 }),
);

const requestSchemas = {};
function includeSchema(name) {
  if (Object.hasOwn(requestSchemas, name)) return;
  const schema = components.schemas[name];
  requestSchemas[name] = schema;
  for (const match of JSON.stringify(schema).matchAll(/"#\/components\/schemas\/(\w+)"/g)) includeSchema(match[1]);
}
for (const name of [
  'HelloRequest',
  'SessionRegisterRequest',
  'HumanTurnRequest',
  'SessionEndRequest',
  'HeartbeatRequest',
  'ReportsRequest',
  'SendRequest',
  'SpawnRequest',
  'StopRequest',
])
  includeSchema(name);
// Let the send handler return the protocol's empty_text error and charge the attempt.
delete requestSchemas.SendRequest.properties.text.minLength;
delete requestSchemas.SpawnRequest.properties.brief.minLength;
// Protocol 1 readers ignore new status, report kind and reason values.
delete requestSchemas.StateReport.properties.state.enum;
delete requestSchemas.AgentReport.properties.state.enum;
delete requestSchemas.SessionRegisterRequest.properties.status.enum;
delete requestSchemas.HeartbeatRequest.properties.sessions.items.properties.status.enum;
requestSchemas.Report.oneOf.push({
  type: 'object',
  required: ['kind', 'id'],
  properties: { kind: { type: 'string', not: { enum: ['idle', 'state', 'agent'] } }, id: { $ref: '#/components/schemas/Uuid' } },
});
await writeFile(
  new URL('requests.json', dir),
  JSON.stringify({ components: { schemas: requestSchemas } }, null, 2) + '\n',
);
