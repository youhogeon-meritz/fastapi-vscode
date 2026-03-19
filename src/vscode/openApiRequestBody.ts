import { logWarning } from "../utils/logger"
import type { RouteDefinition } from "../core/types"

const DEFAULT_OPENAPI_PATH = "openapi.json"
const DEFAULT_OPENAPI_TIMEOUT_MS = 3000

type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

interface OpenAPISchemaObject {
  $ref?: string
  type?: string | string[]
  format?: string
  nullable?: boolean
  example?: JsonValue
  default?: JsonValue
  enum?: JsonValue[]
  const?: JsonValue
  properties?: Record<string, OpenAPISchemaObject>
  required?: string[]
  items?: OpenAPISchemaObject
  additionalProperties?: boolean | OpenAPISchemaObject
  oneOf?: OpenAPISchemaObject[]
  anyOf?: OpenAPISchemaObject[]
  allOf?: OpenAPISchemaObject[]
}

interface OpenAPIMediaTypeObject {
  schema?: OpenAPISchemaObject
  example?: JsonValue
  examples?: Record<string, { value?: JsonValue }>
}

interface OpenAPIRequestBodyObject {
  $ref?: string
  content?: Record<string, OpenAPIMediaTypeObject>
}

interface OpenAPIParameterObject {
  $ref?: string
  name?: string
  in?: "query" | "header" | "path" | "cookie"
  required?: boolean
  example?: JsonValue
  examples?: Record<string, { value?: JsonValue }>
  schema?: OpenAPISchemaObject
}

interface OpenAPIOperationObject {
  summary?: string
  requestBody?: OpenAPIRequestBodyObject
  parameters?: OpenAPIParameterObject[]
}

interface OpenAPIPathItemObject {
  parameters?: OpenAPIParameterObject[]
  get?: OpenAPIOperationObject
  post?: OpenAPIOperationObject
  put?: OpenAPIOperationObject
  patch?: OpenAPIOperationObject
  delete?: OpenAPIOperationObject
  options?: OpenAPIOperationObject
  head?: OpenAPIOperationObject
}

interface OpenAPIDocument {
  paths?: Record<string, OpenAPIPathItemObject>
  components?: {
    schemas?: Record<string, OpenAPISchemaObject>
    requestBodies?: Record<string, OpenAPIRequestBodyObject>
    parameters?: Record<string, OpenAPIParameterObject>
  }
}

export interface OpenApiParameterSample {
  name: string
  location: "query" | "header" | "path" | "cookie"
  required: boolean
  value: JsonValue
}

export interface OpenApiRequestBodyResult {
  summary: string | undefined
  bodySample: JsonValue | undefined
  contentType: string | undefined
  parameters: OpenApiParameterSample[]
  matchedOperation: boolean
}

export interface OpenApiFetchResult {
  document: OpenAPIDocument | undefined
  resolvedUrl: string
  errorMessage: string | undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

function normalizeJsonPointerSegment(value: string): string {
  return value.replace(/~1/g, "/").replace(/~0/g, "~")
}

function normalizeSchemaType(schema: OpenAPISchemaObject): string | undefined {
  if (Array.isArray(schema.type)) {
    return schema.type.find((entry) => entry !== "null")
  }

  return schema.type
}

function sampleFromFormat(format?: string): JsonValue {
  switch (format) {
    case "date":
      return "2024-01-01"
    case "date-time":
      return "2024-01-01T00:00:00Z"
    case "time":
      return "12:00:00"
    case "uuid":
      return "00000000-0000-0000-0000-000000000000"
    case "email":
      return "user@example.com"
    case "uri":
    case "url":
      return "https://example.com"
    case "binary":
      return "<binary>"
    default:
      return "string"
  }
}

function resolveRef<T>(document: OpenAPIDocument, ref: string): T | undefined {
  if (!ref.startsWith("#/")) {
    return undefined
  }

  let current: unknown = document
  for (const segment of ref.slice(2).split("/").map(normalizeJsonPointerSegment)) {
    if (!isPlainObject(current) || !(segment in current)) {
      return undefined
    }
    current = current[segment]
  }

  return current as T
}

function getFirstExampleValue(
  examples?: Record<string, { value?: JsonValue }>,
): JsonValue | undefined {
  if (!examples) {
    return undefined
  }

  for (const example of Object.values(examples)) {
    if (example.value !== undefined) {
      return example.value
    }
  }

  return undefined
}

function pickMediaType(
  content?: Record<string, OpenAPIMediaTypeObject>,
): [string, OpenAPIMediaTypeObject] | undefined {
  if (!content) {
    return undefined
  }

  const entries = Object.entries(content)
  return (
    entries.find(([mediaType]) => mediaType === "application/json") ??
    entries.find(([mediaType]) => mediaType.endsWith("+json")) ??
    entries[0]
  )
}

function mergeObjectSamples(values: JsonValue[]): JsonValue | undefined {
  const objectValues = values.filter(
    (value): value is Record<string, JsonValue> =>
      isPlainObject(value) && Object.values(value).every(() => true),
  )

  if (objectValues.length !== values.length) {
    return values[0]
  }

  return Object.assign({}, ...objectValues)
}

function generateSampleFromSchema(
  document: OpenAPIDocument,
  schema: OpenAPISchemaObject | undefined,
  seenRefs = new Set<string>(),
): JsonValue {
  if (!schema) {
    return {}
  }

  if (schema.$ref) {
    if (seenRefs.has(schema.$ref)) {
      return {}
    }

    const resolved = resolveRef<OpenAPISchemaObject>(document, schema.$ref)
    if (!resolved) {
      return {}
    }

    const nextSeenRefs = new Set(seenRefs)
    nextSeenRefs.add(schema.$ref)
    return generateSampleFromSchema(document, resolved, nextSeenRefs)
  }

  if (schema.example !== undefined) {
    return schema.example
  }
  if (schema.default !== undefined) {
    return schema.default
  }
  if (schema.const !== undefined) {
    return schema.const
  }
  if (schema.enum?.length) {
    return schema.enum[0]
  }
  if (schema.oneOf?.length) {
    return generateSampleFromSchema(document, schema.oneOf[0], seenRefs)
  }
  if (schema.anyOf?.length) {
    return generateSampleFromSchema(document, schema.anyOf[0], seenRefs)
  }
  if (schema.allOf?.length) {
    const merged = mergeObjectSamples(
      schema.allOf.map((entry) => generateSampleFromSchema(document, entry, seenRefs)),
    )
    return merged ?? {}
  }

  switch (normalizeSchemaType(schema)) {
    case "boolean":
      return true
    case "integer":
      return 0
    case "number":
      return 0
    case "string":
      return sampleFromFormat(schema.format)
    case "array":
      return [generateSampleFromSchema(document, schema.items, seenRefs)]
    case "object": {
      const properties = schema.properties ?? {}
      const sample: Record<string, JsonValue> = {}

      for (const [key, propertySchema] of Object.entries(properties)) {
        sample[key] = generateSampleFromSchema(document, propertySchema, seenRefs)
      }

      if (Object.keys(sample).length > 0) {
        return sample
      }

      if (schema.additionalProperties && schema.additionalProperties !== true) {
        return {
          additionalProp1: generateSampleFromSchema(
            document,
            schema.additionalProperties,
            seenRefs,
          ),
        }
      }

      return {}
    }
    default:
      return schema.nullable ? null : {}
  }
}

function resolveRequestBody(
  document: OpenAPIDocument,
  requestBody: OpenAPIRequestBodyObject | undefined,
): OpenAPIRequestBodyObject | undefined {
  if (!requestBody) {
    return undefined
  }

  if (!requestBody.$ref) {
    return requestBody
  }

  return resolveRef<OpenAPIRequestBodyObject>(document, requestBody.$ref)
}

function resolveParameter(
  document: OpenAPIDocument,
  parameter: OpenAPIParameterObject | undefined,
): OpenAPIParameterObject | undefined {
  if (!parameter) {
    return undefined
  }

  if (!parameter.$ref) {
    return parameter
  }

  return resolveRef<OpenAPIParameterObject>(document, parameter.$ref)
}

function mergeParameters(
  pathParameters: OpenAPIParameterObject[] = [],
  operationParameters: OpenAPIParameterObject[] = [],
): OpenAPIParameterObject[] {
  const merged = new Map<string, OpenAPIParameterObject>()

  for (const parameter of pathParameters) {
    const key = `${parameter.in ?? "unknown"}:${parameter.name ?? parameter.$ref ?? ""}`
    merged.set(key, parameter)
  }

  for (const parameter of operationParameters) {
    const key = `${parameter.in ?? "unknown"}:${parameter.name ?? parameter.$ref ?? ""}`
    merged.set(key, parameter)
  }

  return Array.from(merged.values())
}

function sampleFromParameter(
  document: OpenAPIDocument,
  parameter: OpenAPIParameterObject,
): JsonValue {
  return (
    parameter.example ??
    getFirstExampleValue(parameter.examples) ??
    generateSampleFromSchema(document, parameter.schema)
  )
}

function extractParameterSamples(
  document: OpenAPIDocument,
  pathItem: OpenAPIPathItemObject | undefined,
  operation: OpenAPIOperationObject | undefined,
): OpenApiParameterSample[] {
  const parameters = mergeParameters(pathItem?.parameters, operation?.parameters)

  return parameters
    .map((parameter) => resolveParameter(document, parameter))
    .filter((parameter): parameter is OpenAPIParameterObject => Boolean(parameter))
    .flatMap((parameter) => {
      if (!parameter.name || !parameter.in) {
        return []
      }

      return [
        {
          name: parameter.name,
          location: parameter.in,
          required: Boolean(parameter.required),
          value: sampleFromParameter(document, parameter),
        },
      ]
    })
}

function extractRequestBodyFromOperation(
  document: OpenAPIDocument,
  pathItem: OpenAPIPathItemObject | undefined,
  operation: OpenAPIOperationObject | undefined,
): OpenApiRequestBodyResult {
  const requestBody = resolveRequestBody(document, operation?.requestBody)
  const mediaTypeEntry = pickMediaType(requestBody?.content)
  if (!mediaTypeEntry) {
    return {
      summary: operation?.summary,
      bodySample: undefined,
      contentType: undefined,
      parameters: extractParameterSamples(document, pathItem, operation),
      matchedOperation: true,
    }
  }

  const [contentType, mediaType] = mediaTypeEntry
  return {
    summary: operation?.summary,
    bodySample:
      mediaType.example ??
      getFirstExampleValue(mediaType.examples) ??
      generateSampleFromSchema(document, mediaType.schema),
    contentType,
    parameters: extractParameterSamples(document, pathItem, operation),
    matchedOperation: true,
  }
}

export function sanitizeOpenApiPath(value: unknown): string {
  if (typeof value !== "string") {
    return DEFAULT_OPENAPI_PATH
  }

  const normalized = value.trim()
  return normalized || DEFAULT_OPENAPI_PATH
}

export function sanitizeOpenApiTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_OPENAPI_TIMEOUT_MS
  }

  return Math.round(value)
}

export function resolveOpenApiDocumentUrl(
  source: string,
  host: string,
): string {
  if (isHttpUrl(source)) {
    return source
  }

  return new URL(source.replace(/^\/+/, ""), `${host}/`).toString()
}

export async function fetchOpenApiDocument(
  source: string,
  host: string,
  timeoutMs: number,
): Promise<OpenApiFetchResult> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  const resolvedUrl = resolveOpenApiDocumentUrl(source, host)

  try {
    const response = await fetch(resolvedUrl, {
      signal: controller.signal,
      headers: {
        Accept: "application/json",
      },
    })

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }

    const payload = (await response.json()) as OpenAPIDocument
    return {
      document: isPlainObject(payload) ? payload : undefined,
      resolvedUrl,
      errorMessage: isPlainObject(payload)
        ? undefined
        : `Could not parse OpenAPI document from ${resolvedUrl}.`,
    }
  } catch (error) {
    const errorMessage = `Could not read OpenAPI document from ${resolvedUrl}.`
    logWarning(
      `Failed to load OpenAPI document for Open as HTTP: ${error instanceof Error ? error.message : String(error)}`,
    )
    return {
      document: undefined,
      resolvedUrl,
      errorMessage,
    }
  } finally {
    clearTimeout(timeout)
  }
}

export function extractRequestBodySampleFromOpenApi(
  document: OpenAPIDocument,
  route: RouteDefinition,
  alternatePaths: string[] = [],
): OpenApiRequestBodyResult {
  const method = route.method.toLowerCase()
  const candidates = [route.path, ...alternatePaths].filter(Boolean)

  for (const path of candidates) {
    const pathItem = document.paths?.[path]
    const operation = pathItem?.[method as keyof OpenAPIPathItemObject] as
      | OpenAPIOperationObject
      | undefined
    if (operation) {
      return extractRequestBodyFromOperation(document, pathItem, operation)
    }
  }

  return {
    summary: undefined,
    bodySample: undefined,
    contentType: undefined,
    parameters: [],
    matchedOperation: false,
  }
}