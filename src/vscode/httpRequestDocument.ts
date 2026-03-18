import * as vscode from "vscode"
import type { HTTPMethod, RouteDefinition } from "../core/types"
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

export function buildHttpRequestContent(
  route: RouteDefinition,
  host = DEFAULT_HTTP_HOST,
  headers: Record<string, string> = {},
): string {
  const method = normalizeHttpMethod(route.method)
  const path = route.path || "/"
  const normalizedHost = sanitizeHttpHost(host)
  const lines = [`${method} ${normalizedHost}${path}`]

  for (const [headerName, headerValue] of Object.entries(headers)) {
    lines.push(`${headerName}: ${headerValue}`)
  }

  if (["POST", "PUT", "PATCH"].includes(method)) {
    lines.push("", "{}")
  }

  return lines.join("\n")
}

export async function openRouteAsHttpDocument(
  route: RouteDefinition,
): Promise<void> {
  const config = vscode.workspace.getConfiguration("fastapi")
  const host = sanitizeHttpHost(config.get("httpHost", DEFAULT_HTTP_HOST))
  const headers = sanitizeHttpHeaders(config.get("httpHeaders", {}))
  const content = buildHttpRequestContent(
    { ...route, path: resolveConfiguredRoutePath(route) },
    host,
    headers,
  )
  const document = await vscode.workspace.openTextDocument({
    language: "http",
    content,
  })

  await vscode.window.showTextDocument(document, {
    preview: false,
  })
}