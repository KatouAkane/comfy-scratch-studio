import { z, type ZodTypeAny } from 'zod';

type JsonSchemaObject = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is JsonSchemaObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function attachDescription<T extends ZodTypeAny>(schema: T, raw: JsonSchemaObject): T {
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  // JSON Schema defaults are annotations. Zod.default() would accept missing required keys.
  const annotation = raw.default === undefined ? '' : `default: ${JSON.stringify(raw.default)}`;
  const metadata = [description, annotation].filter(Boolean).join('\n');
  return metadata ? schema.describe(metadata) : schema;
}

function convertEnumValues(values: readonly unknown[], raw: JsonSchemaObject): ZodTypeAny {
  if (values.length === 0) {
    return attachDescription(z.never(), raw);
  }
  const allStrings = values.every((v): v is string => typeof v === 'string');
  if (allStrings && values.length >= 1) {
    const [first, ...rest] = values;
    return attachDescription(z.enum([first!, ...rest]), raw);
  }
  const literals = values
    .filter(
      (v): v is string | number | boolean | null =>
        v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
    )
    .map((v) => z.literal(v));
  if (literals.length === 1) {
    return attachDescription(literals[0]!, raw);
  }
  if (literals.length >= 2) {
    const [first, second, ...rest] = literals;
    return attachDescription(z.union([first!, second!, ...rest]), raw);
  }
  return attachDescription(z.unknown(), raw);
}

/**
 * Deterministically converts a standard JSON Schema fragment (as declared on
 * `ComfyAgentToolDefinition.parameters`) into an equivalent Zod schema for `McpServer.registerTool`.
 */
export function jsonSchemaToZodType(raw: unknown): ZodTypeAny {
  if (!isRecord(raw)) {
    return z.unknown();
  }

  if (Array.isArray(raw.enum)) {
    return convertEnumValues(raw.enum, raw);
  }

  const unionBranches = Array.isArray(raw.oneOf)
    ? raw.oneOf
    : Array.isArray(raw.anyOf)
      ? raw.anyOf
      : Array.isArray(raw.type)
        ? raw.type.map((type) => ({ ...raw, type }))
        : null;
  if (unionBranches && unionBranches.length > 0) {
    const mapped = unionBranches.map((branch) => jsonSchemaToZodType(branch));
    if (mapped.length === 1) {
      return attachDescription(mapped[0]!, raw);
    }
    const [first, second, ...rest] = mapped;
    return attachDescription(z.union([first!, second!, ...rest]), raw);
  }

  const schemaType = raw.type;
  if (schemaType === 'null') {
    return attachDescription(z.null(), raw);
  }

  if (schemaType === 'string') {
    let s = z.string();
    if (typeof raw.minLength === 'number' && Number.isFinite(raw.minLength)) {
      s = s.min(raw.minLength);
    }
    if (typeof raw.maxLength === 'number' && Number.isFinite(raw.maxLength)) {
      s = s.max(raw.maxLength);
    }
    if (typeof raw.pattern === 'string') {
      try {
        s = s.regex(new RegExp(raw.pattern, 'u'));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // Invalid schema patterns must not prevent the other tools from registering.
      }
    }
    return attachDescription(s, raw);
  }

  if (schemaType === 'integer' || schemaType === 'number') {
    let n = schemaType === 'integer' ? z.number().int() : z.number();
    if (typeof raw.minimum === 'number' && Number.isFinite(raw.minimum)) {
      n = n.min(raw.minimum);
    }
    if (typeof raw.maximum === 'number' && Number.isFinite(raw.maximum)) {
      n = n.max(raw.maximum);
    }
    if (typeof raw.exclusiveMinimum === 'number' && Number.isFinite(raw.exclusiveMinimum)) {
      n = n.gt(raw.exclusiveMinimum);
    }
    if (typeof raw.exclusiveMaximum === 'number' && Number.isFinite(raw.exclusiveMaximum)) {
      n = n.lt(raw.exclusiveMaximum);
    }
    return attachDescription(n, raw);
  }

  if (schemaType === 'boolean') {
    return attachDescription(z.boolean(), raw);
  }

  if (schemaType === 'array') {
    const itemSchema = raw.items !== undefined ? jsonSchemaToZodType(raw.items) : z.unknown();
    let arr = z.array(itemSchema);
    if (typeof raw.minItems === 'number' && Number.isFinite(raw.minItems)) {
      arr = arr.min(raw.minItems);
    }
    if (typeof raw.maxItems === 'number' && Number.isFinite(raw.maxItems)) {
      arr = arr.max(raw.maxItems);
    }
    return attachDescription(arr, raw);
  }

  if (schemaType === 'object' || (schemaType === undefined && isRecord(raw.properties))) {
    return convertObject(raw);
  }

  return attachDescription(z.unknown(), raw);
}

function convertObject(raw: JsonSchemaObject): z.ZodObject<z.ZodRawShape> {
  const obj = z.object(jsonSchemaObjectToZodShape(raw));
  if (raw.additionalProperties === false) return attachDescription(obj.strict(), raw);
  if (raw.additionalProperties === true || !isRecord(raw.properties)) {
    return attachDescription(obj.passthrough(), raw);
  }
  return attachDescription(obj, raw);
}

/** MCP serializes Zod's default strip policy as additionalProperties: false.
 * Register a full object and make the JSON Schema default explicit at this boundary. */
export function jsonSchemaObjectToZod(raw: JsonSchemaObject) {
  return convertObject({ additionalProperties: true, ...raw });
}

/** Convert individual fields, retaining required and optional key semantics. */
export function jsonSchemaObjectToZodShape(
  raw: Record<string, unknown>,
): Record<string, ZodTypeAny> {
  const properties = isRecord(raw.properties) ? raw.properties : {};
  const requiredSet = new Set<string>(
    Array.isArray(raw.required)
      ? raw.required.filter((item): item is string => typeof item === 'string')
      : [],
  );

  const shape: Record<string, ZodTypeAny> = {};
  for (const [key, propSchema] of Object.entries(properties)) {
    const converted = jsonSchemaToZodType(propSchema);
    shape[key] = requiredSet.has(key) ? converted : converted.optional();
  }
  return shape;
}
