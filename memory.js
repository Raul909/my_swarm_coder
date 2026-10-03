const fs = require('fs');
const path = require('path');

const SWARM_DIR = require('./server/paths').STATE_DIR;
const MEMORY_FILE = path.join(SWARM_DIR, 'memory.json');

class MemoryPipeline {
  constructor() {
    this.memory = {
      projectContext: {
        name: 'OpenCode NIM Swarm',
        workspace: __dirname,
        conventions: [
          "Always maintain concise, precise technical code output",
          "Zero meta-commentary on internal system mechanics",
          "Use modular functions with error checking",
          "Follow high performance SSE streaming guidelines"
        ]
      },
      lastCachedPlan: null,
      taskHistory: [],
      learnedRules: [],
      activeChecklist: []
    };
    this.init();
  }

  init() {
    try {
      if (!fs.existsSync(SWARM_DIR)) {
        fs.mkdirSync(SWARM_DIR, { recursive: true });
      }
      if (fs.existsSync(MEMORY_FILE)) {
        const data = fs.readFileSync(MEMORY_FILE, 'utf8');
        this.memory = { ...this.memory, ...JSON.parse(data) };
      } else {
        this.save();
      }
    } catch (e) {
      console.error("[MemoryPipeline] Error initializing memory file:", e);
    }
  }

  save() {
    try {
      if (!fs.existsSync(SWARM_DIR)) {
        fs.mkdirSync(SWARM_DIR, { recursive: true });
      }
      fs.writeFileSync(MEMORY_FILE, JSON.stringify(this.memory, null, 2), 'utf8');
    } catch (e) {
      console.error("[MemoryPipeline] Error saving memory file:", e);
    }
  }

  setLastPlan(planText) {
    this.memory.lastCachedPlan = {
      timestamp: new Date().toISOString(),
      planText
    };
    this.save();
  }

  getLastPlan() {
    return this.memory.lastCachedPlan;
  }

  clearSession() {
    this.memory.taskHistory = [];
    this.memory.lastCachedPlan = null;
    this.memory.activeChecklist = [];
    this.save();
  }

  recordTask(role, query, responseSummary, tokens = 0) {
    this.memory.taskHistory.push({
      timestamp: new Date().toISOString(),
      role,
      query: query.substring(0, 300),
      responseSummary: responseSummary.substring(0, 300),
      tokens
    });
    if (this.memory.taskHistory.length > 50) {
      this.memory.taskHistory = this.memory.taskHistory.slice(-50);
    }
    this.save();
  }

  addLearnedRule(rule) {
    if (!this.memory.learnedRules.includes(rule)) {
      this.memory.learnedRules.push(rule);
      this.save();
    }
  }

  updateChecklist(items) {
    this.memory.activeChecklist = items;
    this.save();
  }

  getContextHeader(mode = 'plan') {
    const rules = this.memory.learnedRules.length > 0
      ? `\n- Learned Conventions:\n  ${this.memory.learnedRules.join('\n  ')}`
      : '';
    const recentTasks = this.memory.taskHistory.slice(-3).map(t => `[${t.role}] ${t.query}`).join(' | ');
    const historyContext = recentTasks ? `\n- Recent Context: ${recentTasks}` : '';

    let cachedPlanContext = '';
    if (mode === 'build' && this.memory.lastCachedPlan) {
      cachedPlanContext = `\n- ACTIVE CACHED PLAN DIRECTIVE:\n${this.memory.lastCachedPlan.planText.substring(0, 1500)}`;
    }

    return `[SESSION MEMORY & CONTEXT PIPELINE]
- Project Root: ${this.memory.projectContext.workspace}
- Conventions: ${this.memory.projectContext.conventions.join('; ')}${rules}${historyContext}${cachedPlanContext}
`;
  }

  getMemoryState() {
    return this.memory;
  }
}

module.exports = new MemoryPipeline();
