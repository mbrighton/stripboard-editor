// Checks tool arguments against the small JSON Schema subset schema.ts uses
// (type, enum, minimum, minLength, required, properties, items, minItems, additionalProperties),
// so a model's malformed call gets a precise message instead of a crash.

type Schema = {
  type?: string;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  minItems?: number;
  minimum?: number;
  minLength?: number;
  additionalProperties?: boolean;
};

/** An error message, or null when the value fits. */
export function checkAgainst(input: object, value: unknown, path = "arguments"): string | null {
  const schema = input as Schema;
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return `${path} must be a string`;
      if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} must not be empty`;
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) return `${path} must be an integer`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be at least ${schema.minimum}`;
      break;
    case "array": {
      if (!Array.isArray(value)) return `${path} must be an array`;
      if (schema.minItems !== undefined && value.length < schema.minItems) return `${path} needs at least ${schema.minItems} item(s)`;
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          const err = checkAgainst(schema.items, value[i], `${path}[${i}]`);
          if (err) return err;
        }
      }
      break;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return `${path} must be an object`;
      const obj = value as Record<string, unknown>;
      for (const key of schema.required ?? []) {
        if (obj[key] === undefined) {
          // a wrong name for the same thing is the usual cause: say what the tool takes
          const known = Object.keys(schema.properties ?? {}).filter((k) => k !== "baseRevision");
          const stray = Object.keys(obj).filter((k) => !(k in (schema.properties ?? {})));
          return `${path}.${key} is required` + (stray.length > 0 ? ` (${stray.map((k) => `"${k}"`).join(", ")} is not an argument of this tool; it takes ${known.join(", ")})` : "");
        }
      }
      for (const [key, v] of Object.entries(obj)) {
        const sub = schema.properties?.[key];
        if (!sub) {
          if (schema.additionalProperties === false) return `${path}.${key} is not a known argument`;
          continue;
        }
        const err = checkAgainst(sub, v, `${path}.${key}`);
        if (err) return err;
      }
      break;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of ${schema.enum.join(", ")}`;
  return null;
}
