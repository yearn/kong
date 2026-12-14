import { GraphQLError, type SelectionSetNode, type ValidationRule } from 'graphql'

const maxFields = 250
const maxRootFields = 16
const maxDepth = 12

export const limitQueryWork: ValidationRule = (context) => ({
  OperationDefinition(operation) {
    let fields = 0
    let rootFields = 0
    let selectionsVisited = 0
    const visiting = new Set<string>()

    function withinBudget(selectionSet: SelectionSetNode, depth: number): boolean {
      if (depth > maxDepth) return false

      return selectionSet.selections.every((selection) => {
        if (++selectionsVisited > maxFields * 4) return false
        if (selection.kind === 'Field') {
          if (++fields > maxFields || (depth === 1 && ++rootFields > maxRootFields)) return false
          return !selection.selectionSet || withinBudget(selection.selectionSet, depth + 1)
        }
        if (selection.kind === 'InlineFragment') return withinBudget(selection.selectionSet, depth)

        const name = selection.name.value
        if (visiting.has(name)) return false
        const fragment = context.getFragment(name)
        if (!fragment) return true // GraphQL's standard validation reports unknown fragments.
        visiting.add(name)
        const allowed = withinBudget(fragment.selectionSet, depth)
        visiting.delete(name)
        return allowed
      })
    }

    // Introspection runs only where route.ts enables it, and Sandbox's standard query nests past maxDepth.
    const introspectionOnly = operation.selectionSet.selections.every((selection) =>
      selection.kind === 'Field' && (selection.name.value === '__schema' || selection.name.value === '__type'))
    if (!introspectionOnly && !withinBudget(operation.selectionSet, 1)) {
      context.reportError(new GraphQLError('GraphQL operation exceeds the query budget.', { nodes: operation }))
    }
  }
})

export const maxRequestBytes = 64 * 1024

export async function readLimitedBody(body: ReadableStream<Uint8Array>): Promise<string | undefined> {
  let bytes = 0
  const limited = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength
      if (bytes > maxRequestBytes) {
        controller.error(new Error('GraphQL request body too large'))
        return
      }
      controller.enqueue(chunk)
    }
  }))
  return new Response(limited).text().catch((error: unknown) => {
    if (bytes > maxRequestBytes) return undefined
    throw error
  })
}
