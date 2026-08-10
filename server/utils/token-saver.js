'use strict';

const CHAR_PER_TOKEN = 4;  // rough approximation

/**
 * Middle-strip compression: preserve the head (structure) and tail (final result)
 * of a large output, dropping the noisy middle.
 *
 * Adapted from 9router's stripHistoryForContext strategy.
 */
function compress(output, { maxTokens = 2000, label = 'tool_output' } = {}) {
  if (!output || typeof output !== 'string') return output || '';
  const maxChars = maxTokens * CHAR_PER_TOKEN;
  if (output.length <= maxChars) return output;

  const headSize = Math.floor(maxChars * 0.4);
  const tailSize = Math.floor(maxChars * 0.4);
  const head = output.substring(0, headSize);
  const tail = output.substring(output.length - tailSize);
  const droppedChars = output.length - headSize - tailSize;
  const droppedTokens = Math.round(droppedChars / CHAR_PER_TOKEN);

  return `${head}\n\n[… ${droppedChars.toLocaleString()} chars (~${droppedTokens.toLocaleString()} tokens) truncated from ${label} …]\n\n${tail}`;
}

/**
 * Strip known noise patterns from tool output before compression.
 * Targets npm progress bars, ANSI codes, repeated blank lines.
 */
function denoise(output) {
  if (!output || typeof output !== 'string') return output || '';
  return output
    .replace(/\x1b\[[0-9;]*m/g, '')                // ANSI escape codes
    .replace(/^(npm (?:warn|notice|http).*\n)+/gm, '')  // npm noise lines
    .replace(/\n{3,}/g, '\n\n');                    // collapse blank runs
}

/** Full pipeline: denoise then compress. */
function compressToolOutput(output, opts = {}) {
  return compress(denoise(output), opts);
}

module.exports = { compress, denoise, compressToolOutput };
