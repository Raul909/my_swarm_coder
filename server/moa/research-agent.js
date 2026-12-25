const { runWorker } = require('./worker');
const leadScraper = require('./lead-scraper');
const knowledge = require('./knowledge-retrieval');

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
  async execute(task, query, context, onEvent, signal, modelPref) {
    const fast = modelPref && modelPref.speed === 'fast';
    const scope = { projectId: (context && context.projectId) || null };
    const out = await runWorker({
      agent: 'research', system: RESEARCH_PROMPT, temperature: 0.2, maxTokens: 8192,
      gather: () => this._gatherIntel(task.description, onEvent, task.id, fast, scope),
    }, task, query, context, onEvent, signal, modelPref);
    // Kept for later runs in the same project. The answer does not wait for it.
    knowledge.addDocument(out.text.substring(0, 3000), {
      source: 'research', taskId: task.id, category: task.description.substring(0, 200),
    }, scope).catch(() => {});
    return out;
  }

  async _gatherIntel(description, onEvent, taskId, fast, scope) {
    const sections = [];

    // Fast mode: skip the slow web search + page scraping (10-20s) and rely on the
    // already-retrieved RAG context + knowledge base only.
    const searchResults = await leadScraper.search(description, fast ? ['knowledge'] : ['web', 'knowledge'], scope);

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
            onEvent({ type: 'research_web', taskId, urls: topUrls });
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

    return sections.join('\n\n');
  }
}

module.exports = new ResearchAgent();
