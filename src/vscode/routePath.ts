import * as vscode from "vscode"
import {
  applyPathPlaceholderSubstitutions,
  sanitizePathPlaceholderSubstitutions,
} from "../core/pathUtils"
import type { RouteDefinition } from "../core/types"

export function getConfiguredPathPlaceholderSubstitutions(
  resource: string | vscode.Uri,
): Record<string, string> {
  const target = typeof resource === "string" ? vscode.Uri.file(resource) : resource
  const config = vscode.workspace.getConfiguration("fastapi", target)
  return sanitizePathPlaceholderSubstitutions(
    config.get("pathPlaceholderSubstitutions", {}),
  )
}

export function resolveConfiguredPath(
  path: string,
  resource: string | vscode.Uri,
): string {
  return applyPathPlaceholderSubstitutions(
    path || "/",
    getConfiguredPathPlaceholderSubstitutions(resource),
  )
}

export function resolveConfiguredRoutePath(route: RouteDefinition): string {
  return resolveConfiguredPath(route.path || "/", route.location.filePath)
}