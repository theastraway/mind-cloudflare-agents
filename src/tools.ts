import { tool } from 'ai';
import { z } from 'zod';
import { MindMemory, type MindMemoryOptions } from './memory.js';

const sectionEnum = z.enum(['soul', 'user', 'rules', 'priorities', 'recent']);

/**
 * AI SDK tools that give the model MIND as its long-term memory: `mind_remember`, `mind_query`
 * and `mind_context`. Pass them to `streamText` / `generateText` in your Agent or AIChatAgent.
 * They share the MindMemory retry, queue and fail-open behaviour.
 *
 * @example
 * const result = streamText({ model, messages, tools: { ...mindTools(this.memory) } });
 */
export function mindTools(memoryOrOptions: MindMemory | MindMemoryOptions = {}) {
  const memory = memoryOrOptions instanceof MindMemory ? memoryOrOptions : new MindMemory(memoryOrOptions);
  return {
    mind_remember: tool({
      description:
        "Save something worth remembering to MIND, the user's long-term memory: a fact, preference, decision, or the outcome of a task. Stored as a private entry. Write a self-contained note with names and dates so it can be found later.",
      inputSchema: z.object({
        content: z.string().min(1).describe('What to remember, written as a complete, self-contained note.'),
        title: z.string().optional().describe('Short plain-language title.'),
        tags: z.array(z.string()).optional().describe('Optional tags.'),
      }),
      execute: async ({ content, title, tags }) => memory.remember(content, { title, tags }),
    }),
    mind_query: tool({
      description:
        "Search MIND, the user's long-term memory and knowledge graph (people, projects, decisions, past work). Call it before answering anything about the user's world. Ask a specific, full-sentence question. An empty result means the query missed, not that the thing does not exist.",
      inputSchema: z.object({
        query: z.string().min(1).describe('A specific, full-sentence question.'),
        mode: z
          .enum(['mix', 'hybrid', 'global', 'local', 'naive'])
          .optional()
          .describe('naive = exact passages, local = one entity, global = themes, mix = most complete.'),
      }),
      execute: async ({ query, mode }) => ({ context: await memory.recall(query, { mode, raw: true }) }),
    }),
    mind_context: tool({
      description:
        "Load the user's persistent context from MIND: who they are, their rules, current priorities and recent activity. Call it at the start of a task.",
      inputSchema: z.object({
        for_task: z.string().optional().describe('One or two sentences on the task, to steer what comes back.'),
        sections: z.array(sectionEnum).optional().describe('Sections to load. Defaults to all five.'),
      }),
      execute: async ({ for_task, sections }) => ({
        context: await memory.loadContext({ forTask: for_task, sections }),
      }),
    }),
  };
}
