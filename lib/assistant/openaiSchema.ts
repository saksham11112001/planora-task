/**
 * Translate the tool catalogue into the shape OpenAI's strict mode demands.
 *
 * WHY THIS FILE EXISTS AT ALL
 * ---------------------------
 * `ASSISTANT_TOOLS` in actions.ts says what the assistant can do, in terms of
 * this product: `title` is required, everything else is optional. That is the
 * contract `parseToolCall` enforces, and it should not be bent to suit a
 * vendor's JSON dialect.
 *
 * OpenAI's strict mode has a different and non-negotiable idea of "optional":
 *
 *   - EVERY property must be listed in `required`.
 *   - `additionalProperties` must be `false`.
 *   - An optional field is therefore expressed as a field that must be present
 *     and may be null: `type: ['string', 'null']`.
 *
 * So the two notions of "required" are not the same word, and conflating them
 * is how you get a 400 on every request. This module keeps the product's
 * meaning in the catalogue and produces the vendor's meaning on the way out.
 *
 * It is worth noting how exactly this inverts the Anthropic constraint this
 * code was first written against, where a nullable union was the thing to
 * avoid: there, union-typed parameters were capped at 16 per request and
 * spelling optionals as `['string','null']` put the schemas one over the line.
 * The same three schemas are legal under both rules only because the
 * catalogue and this adapter are separate.
 *
 * NULL IS SAFE HERE, AND THAT IS NOT LUCK
 * ---------------------------------------
 * `parseToolCall` treats absent, null and empty-string identically for every
 * optional field — `validDate`, `optionalId` and `optionalEnum` all open with
 * that check, and `update_task` reads a null `due_date` as "not mentioned"
 * rather than "clear it". That was already true before this adapter existed;
 * what changes is that it is now load-bearing rather than incidental, so
 * tests pin it.
 *
 * Pure and dependency-free, so it can be tested without a network or a key.
 */

/**
 * Deeply readonly, because the catalogue is declared `as const` and should
 * stay that way -- a mutable parameter type here would force an `as any` at
 * the one call site, and an `as any` there would hide exactly the kind of
 * schema mistake these types exist to catch.
 */
export interface CatalogueSchema {
  readonly type: string
  readonly additionalProperties?: boolean
  readonly properties: { readonly [k: string]: { readonly [k: string]: unknown } }
  readonly required?: readonly string[]
}

export interface CatalogueTool {
  readonly name: string
  readonly description: string
  readonly strict?: boolean
  readonly input_schema: CatalogueSchema
}

export interface OpenAIFunctionTool {
  type: 'function'
  name: string
  description: string
  strict: true
  parameters: {
    type: 'object'
    additionalProperties: false
    properties: Record<string, Record<string, unknown>>
    required: string[]
  }
}

/**
 * Make one property nullable, the way strict mode wants it.
 *
 * The enum case is the subtle one and is easy to get wrong. Widening `type` to
 * `['string','null']` is not enough on its own: `enum` restricts the value to
 * the listed members, and `null` is not one of them, so a schema that permits
 * null by type and forbids it by enum permits nothing. Null has to be added to
 * both or the field becomes impossible to leave unset — which the model would
 * resolve by inventing a value, the exact failure this whole design is built
 * to prevent.
 */
function nullable(def: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...def }

  const t = out.type
  if (typeof t === 'string') {
    out.type = t === 'null' ? t : [t, 'null']
  } else if (Array.isArray(t)) {
    out.type = t.includes('null') ? t : [...t, 'null']
  }

  if (Array.isArray(out.enum) && !out.enum.includes(null)) {
    out.enum = [...out.enum, null]
  }

  return out
}

/**
 * The catalogue, as OpenAI's Responses API wants to receive it.
 *
 * Note the flat shape — `{ type, name, description, parameters, strict }`.
 * Chat Completions nests all of that under a `function` key; Responses does
 * not, and sending the nested form there is a 400.
 */
export function toOpenAITools(catalogue: readonly CatalogueTool[]): OpenAIFunctionTool[] {
  return catalogue.map((tool) => {
    const semanticallyRequired = new Set(tool.input_schema.required ?? [])
    const properties: Record<string, Record<string, unknown>> = {}

    for (const [name, def] of Object.entries(tool.input_schema.properties)) {
      properties[name] = semanticallyRequired.has(name) ? { ...def } : nullable(def)
    }

    return {
      type: 'function' as const,
      name: tool.name,
      description: tool.description,
      strict: true as const,
      parameters: {
        type: 'object' as const,
        additionalProperties: false as const,
        properties,
        // Every property, not just the ones the product considers mandatory.
        // The distinction survives in the types above: a mandatory field is
        // non-nullable, an optional one is nullable, and both are listed here.
        required: Object.keys(properties),
      },
    }
  })
}
