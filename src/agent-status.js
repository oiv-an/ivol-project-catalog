const vscode = require("vscode");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const IVOL_AGENT_ID = "ivol.ivol-code-agent-5";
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

// Сводный адаптер локального состояния агентов (IVOL Code Agent 5, Claude Code, Antigravity).
// Читаются только статусы выполнения и рабочие папки — без истории чатов, промптов или ключей.
class AgentStatus {
  constructor(canonicalize = (file) => file) {
    this.canonicalize = canonicalize;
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
    const [ivol, claude, antigravity] = await Promise.all([
      Promise.resolve(this.readIvol()),
      this.readClaude(folders),
      this.readAntigravity(folders),
    ]);
    this.value = this.combine([ivol, claude, antigravity]);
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
