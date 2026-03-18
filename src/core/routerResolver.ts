import { log } from "../utils/logger"
import { analyzeFile } from "./analyzer"
import type { FileSystem } from "./filesystem"
import { resolveNamedImport, resolveRouterFromInit } from "./importResolver"
import type {
  FileAnalysis,
  FunctionCallInfo,
  FunctionInfo,
  RouteInfo,
  RouterInfo,
  RouterNode,
} from "./internal"
import type { Parser } from "./parser"

export type { RouterNode }

interface ResolutionContext {
  projectRootUri: string
  parser: Parser
  fs: FileSystem
  visited: Set<string>
  helperVisited: Set<string>
}

/**
 * Finds the main FastAPI app or APIRouter in the list of routers.
 * If targetVariable is specified, only returns the router with that variable name.
 * Otherwise, prioritizes FastAPI apps over APIRouters.
 */
function findAppRouter(
  routers: RouterInfo[],
  targetVariable?: string,
): RouterInfo | undefined {
  if (targetVariable) {
    return routers.find((r) => r.variableName === targetVariable)
  }
  return (
    routers.find((r) => r.type === "FastAPI") ??
    routers.find((r) => r.type === "APIRouter")
  )
}

function createRouterNode(
  router: RouterInfo,
  routes: RouteInfo[],
  filePath: string,
): RouterNode {
  return {
    filePath,
    variableName: router.variableName,
    type: router.type,
    prefix: router.prefix,
    tags: router.tags,
    line: router.line,
    column: router.column,
    routes: routes.map(({ owner: _, ...rest }) => rest),
    children: [],
  }
}

function describeScope(scope?: string): string {
  return scope ?? "<module>"
}

function describeBindings(bindings: ReadonlyMap<string, string>): string {
  if (bindings.size === 0) {
    return "none"
  }

  return Array.from(bindings.entries())
    .map(([parameter, value]) => `${parameter} -> ${value}`)
    .join(", ")
}

function resolveBoundName(
  name: string,
  bindings: ReadonlyMap<string, string>,
): string {
  let resolved = name
  const seen = new Set<string>()

  while (bindings.has(resolved) && !seen.has(resolved)) {
    seen.add(resolved)
    resolved = bindings.get(resolved) ?? resolved
  }

  return resolved
}

function matchesScope(itemScope: string | undefined, scope: string | undefined) {
  return itemScope === scope
}

function createBindings(
  fn: FunctionInfo,
  call: FunctionCallInfo,
  parentBindings: ReadonlyMap<string, string>,
): Map<string, string> {
  const bindings = new Map<string, string>()

  fn.parameters.forEach((parameter, index) => {
    const positionalArg = call.positionalArgs[index]
    if (positionalArg) {
      bindings.set(parameter, resolveBoundName(positionalArg, parentBindings))
      return
    }

    const keywordArg = call.keywordArgs.find((arg) => arg.name === parameter)
    if (keywordArg) {
      bindings.set(parameter, resolveBoundName(keywordArg.value, parentBindings))
    }
  })

  return bindings
}

async function resolveFunctionReference(
  reference: string,
  analysis: FileAnalysis,
  currentFileUri: string,
  ctx: ResolutionContext,
): Promise<
  | {
      analysis: FileAnalysis
      fileUri: string
      functionInfo: FunctionInfo
    }
  | null
> {
  const { projectRootUri, parser, fs } = ctx
  log(
    `Resolving helper function reference "${reference}" from ${currentFileUri}`,
  )

  const localFunction = analysis.functions.find((fn) => fn.name === reference)
  if (localFunction) {
    log(
      `Resolved helper "${reference}" locally at ${currentFileUri}:${localFunction.line}`,
    )
    return {
      analysis,
      fileUri: currentFileUri,
      functionInfo: localFunction,
    }
  }

  const parts = reference.split(".")
  const importName = parts[0]
  const targetFunctionName = parts.length > 1 ? parts[parts.length - 1] : null

  const matchingImport = analysis.imports.find((imp) => imp.names.includes(importName))
  if (!matchingImport) {
    log(
      `No import found for helper reference "${reference}" in ${currentFileUri}`,
    )
    return null
  }

  const namedImport = matchingImport.namedImports.find(
    (ni) => (ni.alias ?? ni.name) === importName,
  )
  const originalName = namedImport?.name ?? importName
  const analyzeFileFn = (uri: string) => analyzeFile(uri, parser, fs)

  const importedFileUri = await resolveNamedImport(
    {
      modulePath: matchingImport.modulePath,
      names: [originalName],
      isRelative: matchingImport.isRelative,
      relativeDots: matchingImport.relativeDots,
    },
    currentFileUri,
    projectRootUri,
    fs,
    analyzeFileFn,
  )

  if (!importedFileUri) {
    log(
      `Failed to resolve helper import "${reference}" from module ${matchingImport.modulePath}`,
    )
    return null
  }

  const importedAnalysis = await analyzeFileFn(importedFileUri)
  if (!importedAnalysis) {
    log(`Failed to analyze helper source file ${importedFileUri}`)
    return null
  }

  const functionInfo = importedAnalysis.functions.find(
    (fn) => fn.name === (targetFunctionName ?? originalName),
  )
  if (!functionInfo) {
    log(
      `Resolved helper file ${importedFileUri}, but function "${targetFunctionName ?? originalName}" was not found`,
    )
    return null
  }

  log(
    `Resolved helper "${reference}" to ${importedFileUri}:${functionInfo.line}`,
  )

  return {
    analysis: importedAnalysis,
    fileUri: importedFileUri,
    functionInfo,
  }
}

async function processRouterRegistrations(
  analysis: FileAnalysis,
  ownerRouter: RouterNode,
  currentFileUri: string,
  ctx: ResolutionContext,
  scope?: string,
  bindings: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  log(
    `Processing router registrations for ${ownerRouter.variableName} in ${currentFileUri} (scope: ${describeScope(scope)}, bindings: ${describeBindings(bindings)})`,
  )

  const includes = analysis.includeRouters.filter(
    (inc) =>
      matchesScope(inc.scope, scope) &&
      resolveBoundName(inc.owner, bindings) === ownerRouter.variableName,
  )

  log(
    `Found ${includes.length} include_router call(s) for ${ownerRouter.variableName} in scope ${describeScope(scope)}`,
  )

  for (const include of includes) {
    log(
      `Resolving include_router: owner=${include.owner}, router=${include.router}, prefix=${include.prefix || "none"}, scope=${describeScope(include.scope)}`,
    )
    const childRouter = await resolveRouterReference(
      include.router,
      analysis,
      currentFileUri,
      ctx,
    )
    if (childRouter) {
      if (include.tags.length > 0) {
        childRouter.tags = [...new Set([...childRouter.tags, ...include.tags])]
      }
      log(
        `Resolved include_router ${include.router} -> ${childRouter.filePath} with prefix ${include.prefix || childRouter.prefix || "none"}`,
      )
      ownerRouter.children.push({
        router: childRouter,
        prefix: include.prefix,
        tags: include.tags,
      })
    } else {
      log(`Failed to resolve include_router target ${include.router}`)
    }
  }

  const mounts = analysis.mounts.filter(
    (mount) =>
      matchesScope(mount.scope, scope) &&
      resolveBoundName(mount.owner, bindings) === ownerRouter.variableName,
  )

  log(
    `Found ${mounts.length} mount call(s) for ${ownerRouter.variableName} in scope ${describeScope(scope)}`,
  )

  for (const mount of mounts) {
    log(
      `Resolving mount: owner=${mount.owner}, app=${mount.app}, path=${mount.path || "none"}, scope=${describeScope(mount.scope)}`,
    )
    const childRouter = await resolveRouterReference(
      mount.app,
      analysis,
      currentFileUri,
      ctx,
    )
    if (childRouter) {
      ownerRouter.children.push({
        router: childRouter,
        prefix: mount.path,
        tags: [],
      })
      log(`Resolved mount ${mount.app} -> ${childRouter.filePath}`)
    } else {
      log(`Failed to resolve mount target ${mount.app}`)
    }
  }

  const helperCalls = analysis.functionCalls.filter((call) => {
    if (!matchesScope(call.scope, scope)) {
      return false
    }

    const args = [
      ...call.positionalArgs,
      ...call.keywordArgs.map((arg) => arg.value),
    ].map((arg) => resolveBoundName(arg, bindings))

    return args.includes(ownerRouter.variableName)
  })

  log(
    `Found ${helperCalls.length} helper call(s) referencing ${ownerRouter.variableName} in scope ${describeScope(scope)}`,
  )

  for (const call of helperCalls) {
    const callArgs = [
      ...call.positionalArgs,
      ...call.keywordArgs.map((arg) => `${arg.name}=${arg.value}`),
    ].join(", ")
    log(
      `Following helper call ${call.functionName}(${callArgs}) from scope ${describeScope(call.scope)}`,
    )
    const resolved = await resolveFunctionReference(
      call.functionName,
      analysis,
      currentFileUri,
      ctx,
    )
    if (!resolved) {
      log(`Skipping unresolved helper call ${call.functionName}`)
      continue
    }

    const helperKey = `${resolved.fileUri}#${resolved.functionInfo.name}#${ownerRouter.variableName}`
    if (ctx.helperVisited.has(helperKey)) {
      log(`Skipping already visited helper path ${helperKey}`)
      continue
    }
    ctx.helperVisited.add(helperKey)

    const nextBindings = createBindings(resolved.functionInfo, call, bindings)
    log(
      `Descending into helper ${resolved.functionInfo.name} at ${resolved.fileUri}:${resolved.functionInfo.line} with bindings: ${describeBindings(nextBindings)}`,
    )
    await processRouterRegistrations(
      resolved.analysis,
      ownerRouter,
      resolved.fileUri,
      ctx,
      resolved.functionInfo.name,
      nextBindings,
    )
  }
}

/**
 * Builds a router graph starting from the given entry file.
 * If targetVariable is specified, only that specific app/router will be used.
 */
export async function buildRouterGraph(
  entryFileUri: string,
  parser: Parser,
  projectRootUri: string,
  fs: FileSystem,
  targetVariable?: string,
): Promise<RouterNode | null> {
  log(
    `Building router graph from ${entryFileUri}${targetVariable ? ` (target: ${targetVariable})` : ""}`,
  )
  return buildRouterGraphInternal(
    entryFileUri,
    {
      projectRootUri,
      parser,
      fs,
      visited: new Set(),
      helperVisited: new Set(),
    },
    targetVariable,
  )
}

/**
 * Internal recursive function to build the router graph.
 */
async function buildRouterGraphInternal(
  entryFileUri: string,
  ctx: ResolutionContext,
  targetVariable?: string,
): Promise<RouterNode | null> {
  const { projectRootUri, parser, fs, visited } = ctx
  // Check if file exists
  if (!(await fs.exists(entryFileUri))) {
    log(`File not found: "${entryFileUri}"`)
    return null
  }

  // Prevent infinite recursion on circular imports
  const visitedKey = `${entryFileUri}#${targetVariable ?? ""}`
  if (visited.has(visitedKey)) {
    log(`Skipping already visited: "${visitedKey}"`)
    return null
  }

  visited.add(visitedKey)

  // Helper to analyze a file with the filesystem
  const analyzeFileFn = (uri: string) => analyzeFile(uri, parser, fs)

  // Analyze the entry file
  let analysis = await analyzeFileFn(entryFileUri)
  if (!analysis) {
    log(`Failed to analyze file: "${entryFileUri}"`)
    return null
  }

  // Track current resolved URI (may change if following re-exports)
  let resolvedEntryUri = entryFileUri

  log(
    `Analyzed "${resolvedEntryUri}": ${analysis.routes.length} routes, ${analysis.routers.length} routers, ${analysis.includeRouters.length} include_router call(s), ${analysis.mounts.length} mount call(s), ${analysis.functions.length} function(s), ${analysis.functionCalls.length} call(s)`,
  )

  // Find FastAPI instantiation (filter by targetVariable if specified)
  let appRouter = findAppRouter(analysis.routers, targetVariable)

  // If no FastAPI/APIRouter found and this is an __init__.py, check for re-exports
  if (!appRouter && entryFileUri.endsWith("__init__.py")) {
    log(`No router found in ${entryFileUri}; checking __init__.py re-exports`)
    const actualRouterUri = await resolveRouterFromInit(
      entryFileUri,
      projectRootUri,
      fs,
      analyzeFileFn,
    )
    if (actualRouterUri && !visited.has(actualRouterUri)) {
      visited.add(actualRouterUri)
      const actualAnalysis = await analyzeFileFn(actualRouterUri)
      if (actualAnalysis) {
        const actualRouter = findAppRouter(actualAnalysis.routers)
        if (actualRouter) {
          log(`Resolved __init__.py re-export from ${entryFileUri} -> ${actualRouterUri}`)
          analysis = actualAnalysis
          appRouter = actualRouter
          resolvedEntryUri = actualRouterUri
        }
      }
    }
  }

  // Factory function: if the entrypoint variable (e.g. "app" from "main:app")
  // is assigned via a factory function (`app = create_app()`) rather than a direct
  // FastAPI() constructor call, static analysis can't determine the type. If routes
  // are decorated with @app.get(...) etc. though, we know it must be a FastAPI instance.
  if (
    !appRouter &&
    targetVariable &&
    analysis.routes.some((r) => r.owner === targetVariable)
  ) {
    log(
      `Using decorated routes fallback for target variable ${targetVariable} in ${entryFileUri}`,
    )
    appRouter = {
      variableName: targetVariable,
      type: "FastAPI",
      prefix: "",
      tags: [],
      line: 0,
      column: 0,
    }
  }

  // Factory function in another module: if the entrypoint variable is assigned via
  // `app = create_app()` where `create_app` is imported, follow the import to the
  // factory file and build the router graph from there. This works because
  // routerExtractor and includeRouterExtractor recurse into function bodies, so
  // `app = FastAPI()` and `app.include_router(...)` inside `create_app` are visible
  // when analyzing the factory file directly.
  if (!appRouter && targetVariable) {
    const factoryCall = analysis.factoryCalls.find(
      (fc) => fc.variableName === targetVariable,
    )
    if (factoryCall) {
      log(
        `Following factory function ${factoryCall.functionName}() for target variable ${targetVariable}`,
      )
      const matchingImport = analysis.imports.find((imp) =>
        imp.names.includes(factoryCall.functionName),
      )
      if (matchingImport) {
        const namedImport = matchingImport.namedImports.find(
          (ni) => (ni.alias ?? ni.name) === factoryCall.functionName,
        )
        const originalName = namedImport?.name ?? factoryCall.functionName
        const factoryFileUri = await resolveNamedImport(
          {
            modulePath: matchingImport.modulePath,
            names: [originalName],
            isRelative: matchingImport.isRelative,
            relativeDots: matchingImport.relativeDots,
          },
          entryFileUri,
          projectRootUri,
          fs,
          analyzeFileFn,
        )
        if (factoryFileUri && !visited.has(factoryFileUri)) {
          log(`Resolved factory function source to ${factoryFileUri}`)
          const factoryGraph = await buildRouterGraphInternal(
            factoryFileUri,
            ctx,
          )
          if (factoryGraph) {
            factoryGraph.variableName = targetVariable
            return factoryGraph
          }
        }
      }
    }
  }

  if (!appRouter) {
    log(
      `No FastAPI app or APIRouter resolved from ${entryFileUri}${targetVariable ? ` for target ${targetVariable}` : ""}`,
    )
    return null
  }

  // Find all routers included in the app
  // Only include routes that belong directly to the app (not to local APIRouters)
  const appRoutes = analysis.routes.filter(
    (r) => r.owner === appRouter.variableName,
  )
  const rootRouter = createRouterNode(appRouter, appRoutes, resolvedEntryUri)
  log(
    `Created root router node ${rootRouter.variableName} from ${resolvedEntryUri} with ${rootRouter.routes.length} direct route(s)`,
  )

  await processRouterRegistrations(analysis, rootRouter, resolvedEntryUri, ctx)

  log(
    `Finished router graph for ${rootRouter.variableName}: ${rootRouter.children.length} child router(s), ${rootRouter.routes.length} direct route(s)`,
  )

  return rootRouter
}

/**
 * Resolves a router/app reference to its RouterNode.
 * Used for include_router and mount calls.
 *
 * Handles both simple references (e.g., "router") and dotted references
 * (e.g., "api_routes.router" where api_routes is an imported module).
 */
async function resolveRouterReference(
  reference: string,
  analysis: FileAnalysis,
  currentFileUri: string,
  ctx: ResolutionContext,
): Promise<RouterNode | null> {
  const { projectRootUri, parser, fs, visited } = ctx
  log(`Resolving router reference "${reference}" from ${currentFileUri}`)
  const parts = reference.split(".")
  const moduleName = parts[0]
  // For dotted references like "api_routes.router", extract the attribute name
  const attributeName = parts.length > 1 ? parts.slice(1).join(".") : null

  // First, check if this is a local router defined in the same file
  const localRouter = analysis.routers.find(
    (r) => r.variableName === moduleName && r.type === "APIRouter",
  )
  if (localRouter) {
    log(`Resolved router reference "${reference}" locally in ${currentFileUri}`)
    // Filter routes that belong to this router (decorated with @router.method)
    const routerRoutes = analysis.routes.filter((r) => r.owner === moduleName)
    const routerNode = createRouterNode(
      localRouter,
      routerRoutes,
      currentFileUri,
    )

    // Process include_router calls owned by this router (nested routers)
    await processRouterRegistrations(analysis, routerNode, currentFileUri, ctx)

    return routerNode
  }

  // Otherwise, look for an imported router
  const matchingImport = analysis.imports.find((imp) =>
    imp.names.includes(moduleName),
  )

  if (!matchingImport) {
    log(`No import found for router reference: ${reference}`)
    return null
  }

  // Helper to analyze a file with the filesystem
  const analyzeFileFn = (uri: string) => analyzeFile(uri, parser, fs)

  // Find the original import name (in case moduleName is an alias)
  // e.g., "from .api_tokens import router as api_tokens_router"
  // moduleName = "api_tokens_router", originalName = "router"
  const namedImport = matchingImport.namedImports.find(
    (ni) => (ni.alias ?? ni.name) === moduleName,
  )
  const originalName = namedImport?.name ?? moduleName

  // Resolve the imported module to a file URI
  const importedFileUri = await resolveNamedImport(
    {
      modulePath: matchingImport.modulePath,
      names: [originalName],
      isRelative: matchingImport.isRelative,
      relativeDots: matchingImport.relativeDots,
    },
    currentFileUri,
    projectRootUri,
    fs,
    analyzeFileFn,
  )

  if (!importedFileUri) {
    log(`Could not resolve import: ${matchingImport.modulePath}`)
    return null
  }

  log(
    `Resolved router import ${matchingImport.modulePath} for reference "${reference}" -> ${importedFileUri}`,
  )

  // For dotted references (e.g., "api_routes.router"), we need to find
  // the specific attribute within the resolved module
  if (attributeName) {
    // Analyze the imported file to find the router by attribute name
    const importedAnalysis = await analyzeFileFn(importedFileUri)
    if (!importedAnalysis) {
      return null
    }

    // Find the router with the matching variable name
    const targetRouter = importedAnalysis.routers.find(
      (r) => r.variableName === attributeName,
    )
    if (targetRouter) {
      const visitedKey = `${importedFileUri}#${attributeName}`

      // Mark as visited to prevent infinite recursion
      if (visited.has(visitedKey)) {
        return null
      }
      visited.add(visitedKey)

      // Get routes belonging to this router
      const routerRoutes = importedAnalysis.routes.filter(
        (r) => r.owner === attributeName,
      )
      const routerNode = createRouterNode(
        targetRouter,
        routerRoutes,
        importedFileUri,
      )

      log(
        `Resolved dotted router reference "${reference}" to ${importedFileUri}:${targetRouter.line}`,
      )

      // Process include_router calls owned by this router (nested routers)
      await processRouterRegistrations(
        importedAnalysis,
        routerNode,
        importedFileUri,
        ctx,
      )

      return routerNode
    }
  }

  // Resolve by variable name for named imports, or fall back to full-file discovery
  const targetVarName = namedImport ? originalName : undefined
  log(
    `Delegating router reference "${reference}" to buildRouterGraphInternal on ${importedFileUri}${targetVarName ? ` (target: ${targetVarName})` : ""}`,
  )
  return buildRouterGraphInternal(importedFileUri, ctx, targetVarName)
}
