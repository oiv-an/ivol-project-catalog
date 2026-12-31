const vscode = require("vscode");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const IVOL_AGENT_ID = "ivol.ivol-code-agent-5";
const IVOL6_IDS = ["ivol.ivol-code-6", "ivol.ivol-code-6-dev"];
const IVOL6_SOURCE = "IVOL Code 6";
// Task files can exceed 90 MB, so only the end with the last row is read.
const IVOL6_TAIL_BYTES = 1048576;
// An auto-approved action looks like a question until its next row is saved.
const IVOL6_ASK_GRACE = 5000;
// A closed task leaves no final row; do not show it as running forever.
const IVOL6_STALE = 15 * 60000;
const IVOL6_WAITING_ASKS = new Set([
  "followup",
  "command",
  "tool",
  "browser_action_launch",
  "use_mcp_server",
  "report_bug",
  "condense",
  "checkpoint_restore",
]);
const CLAUDE_CODE_ID = "Anthropic.claude-code";
const ANTIGRAVITY_ID = "google.google-antigravity";
const POLL_INTERVAL = 60000;
const RPC_TIMEOUT = 1200;

const STATUS_RANK = {
  running: 8,
  waiting: 7,
  stopped: 6,
  completed: 5,
  idle: 4,
  unknown: 3,
  none: 2,
  inactive: 1,
  "": 0,
};

function findExtension(id) {
  const exact = vscode.extensions.getExtension(id);
  if (exact) return exact;
  const target = id.toLowerCase();
  return vscode.extensions.all.find(
    (extension) => extension.id.toLowerCase() === target,
  );
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function isSameOrWithin(base, candidate) {
  if (!base || !candidate) return false;
  const relative = path.relative(base, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function foldersOverlap(a, b) {
  return isSameOrWithin(a, b) || isSameOrWithin(b, a);
}

function claudeSessionsDir() {
  const envDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  let configDir = envDir || "";
  if (!configDir) {
    try {
      const envVars = vscode.workspace
        .getConfiguration("claudeCode")
        .get("environmentVariables");
      if (Array.isArray(envVars)) {
        for (const item of envVars) {
          if (
            item &&
            typeof item === "object" &&
            item.name === "CLAUDE_CONFIG_DIR" &&
            typeof item.value === "string" &&
            path.isAbsolute(item.value.trim())
          ) {
            configDir = item.value.trim();
          }
        }
      }
    } catch {}
  }
  return path.join(configDir || path.join(os.homedir(), ".claude"), "sessions");
}

function postJson(port, rpcPath, csrfToken) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !csrfToken) {
      resolve(null);
      return;
    }
    const body = "{}";
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: rpcPath,
        method: "POST",
        agent: false,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "Connect-Protocol-Version": "1",
          "x-codeium-csrf-token": csrfToken,
        },
      },
      (res) => {
        let raw = "";
        let overflow = false;
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (raw.length + chunk.length <= 262144) raw += chunk;
          else overflow = true;
        });
        res.on("end", () => {
          if (res.statusCode !== 200 || overflow) {
            finish(null);
            return;
          }
          try {
            finish(JSON.parse(raw));
          } catch {
            finish(null);
          }
        });
        res.on("error", () => finish(null));
      },
    );
    req.on("error", () => finish(null));
    req.setTimeout(RPC_TIMEOUT, () => {
      req.destroy();
      finish(null);
    });
    req.end(body);
  });
}

// Returns the type of the last chat row; its text is neither parsed nor kept.
// Raw quotes cannot occur inside JSON strings, so the patterns match real keys only.
async function readLastRow(file, size) {
  const length = Math.min(size, IVOL6_TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const handle = await fs.open(file, "r");
  let tail;
  try {
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    tail = buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
  const rows = [
    ...tail.matchAll(
      /\{\s*"ts"\s*:\s*(\d+)(?:\.\d+)?\s*,\s*"type"\s*:\s*"(ask|say)"\s*,\s*"(?:ask|say)"\s*:\s*"(\w+)"/g,
    ),
  ];
  const last = rows[rows.length - 1];
  if (!last) return null;
  return {
    ts: Number(last[1]),
    type: last[2],
    kind: last[3],
    partial: /"partial"\s*:\s*true/.test(tail.slice(last.index)),
  };
}

// Combined adapter of local agent states (IVOL Code Agent 5, IVOL Code 6, Claude Code, Antigravity).
// Only run states and working folders are used: no chat texts, prompts or keys.
class AgentStatus {
  constructor(canonicalize = (file) => file) {
    this.canonicalize = canonicalize;
    this.ivol6Cache = new Map();
    this.updatedAt = 0;
    this.lastPollStarted = 0;
    this.polling = false;
    this.value = null;
  }

  poll(interval = POLL_INTERVAL, workspaceFolders = []) {
    const now = Date.now();
    if (this.polling || now - this.lastPollStarted < interval)
      return this.pending;
    this.lastPollStarted = now;
    this.polling = true;
    this.pending = this.refresh(workspaceFolders).finally(() => {
      this.polling = false;
      this.pending = undefined;
    });
    return this.pending;
  }

  async refresh(workspaceFolders = []) {
    const folders = workspaceFolders
      .filter((folder) => typeof folder === "string" && path.isAbsolute(folder))
      .map((folder) => this.canonicalize(folder));
    const [ivol, ivol6, claude, antigravity] = await Promise.all([
      Promise.resolve(this.readIvol()),
      this.readIvol6(folders),
      this.readClaude(folders),
      this.readAntigravity(folders),
    ]);
    this.value = this.combine([ivol, ivol6, claude, antigravity]);
    this.updatedAt = Date.now();
  }

  combine(states) {
    const present = states.filter(Boolean);
    if (!present.length) return null;
    present.sort(
      (a, b) => (STATUS_RANK[b.status] || 0) - (STATUS_RANK[a.status] || 0),
    );
    const best = present[0];
    const sources = [
      ...new Set(
        present
          .filter((item) => item.status === best.status && item.source)
          .map((item) => item.source),
      ),
    ];
    return {
      status: best.status,
      folder: best.folder || "",
      source: sources.join(", "),
    };
  }

  readIvol() {
    try {
      const extension = findExtension(IVOL_AGENT_ID);
      if (!extension) return null;
      if (!extension.isActive)
        return { status: "inactive", source: "IVOL Code Agent 5" };
      const provider = extension.exports?.sidebarProvider;
      if (typeof provider?.getCurrentTask !== "function")
        return { status: "unknown", source: "IVOL Code Agent 5" };
      const task = provider.getCurrentTask();
      if (!task) return { status: "none", source: "IVOL Code Agent 5" };
      const folder = typeof task.cwd === "string" ? task.cwd : "";
      let status;
      if (task.abort || task.abandoned) status = "stopped";
      else if (task.taskStatus === "idle") {
        // idle включает ошибки и лимиты, а не только завершение.
        // Читаем лишь тип текущего ожидания, без текста/истории задачи.
        const ask = task.taskAsk?.ask;
        status =
          ask === "completion_result" || ask === "resume_completed_task"
            ? "completed"
            : "idle";
      } else {
        const states = {
          running: "running",
          interactive: "waiting",
          resumable: "stopped",
        };
        status = states[task.taskStatus] || "unknown";
      }
      return { status, folder, source: "IVOL Code Agent 5" };
    } catch {
      return { status: "unknown", source: "IVOL Code Agent 5" };
    }
  }

  // Version 6 exports no API: its core saves every chat row to `.ivol/tasks` of the
  // project, and the type of the last row tells what the task is doing.
  async readIvol6(workspaceFolders) {
    try {
      const extension = IVOL6_IDS.map(findExtension).find(Boolean);
      if (!extension) return null;
      if (!extension.isActive)
        return { status: "inactive", source: IVOL6_SOURCE };
      const states = [];
      for (const folder of workspaceFolders) {
        const status = await this.readIvol6Folder(folder);
        states.push({ status, folder, source: IVOL6_SOURCE });
      }
      const best = this.combine(states);
      return !best || best.status === "none"
        ? { status: "none", source: IVOL6_SOURCE }
        : best;
    } catch {
      return { status: "unknown", source: IVOL6_SOURCE };
    }
  }

  async readIvol6Folder(folder) {
    const storage = path.join(folder, ".ivol");
    const taskId = await this.readChanged(
      path.join(storage, "task-history.json"),
      async (file) => {
        const items = JSON.parse(await fs.readFile(file, "utf8"))?.items;
        let latest = null;
        for (const item of Array.isArray(items) ? items : []) {
          if (
            typeof item?.id === "string" &&
            /^[\w-]+$/.test(item.id) &&
            Number.isFinite(item.ts) &&
            (!latest || item.ts > latest.ts)
          )
            latest = item;
        }
        return latest?.id || "";
      },
    );
    // Version 5 uses the same folder; its own task is reported by readIvol.
    if (!taskId?.value || taskId.value === this.ivol5TaskId()) return "none";
    const task = path.join(storage, "tasks", taskId.value);
    const own = await this.readIvol6Task(task);
    if (own === "running") return own;
    // The task itself is quiet while its agents work.
    return (await this.readIvol6Agents(task)) || own;
  }

  // Returns "running" or "waiting" when an open agent of the task does so, else "".
  async readIvol6Agents(task) {
    try {
      const open = await this.readChanged(
        path.join(task, "open_agents.json"),
        async (file) => {
          const agents = JSON.parse(await fs.readFile(file, "utf8"));
          return Array.isArray(agents) ? agents.map((item) => item?.state) : [];
        },
      );
      if (!open?.value.length) return "";
      // The list outlives a crash or a reload, so the agents must also have written lately.
      const folder = path.join(task, "agents");
      const names = await fs.readdir(folder).catch(() => []);
      const times = await Promise.all(
        names.map((name) =>
          fs.stat(path.join(folder, name, "ui_messages.json")).then(
            (stat) => stat.mtimeMs,
            () => 0,
          ),
        ),
      );
      const active = Math.max(open.mtime, ...times);
      if (active < Date.now() - process.uptime() * 1000) return "";
      if (open.value.includes("atWork") && Date.now() - active < IVOL6_STALE)
        return "running";
      return open.value.includes("waitsForUser") ? "waiting" : "";
    } catch {
      return "";
    }
  }

  async readIvol6Task(task) {
    const row = await this.readChanged(
      path.join(task, "ui_messages.json"),
      readLastRow,
    );
    if (!row) return "none";
    if (!row.value) return "unknown";
    const { ts, type, kind, partial } = row.value;
    // Rows older than this extension host belong to a task that is no longer open.
    if (ts < Date.now() - process.uptime() * 1000) return "none";
    const quiet = Date.now() - Math.max(ts, row.mtime);
    if (type === "ask" && !partial && kind !== "command_output") {
      if (kind === "completion_result" || kind === "resume_completed_task")
        return "completed";
      if (kind === "resume_task") return "stopped";
      if (!IVOL6_WAITING_ASKS.has(kind)) return "idle";
      return quiet >= IVOL6_ASK_GRACE ? "waiting" : "running";
    }
    return quiet < IVOL6_STALE ? "running" : "idle";
  }

  ivol5TaskId() {
    try {
      return findExtension(
        IVOL_AGENT_ID,
      )?.exports?.sidebarProvider?.getCurrentTask?.()?.taskId;
    } catch {
      return undefined;
    }
  }

  // Reads a file again only after it changed. A file caught in the middle of a write
  // keeps its previous value until the next poll.
  async readChanged(file, read) {
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    const signature = `${stat.mtimeMs}:${stat.size}`;
    const cached = this.ivol6Cache.get(file);
    if (cached?.signature === signature) return cached;
    try {
      const value = await read(file, stat.size);
      const entry = { signature, value, mtime: stat.mtimeMs };
      this.ivol6Cache.set(file, entry);
      return entry;
    } catch (error) {
      if (cached) return cached;
      throw error;
    }
  }

  async readClaude(workspaceFolders) {
    try {
      const extension = findExtension(CLAUDE_CODE_ID);
      if (!extension) return null;
      if (!extension.isActive)
        return { status: "inactive", source: "Claude Code" };
      if (!workspaceFolders.length)
        return { status: "none", source: "Claude Code" };
      const dir = claudeSessionsDir();
      let names;
      try {
        names = await fs.readdir(dir);
      } catch (error) {
        if (error?.code === "ENOENT")
          return { status: "none", source: "Claude Code" };
        return { status: "unknown", source: "Claude Code" };
      }
      const matched = [];
      for (const name of names) {
        if (!/^\d+\.json$/.test(name)) continue;
        const pid = Number.parseInt(name.slice(0, -5), 10);
        if (!isAlive(pid)) continue;
        let data;
        try {
          const content = await fs.readFile(path.join(dir, name), "utf8");
          if (content.length > 262144) continue;
          data = JSON.parse(content);
        } catch {
          continue;
        }
        if (typeof data?.cwd !== "string" || !path.isAbsolute(data.cwd))
          continue;
        const cwd = this.canonicalize(data.cwd);
        const targetFolder = workspaceFolders.find((folder) =>
          foldersOverlap(folder, cwd),
        );
        if (!targetFolder) continue;
        let status = "idle";
        if (data.status === "busy" || data.status === "shell")
          status = "running";
        else if (data.status === "waiting") status = "waiting";
        matched.push({
          status,
          folder: isSameOrWithin(targetFolder, cwd) ? cwd : targetFolder,
          updatedAt: Number.isFinite(data.statusUpdatedAt)
            ? data.statusUpdatedAt
            : Number.isFinite(data.updatedAt)
              ? data.updatedAt
              : 0,
        });
      }
      if (!matched.length) return { status: "none", source: "Claude Code" };
      matched.sort(
        (a, b) =>
          (STATUS_RANK[b.status] || 0) - (STATUS_RANK[a.status] || 0) ||
          b.updatedAt - a.updatedAt,
      );
      return {
        status: matched[0].status,
        folder: matched[0].folder,
        source: "Claude Code",
      };
    } catch {
      return { status: "unknown", source: "Claude Code" };
    }
  }

  async readAntigravity(workspaceFolders) {
    try {
      const extension = findExtension(ANTIGRAVITY_ID);
      if (!extension) return null;
      if (!extension.isActive)
        return { status: "inactive", source: "Antigravity" };
      const port = extension.exports?.port;
      const csrfToken = extension.exports?.csrfToken;
      if (
        !Number.isInteger(port) ||
        port <= 0 ||
        typeof csrfToken !== "string" ||
        !csrfToken
      ) {
        return { status: "none", source: "Antigravity" };
      }
      const response = await postJson(
        port,
        "/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories",
        csrfToken,
      );
      if (!response || typeof response !== "object")
        return { status: "none", source: "Antigravity" };
      const summaries = Object.values(
        response.trajectorySummaries || response.summaries || {},
      ).filter((item) => item && typeof item === "object");
      if (!summaries.length) return { status: "none", source: "Antigravity" };
      const matched = [];
      for (const summary of summaries) {
        const uris = Array.isArray(summary.workspaces)
          ? summary.workspaces
              .map((ws) => ws?.workspaceFolderAbsoluteUri)
              .filter(
                (uri) => typeof uri === "string" && uri.startsWith("file://"),
              )
          : [];
        const trajFolders = uris
          .map((uri) => {
            try {
              return this.canonicalize(vscode.Uri.parse(uri).fsPath);
            } catch {
              return "";
            }
          })
          .filter(Boolean);
        let targetFolder = "";
        if (trajFolders.length && workspaceFolders.length) {
          for (const wsFolder of workspaceFolders) {
            const hit = trajFolders.find((tf) => foldersOverlap(wsFolder, tf));
            if (hit) {
              targetFolder = isSameOrWithin(wsFolder, hit) ? hit : wsFolder;
              break;
            }
          }
          if (!targetFolder) continue;
        } else {
          targetFolder = trajFolders[0] || workspaceFolders[0] || "";
        }
        const waiting =
          Array.isArray(summary.waitingSteps) &&
          summary.waitingSteps.length > 0;
        const runStatus = String(summary.status || "");
        const running =
          summary.notFullyIdle === true ||
          summary.hasRunningSubagents === true ||
          runStatus === "CASCADE_RUN_STATUS_RUNNING" ||
          runStatus === "CASCADE_RUN_STATUS_BUSY" ||
          runStatus === "CASCADE_RUN_STATUS_CANCELING" ||
          runStatus === "RUNNING" ||
          runStatus === "BUSY" ||
          runStatus === "CANCELING";
        let status = "idle";
        if (waiting) status = "waiting";
        else if (running) status = "running";
        else if (
          summary.interrupted === true ||
          summary.latestExecutorTerminationReason ===
            "EXECUTOR_TERMINATION_REASON_USER_CANCELED"
        ) {
          status = "stopped";
        } else if (
          summary.latestExecutorTerminationReason ===
          "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"
        ) {
          status = "completed";
        }
        const modified = summary.lastModifiedTime
          ? Date.parse(summary.lastModifiedTime) || 0
          : 0;
        matched.push({ status, folder: targetFolder, modified });
      }
      if (!matched.length) return { status: "none", source: "Antigravity" };
      matched.sort(
        (a, b) =>
          (STATUS_RANK[b.status] || 0) - (STATUS_RANK[a.status] || 0) ||
          b.modified - a.modified,
      );
      return {
        status: matched[0].status,
        folder: matched[0].folder,
        source: "Antigravity",
      };
    } catch {
      return { status: "unknown", source: "Antigravity" };
    }
  }
}

module.exports = { AgentStatus };
