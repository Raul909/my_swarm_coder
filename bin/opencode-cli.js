#!/usr/bin/env node

const http = require('http');

const API_BASE = 'http://localhost:3000';

const args = process.argv.slice(2);
const command = args[0] || 'help';

// Terminal ASCII Colors
const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const GREEN = '\x1b[32m';
const CYAN = '\x1b[36m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const MAGENTA = '\x1b[35m';

function printHeader() {
  console.log(`\n${BOLD}${CYAN}====================================================${RESET}`);
  console.log(`${BOLD}${CYAN}   OpenCode Swarm AI CLI — Terminal Communicator${RESET}`);
  console.log(`${CYAN}   NVIDIA NIM · OpenRouter · Ollama Local Engine${RESET}`);
  console.log(`${BOLD}${CYAN}====================================================${RESET}\n`);
}

function printHelp() {
  printHeader();
  console.log(`${BOLD}Usage:${RESET} opencode <command> [options] [query]\n`);
  console.log(`${BOLD}Available Commands:${RESET}`);
  console.log(`  ${GREEN}plan <query>${RESET}     Run Tier 2 Architect Plan Mode for structured specs`);
  console.log(`  ${GREEN}build <query>${RESET}    Run Tier 1 Coder Build Mode for high-speed code generation`);
  console.log(`  ${GREEN}sync${RESET}             Ping test & sync all 9 API keys in parallel`);
  console.log(`  ${GREEN}status${RESET}           Show live key pool status & token performance metrics`);
  console.log(`  ${GREEN}models${RESET}           List available models across NIM, OpenRouter & Ollama`);
  console.log(`  ${GREEN}memory${RESET}           Inspect active session memory context & cached plan`);
  console.log(`  ${GREEN}clear${RESET}            Reset session memory & cached plan\n`);
}

async function handleSync() {
  printHeader();
  console.log(`${YELLOW}⚡ Ping testing all API keys across NIM, OpenRouter & Ollama...${RESET}\n`);

  http.get(`${API_BASE}/api/keys/health`, (res) => {
    let data = '';
    res.on('data', chunk => data += chunk);
    res.on('end', () => {
      try {
        const json = JSON.parse(data);
        if (json.success) {
          console.log(`${BOLD}Key & Provider Health Status:${RESET}`);
          json.keys.forEach(k => {
            const statusColor = k.status === 'healthy' ? GREEN : (k.status === 'cooldown' ? YELLOW : RED);
            console.log(`  ${BOLD}${k.id.padEnd(14)}${RESET} | ${k.name.padEnd(26)} | ${statusColor}${k.status.toUpperCase().padEnd(10)}${RESET} | ${k.latencyMs}ms | ${k.recommendedModel}`);
          });
          console.log(`\n${GREEN}✔ ${json.count} key instances synced successfully.${RESET}\n`);
        }
      } catch (e) {
        console.error(`${RED}Error parsing response:${RESET}`, e.message);
      }
    });
  }).on('error', err => {
    console.error(`${RED}Cannot connect to server at ${API_BASE}.${RESET} Is 'node server.js' running?`);
  });
}

async function handleStatus() {
  printHeader();
  http.get(`${API_BASE}/api/tokens/stats`, (res) => {
    let data = '';
    res.on('data', chunk => data += chunk);
    res.on('end', () => {
      try {
        const json = JSON.parse(data);
        if (json.success && json.stats) {
          const s = json.stats;
          console.log(`${BOLD}Token & Performance Metrics:${RESET}`);
          console.log(`  - Total Tokens Processed : ${BOLD}${s.totalTokens.toLocaleString()}${RESET}`);
          console.log(`  - Generation Speed (TPS)  : ${BOLD}${GREEN}${s.lastTps || 0} TPS${RESET}`);
          console.log(`  - TTFT Latency            : ${BOLD}${YELLOW}${s.lastTtftMs || 0} ms${RESET}`);
          console.log(`  - Free Credits Saved      : ${BOLD}${GREEN}$${s.estimatedSavingsUsd.toFixed(2)}${RESET}`);
          console.log(`  - Total Swarm Requests    : ${s.totalRequests}\n`);
        }
      } catch (e) {
        console.error(`${RED}Error parsing response:${RESET}`, e.message);
      }
    });
  }).on('error', err => {
    console.error(`${RED}Cannot connect to server at ${API_BASE}.${RESET}`);
  });
}

async function handleStream(mode, query) {
  if (!query) {
    console.log(`${RED}Please provide a prompt query.${RESET} Example: opencode ${mode} "Plan a Redis cache"`);
    return;
  }

  printHeader();
  console.log(`${BOLD}${MAGENTA}[Mode: ${mode.toUpperCase()}]${RESET} Prompt: "${query}"\n`);
  console.log(`${CYAN}----------------------------------------------------${RESET}`);

  const postData = JSON.stringify({
    message: query,
    mode: mode,
    model: 'meta/llama-3.1-70b-instruct'
  });

  const req = http.request(`${API_BASE}/api/chat/stream`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(postData)
    }
  }, (res) => {
    let buffer = '';
    res.on('data', chunk => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('data: ')) {
          try {
            const data = JSON.parse(trimmed.substring(6));
            if (data.type === 'meta') {
              console.log(`${BOLD}${GREEN}✔ Key Assigned: ${data.keyId} (${data.keyName})${RESET}`);
              console.log(`${CYAN}----------------------------------------------------${RESET}\n`);
            } else if (data.type === 'chunk') {
              process.stdout.write(data.content);
            } else if (data.type === 'done') {
              console.log(`\n\n${CYAN}----------------------------------------------------${RESET}`);
              console.log(`${BOLD}${GREEN}✔ Generation complete! TTFT: ${data.stats.ttftMs}ms | Speed: ${data.stats.tps} TPS${RESET}\n`);
            }
          } catch (e) {}
        }
      }
    });
  });

  req.on('error', err => {
    console.error(`${RED}Connection Error:${RESET} ${err.message}`);
  });

  req.write(postData);
  req.end();
}

// Command Router
switch (command.toLowerCase()) {
  case 'plan':
    handleStream('plan', args.slice(1).join(' '));
    break;
  case 'build':
    handleStream('build', args.slice(1).join(' '));
    break;
  case 'sync':
    handleSync();
    break;
  case 'status':
    handleStatus();
    break;
  case 'help':
  default:
    printHelp();
    break;
}
