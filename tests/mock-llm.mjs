/**
 * Keyless mock adapter for the exact routes exercised by the Orchestrator
 * smoke: `a6-deepseek-flash`, `gemini-4-neon`, and `anthropic`.
 *
 * It serves every request locally: auxiliary requests get a short text
 * answer; a writing child with a `write` tool gets one write call for the
 * fixture target followed by a final text answer; a read-only reviewer child
 * gets one `read` call for the sample file followed by a final text answer;
 * and the parent gets a plain text answer so completion notices cannot escape
 * to a real provider. Nothing leaves the process.
 */

async function* textChunks(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
}

async function* toolCallChunks(id, name, args) {
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id, name, arguments: args },
  }
}

/**
 * Create a mock adapter instance.
 * @param LlmAdapter - runtime `LlmAdapter` base class from `@deepseek-ai/dsh-llm`.
 * @param options - fixture paths, content, request log, and advertised catalogs.
 * @returns adapter instance ready for `ctx.llm.registerAdapter([...], adapter)`.
 */
export function createMockAdapter(LlmAdapter, options) {
  const { targetPath, samplePath, content, requests, catalogs = {} } = options
  return new (class extends LlmAdapter {
    listModels(provider) {
      return Promise.resolve((catalogs[provider] ?? []).map(model => ({ provider, ...model })))
    }

    async *stream(request) {
      request.signal?.throwIfAborted?.()
      const toolNames = (request.tools ?? []).map(tool => tool.name).sort()
      const hasToolResult = request.messages.some(message => message.role === 'tool')
      const isWriterChild = toolNames.includes('write')
      const isReviewerChild = !isWriterChild
        && !toolNames.includes('subagent')
        && !toolNames.includes('subagent_review')
        && toolNames.includes('read')
      const record = {
        provider: request.provider,
        model: request.model,
        purpose: request.purpose ?? null,
        sessionId: request.sessionId ?? null,
        roles: request.messages.map(message => message.role),
        toolNames,
        hasToolResult,
        action: null,
      }
      requests.push(record)

      if (request.purpose !== undefined) {
        record.action = 'purpose-text'
        yield* textChunks('Mock title')
        yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 2 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }

      if (request.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('TEST_WORKFLOW_CHILD:'))) {
        record.action = 'workflow-child'
        yield* textChunks('Workflow child result.')
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }

      if (hasToolResult) {
        record.action = isWriterChild
          ? 'writer-final'
          : isReviewerChild ? 'reviewer-final' : 'parent-final'
        yield* textChunks(
          isWriterChild
            ? 'Wrote the requested fixture file.'
            : isReviewerChild ? 'Reviewed the requested sample file.' : 'Acknowledged the child result.',
        )
        yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 6 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }

      if (isWriterChild) {
        record.action = 'writer-write'
        const args = JSON.stringify({ file_path: targetPath, content })
        yield* toolCallChunks('mock_call_write_1', 'write', args)
        yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 6 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      if (isReviewerChild) {
        record.action = 'reviewer-read'
        const args = JSON.stringify({ file_path: samplePath })
        yield* toolCallChunks('mock_call_read_1', 'read', args)
        yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 6 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      record.action = 'parent-text'
      yield* textChunks('Mock parent response.')
      yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 6 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })()
}
