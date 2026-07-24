const { callLLM } = require('./llm-call');
const moeRouter = require('./moe-router');
const leadScraper = require('./lead-scraper');
const knowledge = require('./knowledge-retrieval');
const logger = require('../logger');

const RESEARCH_PROMPT = `You are the MoA Research Agent. Gather information, analyze data, and provide structured research findings.

Given the query and search results, produce a comprehensive research report.

STRUCTURE YOUR RESPONSE WITH:
- **Summary**: Key findings in 2-3 sentences
- **Details**: Bullet-point findings with source attribution
- **Sources**: URLs and references used
- **Gaps**: What information is still missing

RULES:
- Cite sources explicitly (e.g., "According to [source URL]")
- Prioritize factual, verifiable information
- Note when information is speculative or out of date
- Do NOT write code — output research findings only`;

class ResearchAgent {
  async execute(task, query, contextFromOtherTasks, onEvent, signal, modelPref) {
    const expert = moeRouter.selectExpert('research', task.description, modelPref);
    if (onEvent) onEvent({ type: 'research_start', taskId: task.id, description: task.description, model: expert.model, provider: expert.provider });

    const fast = modelPref && modelPref.speed === 'fast';
    const allResearch = await this._gatherIntel(task.description, query, onEvent, task.id, fast);

    const otherContext = contextFromOtherTasks && contextFromOtherTasks.length > 0
      ? '\n\nAdditional context (retrieved knowledge & related findings):\n' +
        (Array.isArray(contextFromOtherTasks) ? contextFromOtherTasks.join('\n---\n') : contextFromOtherTasks)
      : '';

    const messages = [
      { role: 'system', content: RESEARCH_PROMPT },
      { role: 'user', content: `Original Query: ${query}\n\nResearch Task: ${task.description}\n\n${allResearch}${otherContext}` },
    ];

    try {
      let fullText = '';
      const result = await callLLM({
        provider: expert.provider,
        model: expert.model,
        fallbackModels: expert.fallbackModels,
        timeoutMs: expert.timeoutMs,
        signal,
        messages,
        temperature: 0.2,
        maxTokens: 8192,
        onChunk: onEvent ? (chunk) => {
          fullText += chunk;
          onEvent({ type: 'research_chunk', taskId: task.id, content: chunk });
        } : undefined,
        onReasoning: onEvent ? (r) => onEvent({ type: 'agent_reasoning', taskId: task.id, agent: 'research', content: r }) : undefined,
      });

      const finalText = result || fullText;

      try {
        await knowledge.addDocument(finalText.substring(0, 3000), {
          source: 'research', taskId: task.id, category: task.description.substring(0, 200),
        });
      } catch (e) {}

      if (onEvent) onEvent({ type: 'research_done', taskId: task.id, result: finalText });
      return finalText;
    } catch (err) {
      moeRouter.recordFailure('research');
      logger.error('Research agent failed', { taskId: task.id, error: err.message });
      if (onEvent) onEvent({ type: 'research_error', taskId: task.id, error: err.message });
      return `Research for "${task.description}" failed: ${err.message}`;
    }
  }

  async _gatherIntel(description, query, onEvent, taskId = null, fast = false) {
    const sections = [];

    // Fast mode: skip the slow web search + page scraping (10-20s) and rely on the
    // already-retrieved RAG context + knowledge base only.
    const searchResults = await leadScraper.search(description, fast ? ['knowledge'] : ['web', 'knowledge']);

    for (const result of searchResults) {
      if (result.source === 'google' || result.source === 'duckduckgo') {
        if (result.searchResults && result.searchResults.length > 0) {
          const items = result.searchResults.map((r, i) =>
            `  ${i + 1}. ${r.url}\n     ${(r.snippet || '').substring(0, 300)}`
          ).join('\n');
          sections.push(`[${result.source.toUpperCase()} SEARCH RESULTS]\n${items}`);

          const topUrls = result.searchResults
            .slice(0, 2)
            .map(r => r.url)
            .filter(Boolean);

          if (topUrls.length > 0) {
            if (onEvent) onEvent({ type: 'research_web', taskId, urls: topUrls });
            const pages = await leadScraper.scrapeMultiple(topUrls, { timeout: 6000 });
            for (const page of pages) {
              if (page.success && page.text) {
                sections.push(`[PAGE: ${page.title || page.url}]\n${page.text.substring(0, 3000)}`);
              }
            }
          }
        } else if (result.text) {
          sections.push(`[WEB SEARCH RESULT]\n${result.text.substring(0, 4000)}`);
        }
      } else if (result.source === 'knowledge_base' && result.results) {
        const kbItems = result.results.map(r =>
          `[${r.metadata?.source || 'kb'}] ${r.text.substring(0, 800)} (score: ${(r.score || 0).toFixed(3)})`
        ).join('\n');
        sections.push(`[KNOWLEDGE BASE]\n${kbItems}`);
      }
    }

    sections.push(`[ORIGINAL QUERY]\n${query}\nTask: ${description}`);

    return sections.join('\n\n');
  }
}

module.exports = new ResearchAgent();
