import type { z } from 'zod'
export type AdapterTool = {
  name: string
  description: string
  schema: z.ZodObject
  run: (params: unknown) => Promise<unknown>
  order?: boolean
}

export function tool<S extends z.ZodObject>(
  name: string,
  description: string,
  schema: S,
  run: (value: z.output<S>) => Promise<unknown>,
  order = false
): AdapterTool {
  return { name, description, schema, order, run: (value) => run(schema.parse(value)) }
}
