import * as vscode from "vscode"
import type { HTTPMethod, RouteDefinition } from "../core/types"
import {
  extractRequestBodySampleFromOpenApi,
  fetchOpenApiDocument,
  type OpenApiParameterSample,
  sanitizeOpenApiPath,
  sanitizeOpenApiTimeout,
} from "./openApiRequestBody"
import { resolveConfiguredRoutePath } from "./routePath"

const DEFAULT_HTTP_HOST = "http://localhost:8000"

function normalizeHttpMethod(method: RouteDefinition["method"]): HTTPMethod {
  return method === "WEBSOCKET" ? "GET" : method
}

export function sanitizeHttpHeaders(
  value: unknown,
): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {}
  }

  const headers: Record<string, string> = {}
  for (const [key, headerValue] of Object.entries(value)) {
    const normalizedKey = key.trim()
    if (!normalizedKey || typeof headerValue !== "string") {
      continue
    }

    headers[normalizedKey] = headerValue
  }

  return headers
}

export function sanitizeHttpHost(value: unknown): string {
  if (typeof value !== "string") {
    return DEFAULT_HTTP_HOST
  }

  const normalizedHost = value.trim().replace(/\/+$/, "")
  return normalizedHost || DEFAULT_HTTP_HOST
}

function formatParameterValue(value: unknown): string {
  if (typeof value === "string") {
    return value
  }

  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  ) {
    return String(value)
  }

  return JSON.stringify(value)
}

function applyParameterSamplesToPath(
  path: string,
  parameters: OpenApiParameterSample[],
): string {
  let nextPath = path || "/"

  for (const parameter of parameters) {
    if (parameter.location === "path") {
      nextPath = nextPath.replaceAll(
        `{${parameter.name}}`,
        encodeURIComponent(formatParameterValue(parameter.value)),
      )
    }
  }

  const [pathPart, queryPart = ""] = nextPath.split("?", 2)
  const searchParams = new URLSearchParams(queryPart)

  for (const parameter of parameters) {
    if (parameter.location !== "query") {
      continue
    }

    searchParams.append(parameter.name, formatParameterValue(parameter.value))
  }

  const serializedQuery = searchParams.toString()
  return serializedQuery ? `${pathPart}?${serializedQuery}` : pathPart
}

function buildCommentLines(
  route: RouteDefinition,
  optionalParameters: OpenApiParameterSample[],
): string[] {
  const lines: string[] = []

  const docLines = (route.docstring ?? "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line, _unused, allLines) => line.length > 0 || allLines.length === 1)

  if (docLines.length > 0) {
    for (const docLine of docLines) {
      lines.push(docLine.length > 0 ? `# ${docLine}` : "#")
    }
  }

  const parameterLines = optionalParameters.map(
    (parameter) => `# ${parameter.name}=${formatParameterValue(parameter.value)}`,
  )

  if (docLines.length > 0 && parameterLines.length > 0) {
    lines.push("#")
  }

  lines.push(...parameterLines)

  return lines
}

export function buildHttpRequestContent(
  route: RouteDefinition,
  host = DEFAULT_HTTP_HOST,
  headers: Record<string, string> = {},
  bodySample?: unknown,
  titleComment?: string,
  commentLines: string[] = [],
  bodyCommentLines: string[] = [],
): string {
  const method = normalizeHttpMethod(route.method)
  const path = route.path || "/"
  const normalizedHost = sanitizeHttpHost(host)
  const lines: string[] = []

  if (titleComment) {
    lines.push(`# ${titleComment}`)
  }

  lines.push(`${method} ${normalizedHost}${path}`)

  lines.push(...commentLines)

  for (const [headerName, headerValue] of Object.entries(headers)) {
    lines.push(`${headerName}: ${headerValue}`)
  }

  if (bodySample !== undefined || bodyCommentLines.length > 0) {
    lines.push("")
  }

  if (bodySample !== undefined) {
    lines.push(JSON.stringify(bodySample, null, 2))
  } else {
    lines.push(...bodyCommentLines)
  }

  return lines.join("\n")
}

export async function openRouteAsHttpDocument(
  route: RouteDefinition,
): Promise<void> {
  const config = vscode.workspace.getConfiguration("fastapi")
  const host = sanitizeHttpHost(config.get("httpHost", DEFAULT_HTTP_HOST))
  const headers = sanitizeHttpHeaders(config.get("httpHeaders", {}))
  const openApiPath = sanitizeOpenApiPath(config.get("openApiPath", "openapi.json"))
  const openApiTimeout = sanitizeOpenApiTimeout(config.get("openApiTimeout", 3000))
  const resolvedRoute = { ...route, path: resolveConfiguredRoutePath(route) }
  const openApiResult = await fetchOpenApiDocument(openApiPath, host, openApiTimeout)
  const { summary, bodySample, contentType, parameters, matchedOperation } = openApiResult.document
    ? extractRequestBodySampleFromOpenApi(
        openApiResult.document,
        route,
        [resolvedRoute.path],
      )
    : {
        summary: undefined,
        bodySample: undefined,
        contentType: undefined,
        parameters: [],
        matchedOperation: false,
      }
  const requiredUrlParameters = parameters.filter(
    (parameter) =>
      parameter.required &&
      (parameter.location === "path" || parameter.location === "query"),
  )
  const optionalCommentParameters = parameters.filter(
    (parameter) => !parameter.required,
  )
  const requestPath = applyParameterSamplesToPath(
    resolvedRoute.path,
    requiredUrlParameters,
  )
  const commentLines = buildCommentLines(route, optionalCommentParameters)
  const bodyCommentLines: string[] = []
  if (openApiResult.errorMessage) {
    bodyCommentLines.push(`# ${openApiResult.errorMessage}`)
  } else if (!matchedOperation) {
    bodyCommentLines.push(
      `# No OpenAPI operation was found for ${route.method} ${resolvedRoute.path}.`,
    )
  }
  if (
    contentType &&
    !Object.keys(headers).some((headerName) => headerName.toLowerCase() === "content-type")
  ) {
    headers["Content-Type"] = contentType
  }
  const content = buildHttpRequestContent(
    { ...resolvedRoute, path: requestPath },
    host,
    headers,
    bodySample,
    summary,
    commentLines,
    bodyCommentLines,
  )
  const document = await vscode.workspace.openTextDocument({
    language: "http",
    content,
  })

  await vscode.window.showTextDocument(document, {
    preview: false,
  })
}