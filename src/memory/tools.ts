import type { Context } from "../shared/contexts.js";
import { getMemoryLines, indexAllFiles, searchMemory } from "./memory.js";
import { searchMem9, storeMem9, updateMem9, deleteMem9, isMem9Enabled } from "./mem9.js";

// ---------------------------------------------------------------------------
// Tool call handler (async — queries both local FTS5 and mem9 cloud)
// ---------------------------------------------------------------------------

export async function handleMemoryTool(
  name: string,
  input: Record<string, unknown>,
  context?: Context,
): Promise<string> {
  switch (name) {
    case "memory_search": {
      const query = input.query as string;
      const maxResults = (input.max_results as number | undefined) ?? 5;
      console.log(`[memory] search: "${query}" (max ${maxResults})`);

      // Nobody watches the folders of contexts, which come and go.
      if (context) await indexAllFiles();

      // Run local and cloud searches in parallel. The cloud has one memory for everybody.
      const [localResults, cloudResults] = await Promise.all([
        Promise.resolve(searchMemory(query, maxResults, context)),
        context ? [] : searchMem9(query, maxResults),
      ]);

      // Format local results
      const local = localResults.map((r) => ({
        source: "local" as const,
        path: r.path,
        chunkText: r.chunkText,
        startLine: r.startLine,
        endLine: r.endLine,
        score: r.score,
      }));

      // Format cloud results
      const cloud = cloudResults.map((r) => ({
        source: "mem9" as const,
        id: r.id,
        content: r.content,
        memory_type: r.memory_type,
        tags: r.tags,
      }));

      const hasLocal = local.length > 0;
      const hasCloud = cloud.length > 0;

      if (!hasLocal && !hasCloud) {
        return JSON.stringify({ results: [], message: "No matches found." });
      }

      const response: Record<string, unknown> = {};
      if (hasLocal) response.local = local;
      if (hasCloud) response.mem9 = cloud;

      return JSON.stringify(response);
    }

    case "memory_get": {
      const path = input.path as string;
      const from = input.from as number | undefined;
      const lines = input.lines as number | undefined;
      console.log(`[memory] get: ${path} from=${from ?? 1} lines=${lines ?? 50}`);

      return getMemoryLines(path, from, lines, context);
    }

    case "mem9_store": {
      const content = input.content as string;
      const metadata = input.metadata as Record<string, unknown> | undefined;
      console.log(`[mem9] store: "${content.slice(0, 80)}..."`);

      const ok = await storeMem9(content, metadata);
      return JSON.stringify({
        success: ok,
        message: ok
          ? "Memory stored in mem9 cloud (processing async)."
          : "Failed to store memory in mem9.",
      });
    }

    case "mem9_update": {
      const memoryId = input.memory_id as string;
      const content = input.content as string;
      console.log(`[mem9] update: ${memoryId}`);

      const ok = await updateMem9(memoryId, content);
      return JSON.stringify({
        success: ok,
        message: ok
          ? `Memory ${memoryId} updated.`
          : `Failed to update memory ${memoryId}.`,
      });
    }

    case "mem9_delete": {
      const memoryId = input.memory_id as string;
      console.log(`[mem9] delete: ${memoryId}`);

      const ok = await deleteMem9(memoryId);
      return JSON.stringify({
        success: ok,
        message: ok
          ? `Memory ${memoryId} deleted.`
          : `Failed to delete memory ${memoryId}.`,
      });
    }

    default:
      return JSON.stringify({ error: `Unknown memory tool: ${name}` });
  }
}
