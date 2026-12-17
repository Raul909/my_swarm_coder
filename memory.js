const fs = require('fs');
const path = require('path');
const { readJson, writeJsonAtomic, isCorrupt, acknowledgeCorrupt } = require('./server/utils/atomic-json');

const SWARM_DIR = require('./server/paths').STATE_DIR;
const MEMORY_FILE = path.join(SWARM_DIR, 'memory.json');

// The per-user part of the memory. The top level of the file holds the bucket of the local
// user (not signed in, or the admin account), exactly as before, so an old file still loads.
// Every other signed-in account has its own bucket under `owners`, so one user's tasks and
// plans never reach another user's prompts (bug V-26).
const blankBucket = () => ({ lastCachedPlan: null, taskHistory: [], learnedRules: [], activeChecklist: [] });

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
      ...blankBucket(),
      owners: {}
    };
    // True when the file on disk could not be read at start: what we hold is then only the
    // defaults, so a save must not replace the user's (damaged but kept) file with them.
    this._unreadable = false;
    this.init();
  }

  init() {
    try {
      if (!fs.existsSync(SWARM_DIR)) {
        fs.mkdirSync(SWARM_DIR, { recursive: true });
      }
      if (fs.existsSync(MEMORY_FILE)) {
        // A file that does not parse is copied to memory.json.bad and never overwritten (bug V-09).
        const data = readJson(MEMORY_FILE, null);
        if (data && typeof data === 'object') this.memory = { ...this.memory, ...data, owners: { ...(data.owners || {}) } };
        else if (isCorrupt(MEMORY_FILE)) {
          this._unreadable = true;
          console.error('[MemoryPipeline] memory.json could not be read; a copy was kept as memory.json.bad and it will not be overwritten');
        }
      } else {
        this.save();
      }
    } catch (e) {
      console.error("[MemoryPipeline] Error initializing memory file:", e);
    }
  }

  save() {
    try {
      if (this._unreadable) return;
      // The file was fine when we loaded it. If it has been damaged since, keep a copy of the
      // damage (.bad) before the good in-memory state replaces it.
      if (fs.existsSync(MEMORY_FILE)) {
        readJson(MEMORY_FILE, null);
        if (isCorrupt(MEMORY_FILE)) acknowledgeCorrupt(MEMORY_FILE);
      }
      writeJsonAtomic(MEMORY_FILE, this.memory);
    } catch (e) {
      console.error("[MemoryPipeline] Error saving memory file:", e);
    }
  }

  /** Write the state now. Called when the server shuts down. */
  flush() { this.save(); }

  /** The bucket for an owner: null/undefined is the local user (the top level of the file). */
  _bucket(owner) {
    if (!owner) return this.memory;
    const owners = this.memory.owners || (this.memory.owners = {});
    if (!owners[owner]) owners[owner] = blankBucket();
    return owners[owner];
  }

  setLastPlan(planText, owner) {
    this._bucket(owner).lastCachedPlan = {
      timestamp: new Date().toISOString(),
      planText
    };
    this.save();
  }

  getLastPlan(owner) {
    return this._bucket(owner).lastCachedPlan;
  }

  clearSession(owner) {
    const b = this._bucket(owner);
    b.taskHistory = [];
    b.lastCachedPlan = null;
    b.activeChecklist = [];
    this.save();
  }

  recordTask(role, query, responseSummary, tokens = 0, owner) {
    const b = this._bucket(owner);
    b.taskHistory.push({
      timestamp: new Date().toISOString(),
      role,
      query: query.substring(0, 300),
      responseSummary: responseSummary.substring(0, 300),
      tokens
    });
    if (b.taskHistory.length > 50) {
      b.taskHistory = b.taskHistory.slice(-50);
    }
    this.save();
  }

  addLearnedRule(rule, owner) {
    const b = this._bucket(owner);
    if (!b.learnedRules.includes(rule)) {
      b.learnedRules.push(rule);
      this.save();
    }
  }

  updateChecklist(items, owner) {
    this._bucket(owner).activeChecklist = items;
    this.save();
  }

  /**
   * The memory block for a system prompt.
   * `recent: false` leaves out the last tasks. Those change after every reply, so a prompt that
   * carries them can never match the reply cache; the cache key is built without them (bug C-10).
   * `project` describes the open folder (projects.outline); empty when none is open.
   */
  getContextHeader(mode = 'plan', owner, { recent = true, project = '' } = {}) {
    const b = this._bucket(owner);
    const rules = b.learnedRules.length > 0
      ? `\n- Learned Conventions:\n  ${b.learnedRules.join('\n  ')}`
      : '';
    const recentTasks = recent ? b.taskHistory.slice(-3).map(t => `[${t.role}] ${t.query}`).join(' | ') : '';
    const historyContext = recentTasks ? `\n- Recent Context: ${recentTasks}` : '';

    let cachedPlanContext = '';
    if (mode === 'build' && b.lastCachedPlan) {
      cachedPlanContext = `\n- ACTIVE CACHED PLAN DIRECTIVE:\n${b.lastCachedPlan.planText.substring(0, 1500)}`;
    }

    return `[SESSION MEMORY & CONTEXT PIPELINE]
- Open Project: ${project || 'none. The user has not opened a folder, so do not claim to see their files.'}
- Conventions: ${this.memory.projectContext.conventions.join('; ')}${rules}${historyContext}${cachedPlanContext}
`;
  }

  /** What the memory endpoint shows: the shared context plus this owner's bucket only. */
  getMemoryState(owner) {
    const { owners, projectContext, ...local } = this.memory;
    return { projectContext, ...(owner ? this._bucket(owner) : local) };
  }
}

module.exports = new MemoryPipeline();
