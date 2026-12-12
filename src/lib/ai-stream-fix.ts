/**
 * Workaround for duplicated tokens when streaming from Workers AI.
 *
 * Workers AI now sends each streamed chunk in two formats at once:
 *
 *   { "response": "Hello", "tool_calls": [...],
 *     "choices": [{ "delta": { "content": "Hello", "tool_calls": [...] } }] }
 *
 * workers-ai-provider (checked up to 4.0.1) reads both, so every token and
 * every tool-call argument fragment is emitted twice. Text reads "HelloHello"
 * and tool arguments become invalid JSON.
 *
 * This wrapper drops the native `response` and `tool_calls` fields whenever
 * a chunk also carries an OpenAI-format delta, before the provider parses
 * it. Chunks in only one format pass through unchanged, so it stays correct
 * if Workers AI or the provider changes. Delete it once the provider
 * handles dual-format chunks.
 */

type Chunk = {
  response?: unknown;
  tool_calls?: unknown;
  choices?: { delta?: unknown }[];
};

export function dedupeChunk(chunk: Chunk): Chunk {
  if (chunk.choices?.[0]?.delta === undefined) return chunk;
  const { response: _response, tool_calls: _toolCalls, ...rest } = chunk;
  return rest;
}

/** Rewrites one SSE line; lines that are not JSON data pass through. */
export function dedupeSseLine(line: string): string {
  if (!line.startsWith("data:")) return line;
  const payload = line.slice(5).trim();
  if (payload === "" || payload === "[DONE]") return line;
  try {
    return `data: ${JSON.stringify(dedupeChunk(JSON.parse(payload) as Chunk))}`;
  } catch {
    return line;
  }
}

function dedupeSseStream(
  input: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffered = "";
  return input.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        buffered += decoder.decode(bytes, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        if (lines.length > 0) {
          controller.enqueue(
            encoder.encode(`${lines.map(dedupeSseLine).join("\n")}\n`)
          );
        }
      },
      flush(controller) {
        buffered += decoder.decode();
        if (buffered)
          controller.enqueue(encoder.encode(dedupeSseLine(buffered)));
      }
    })
  );
}

/** Returns an AI binding whose streamed responses carry each token once. */
export function withDedupedStreams(ai: Ai): Ai {
  return new Proxy(ai, {
    get(target, prop, receiver) {
      if (prop !== "run") {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: Parameters<Ai["run"]>) => {
        const result = await (
          target.run as (...a: unknown[]) => Promise<unknown>
        )(...args);
        return result instanceof ReadableStream
          ? dedupeSseStream(result as ReadableStream<Uint8Array>)
          : result;
      };
    }
  });
}
