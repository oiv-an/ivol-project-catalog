const vscode = require("vscode");
const fs = require("node:fs/promises");
const path = require("node:path");
const { realpathSync } = require("node:fs");
const { execFile } = require("node:child_process");
const { DEFAULT_EXCLUDES, ARCHIVE_DIR } = require("./scanner");
const {
  ActivityStore,
  closestProject,
  sortByActivity,
  recentProjects,
  projectsIn,
} = require("./activity");
const { openSettings } = require("./settings");
const { CatalogPanel } = require("./panel");
const { WindowStore } = require("./windows");
const { AgentStatus } = require("./agent-status");
const { installIndex } = require("./catalog-index");
const { DesktopBridge } = require("./desktop");

const ROOTS_KEY = "catalog.roots";
const WINDOW_KEY = "catalog.newWindow";
const CREATED_KEY = "catalog.createdFolders";
const PREFS_KEY = "catalog.folderPreferences";
const FAVORITES_KEY = "catalog.favorites";

class ProjectTree {
  constructor(context) {
    this.context = context;
    this.changed = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.changed.event;
    this.nodes = [];
    this.generation = 0;
    this.scanning = false;
    this.initialized = false;
    this.scannedRoots = "";
    this.scanError = "";
    this.status = "";
    this.disposed = false;
  }

  get roots() {
    return (
      this.sharedIndex?.roots || this.context.globalState.get(ROOTS_KEY, [])
    );
  }

  get createdFolders() {
    const saved =
      this.sharedIndex?.created ||
      this.context.globalState.get(CREATED_KEY, []);
    return Array.isArray(saved)
      ? saved.filter(
          (folder) => typeof folder === "string" && path.isAbsolute(folder),
        )
      : [];
  }

  get favorites() {
    const saved =
      this.sharedIndex?.favorites ||
      this.context.globalState.get(FAVORITES_KEY, []);
    return Array.isArray(saved)
      ? [
          ...new Set(
            saved.filter(
              (folder) => typeof folder === "string" && path.isAbsolute(folder),
            ),
          ),
        ]
      : [];
  }

  get favoriteGroups() {
    const saved = this.sharedIndex?.favoriteGroups;
    const favorites = new Set(this.favorites);
    return Array.isArray(saved)
      ? saved
          .filter(
            (g) =>
              g &&
              typeof g.id === "string" &&
              typeof g.name === "string" &&
              Array.isArray(g.folders),
          )
          .map((g) => ({
            id: g.id,
            name: g.name,
            header: g.header === true,
            folders: g.folders.filter((f) => favorites.has(f)),
          }))
      : [];
  }

  get favoriteProjects() {
    if (!this.roots.length) return [];
    const projects = new Map();
    const visit = (nodes) => {
      for (const node of nodes) {
        if (node.project) projects.set(node.folder, node);
        visit(node.children);
      }
    };
    visit(this.nodes);
    return this.favorites.flatMap((folder) => {
      const node = projects.get(folder);
      return node ? [{ ...node, id: `favorite:${folder}`, children: [] }] : [];
    });
  }

  get preferences() {
    if (this.sharedIndex) return this.sharedIndex.preferences;
    const clean = (value) =>
      value && typeof value === "object" && !Array.isArray(value) ? value : {};
    // Старые значения из настроек + globalState (не зависит от реестра настроек).
    let legacy = {};
    try {
      legacy = clean(
        vscode.workspace
          .getConfiguration("ivolCatalog")
          .get("folderPreferences", {}),
      );
    } catch {}
    const stored = {
      ...legacy,
      ...clean(this.context.globalState.get(PREFS_KEY, {})),
    };
    return Object.fromEntries(
      Object.entries(stored)
        .filter(
          ([folder, value]) =>
            path.isAbsolute(folder) &&
            value &&
            typeof value === "object" &&
            !Array.isArray(value),
        )
        .map(([folder, value]) => [
          folder,
          {
            name:
              typeof value.name === "string" ? value.name.slice(0, 120) : "",
            hidden: value.hidden === true,
            relaxed: value.relaxed === true,
            project: value.project === true,
            projectContainer: value.projectContainer === true,
          },
        ]),
    );
  }

  name(node) {
    return (
      this.preferences[node.folder]?.name ||
      path.basename(node.folder) ||
      node.folder
    );
  }

  async setPreference(folder, patch) {
    const preferences = { ...this.preferences };
    preferences[folder] = { ...preferences[folder], ...patch };
    await this.savePreferences(preferences);
  }

  countProjects(node) {
    const paths = new Set();
    const visit = (current) => {
      if (current.project) paths.add(current.folder);
      for (const child of current.children) visit(child);
    };
    visit(node);
    return paths.size;
  }

  getTreeItem(node) {
    if (node.section) {
      const heading = new vscode.TreeItem(
        node.label,
        vscode.TreeItemCollapsibleState.None,
      );
      heading.id = node.id;
      heading.contextValue = "catalogSection";
      heading.iconPath = new vscode.ThemeIcon(
        node.section === "recent" ? "history" : "list-tree",
      );
      heading.accessibilityInformation = { label: node.label, role: "heading" };
      return heading;
    }
    const item = new vscode.TreeItem(
      this.name(node),
      node.children.length
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.id = node.id;
    item.resourceUri = vscode.Uri.file(node.folder);
    item.iconPath = new vscode.ThemeIcon(node.project ? "project" : "folder");
    const time = node.modified;
    const date = time
      ? new Date(time).toLocaleString("ru-RU")
      : "нет данных об активности";
    const shortDate = time
      ? new Date(time).toLocaleString("ru-RU", {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
      : "";
    item.description = [
      node.project && node.folder === this.currentFolder ? "Текущий" : "",
      !node.project ? `(${this.countProjects(node)})` : "",
      shortDate,
    ]
      .filter(Boolean)
      .join(" · ");
    item.tooltip = `${node.folder}\nПоследнее изменение файлов: ${date}`;
    item.contextValue = node.root
      ? "catalogRoot"
      : node.project
        ? "catalogProject"
        : "catalogGroup";
    if (node.project) {
      item.command = {
        command: "ivolCatalog.openFolder",
        title: "Открыть проект",
        arguments: [node],
      };
    }
    return item;
  }

  getChildren(node) {
    if (node) return node.children;
    const contents = this.nodes.flatMap((root) => root.children);
    const groups = [
      ...new Map(contents.map((child) => [child.folder, child])).values(),
    ].sort(
      (a, b) =>
        (b.activity || b.modified) - (a.activity || a.modified) ||
        a.folder.localeCompare(b.folder),
    );
    if (!this.roots.length) return [];
    return [
      {
        id: "section:recent",
        section: "recent",
        label: "Последние активные проекты",
        children: [],
      },
      ...(this.topProjects || []),
      {
        id: "section:tree",
        section: "tree",
        label: "Дерево проектов",
        children: [],
      },
      ...groups,
    ];
  }

  getParent(node) {
    if (node.recent || node.section) return undefined;
    const find = (nodes) => {
      for (const parent of nodes) {
        if (parent.children.some((child) => child.id === node.id))
          return parent;
        const match = find(parent.children);
        if (match) return match;
      }
    };
    const parent = find(this.nodes);
    return parent?.root ? undefined : parent;
  }

  dispose() {
    this.disposed = true;
    this.generation++;
    this.changed.dispose();
  }
}

async function activate(context) {
  const provider = new ProjectTree(context);
  installIndex(provider, context, vscode);
  const view = new CatalogPanel(context, provider);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("ivolCatalog.panel", view),
  );
  context.subscriptions.push(provider, view);
  const output = vscode.window.createOutputChannel("Каталог проектов");
  context.subscriptions.push(output);
  provider.log = (message) => {
    if (!provider.disposed) output.appendLine(message);
  };
  const activity = new ActivityStore(
    path.join(context.globalStorageUri.fsPath, "activity"),
  );
  const windows = new WindowStore(
    path.join(context.globalStorageUri.fsPath, "windows"),
  );
  context.subscriptions.push(windows);
  const canonicalPath = (file) => {
    try {
      return realpathSync.native(file);
    } catch {
      return file;
    }
  };
  const agent = new AgentStatus(canonicalPath);
  const desktop = new DesktopBridge(context, windows.directory, (error) => {
    output.appendLine(error.message);
    void vscode.window.showWarningMessage(error.message);
  });
  context.subscriptions.push(desktop);
  await desktop.load().catch((error) => desktop.fail(error));
  provider.desktop = desktop;
  let selectedProject;
  let lastWorkspace;
  const localWorkspacePaths = () =>
    (vscode.workspace.workspaceFolders || [])
      .filter(
        (folder) => folder.uri.scheme === "file" && !vscode.env.remoteName,
      )
      .map((folder) => folder.uri.fsPath);
  const pollAgent = () =>
    agent.poll(desktop.enabled ? 2000 : 60000, localWorkspacePaths());
  const windowState = () => {
    void pollAgent();
    const agentState = agent.value ? { ...agent.value } : null;
    if (agentState?.folder) {
      const folder = canonicalPath(agentState.folder);
      agentState.folder =
        closestProject(provider.nodes, folder)?.folder || folder;
    }
    const folders = (vscode.workspace.workspaceFolders || []).filter(
      (folder) => folder.uri.scheme === "file" && !vscode.env.remoteName,
    );
    const workspace = vscode.workspace.workspaceFile;
    const target = workspace || folders[0]?.uri;
    const openFolders = [
      ...new Set(
        folders.flatMap((folder) => {
          const canonical = canonicalPath(folder.uri.fsPath);
          const project = closestProject(provider.nodes, canonical);
          return project ? [canonical, project.folder] : [canonical];
        }),
      ),
    ];
    // Открытое окно не должно исчезать из строки из-за автоопределения:
    // например, Swift-проект мог распознаться только во вложенной Sources.
    const desktopProjects = new Map();
    if (process.platform === "darwin") {
      const hidden = Object.entries(provider.preferences)
        .filter(([, value]) => value.hidden)
        .map(([folder]) => folder);
      for (const workspaceFolder of folders) {
        const canonical = canonicalPath(workspaceFolder.uri.fsPath);
        if (
          hidden.some(
            (folder) =>
              canonical === folder || canonical.startsWith(folder + path.sep),
          )
        )
          continue;
        const folder =
          closestProject(provider.nodes, canonical)?.folder || canonical;
        desktopProjects.set(folder, {
          folder,
          name: provider.name({ folder }),
        });
      }
    }
    return {
      target: target?.toString() || "",
      agent: agentState,
      folders: openFolders,
      desktop: {
        protocol: 1,
        menuBar: desktop.enabled,
        labelLength: desktop.labelLength,
        focused: vscode.window.state.focused,
        agentTime: agent.updatedAt,
        creation:
          desktop.enabled && provider.initialized && !vscode.env.remoteName
            ? {
                protocol: 1,
                groups: (() => {
                  sortByActivity(provider.nodes, activity.times);
                  const groups = (nodes) =>
                    nodes
                      .filter(
                        (node) =>
                          !node.project ||
                          provider.preferences[node.folder]?.projectContainer,
                      )
                      .map((node) => ({
                        folder: node.folder,
                        name: provider.name(node),
                        children: groups(node.children),
                      }));
                  return groups(
                    provider.nodes.flatMap((root) => root.children),
                  );
                })(),
              }
            : undefined,
        projects: [...desktopProjects.values()],
      },
    };
  };
  provider.updateDesktop = async (patch) => {
    await desktop.update(patch);
    await pollAgent();
    await windows.sync(windowState());
    await desktop.sync();
  };
  provider.windowStatus = (folder) => {
    if (provider.ownOpenFolders?.has(folder)) return "current";
    const entry = windows.find(folder);
    if (entry?.id === windows.id) return "current";
    return entry ? "open" : "";
  };
  provider.agentStatus = (folder) => {
    const entries = windows.entries.filter((entry) =>
      entry.folders.includes(folder),
    );
    const states = entries
      .map((entry) => {
        const state = entry.agent;
        if (!state) return null;
        // В multi-root активная задача относится только к своему проекту.
        if (state.folder && state.folder !== folder) return "none";
        return state.status;
      })
      .filter(Boolean);
    // Один проект может быть открыт в нескольких окнах: работа важнее простоя.
    return (
      [
        "running",
        "waiting",
        "stopped",
        "completed",
        "idle",
        "unknown",
        "none",
        "inactive",
      ].find((status) => states.includes(status)) || ""
    );
  };
  provider.agentSource = (folder) => {
    const status = provider.agentStatus(folder);
    if (!status) return "";
    const sources = [
      ...new Set(
        windows.entries
          .filter((entry) => entry.folders.includes(folder))
          .flatMap((entry) => {
            const state = entry.agent;
            if (!state) return [];
            const effective =
              state.folder && state.folder !== folder ? "none" : state.status;
            return effective === status && state.source ? [state.source] : [];
          }),
      ),
    ];
    return sources.join(", ");
  };
  const currentProject = () => {
    const editor = vscode.window.activeTextEditor?.document.uri;
    const folders = vscode.workspace.workspaceFolders || [];
    const workspace = editor
      ? vscode.workspace.getWorkspaceFolder(editor)
      : undefined;
    if (workspace) lastWorkspace = workspace.uri.fsPath;
    // Фокус панели/настроек не должен переключать multi-root на первую папку.
    const uri =
      workspace?.uri ||
      folders.find((folder) => folder.uri.fsPath === lastWorkspace)?.uri ||
      folders[0]?.uri;
    if (uri?.scheme !== "file") return undefined;
    // Корни сканера уже realpath; workspace может иметь другое написание/ссылку.
    return (
      (editor?.scheme === "file" && workspace
        ? closestProject(provider.nodes, canonicalPath(editor.fsPath))
        : undefined) ||
      closestProject(provider.nodes, canonicalPath(uri.fsPath))
    );
  };
  const redraw = () => {
    if (provider.disposed) return;
    sortByActivity(provider.nodes, activity.times);
    const current = currentProject();
    provider.currentFolder = current?.folder;
    const times = { ...activity.times };
    if (current)
      times[current.folder] = Math.max(Date.now(), times[current.folder] || 0);
    const limit = vscode.workspace
      .getConfiguration("ivolCatalog")
      .get("recentLimit", 7);
    const favorites = new Set(provider.favorites);
    const ownFolders = new Set(windowState().folders);
    provider.ownOpenFolders = ownFolders;
    provider.openProjects = projectsIn(provider.nodes)
      .filter(
        (node) => ownFolders.has(node.folder) || windows.find(node.folder),
      )
      .sort(
        (a, b) =>
          Number(b.folder === current?.folder) -
            Number(a.folder === current?.folder) ||
          provider
            .name(a)
            .localeCompare(provider.name(b), "ru", { numeric: true }) ||
          a.folder.localeCompare(b.folder),
      )
      .map((node) => ({
        ...node,
        root: false,
        children: [],
        recent: true,
        id: `open:${node.folder}`,
      }));
    // Activity view: top-level groups are flattened, but everything inside a
    // project (nested projects and the folders holding them) keeps its tree.
    const activityTree = (nodes, inside = false) =>
      nodes
        .flatMap((node) => {
          if (!node.project && !inside) return activityTree(node.children);
          const children = activityTree(node.children, true);
          if (!node.project && !children.length) return [];
          return [
            {
              ...node,
              children,
              root: false,
              activity: Math.max(
                node.modified || 0,
                activity.times[node.folder] || 0,
                ...children.map((child) => child.activity),
              ),
              id: `activity:${node.folder}`,
            },
          ];
        })
        .sort(
          (a, b) => b.activity - a.activity || a.folder.localeCompare(b.folder),
        );
    provider.allProjects = activityTree(provider.nodes);
    provider.topProjects = recentProjects(
      provider.nodes,
      times,
      limit,
      new Set([
        ...favorites,
        ...provider.openProjects.map((node) => node.folder),
      ]),
    );
    provider.changed.fire();
    if (current && view.visible && selectedProject !== current.folder) {
      selectedProject = current.folder;
      void view
        .reveal(
          favorites.has(current.folder)
            ? provider.favoriteProjects.find(
                (node) => node.folder === current.folder,
              )
            : provider.openProjects.find(
                (node) => node.folder === current.folder,
              ),
          {
            select: true,
            focus: false,
            expand: false,
          },
        )
        .catch((error) => {
          selectedProject = undefined;
          output.appendLine(
            `Не удалось выделить текущий проект: ${error.message}`,
          );
        });
    }
  };
  context.subscriptions.push(
    view.onDidChangeVisibility((event) => {
      if (event.visible) redraw();
    }),
  );
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => redraw()),
  );
  const report = (error) => console.warn("Каталог проектов: активность", error);
  const record = async (file, time = Date.now()) => {
    const project = closestProject(provider.nodes, file);
    if (!project) return;
    const excluded = vscode.workspace
      .getConfiguration("ivolCatalog")
      .get("excludedDirectories", DEFAULT_EXCLUDES);
    if (
      path
        .relative(project.folder, file)
        .split(path.sep)
        .some((part) =>
          excluded.some((name) => name.toLowerCase() === part.toLowerCase()),
        )
    )
      return;
    const saving = activity.touch(project.folder, time);
    redraw();
    await saving;
  };
  const pending = new Map();
  const remember = (uri, time = Date.now()) => {
    if (uri?.scheme !== "file") return;
    if (provider.scanning || !provider.nodes.length)
      pending.set(uri.fsPath, time);
    void record(uri.fsPath, time).catch(report);
  };
  for (const folder of vscode.workspace.workspaceFolders || [])
    remember(folder.uri);
  const initialEditor = vscode.window.activeTextEditor;
  if (initialEditor) remember(initialEditor.document.uri);
  provider.afterScan = async (generation) => {
    const started = Date.now();
    const valid = () =>
      !provider.disposed && generation === provider.generation;
    try {
      redraw();
      const timed = async (label, work) => {
        const start = Date.now();
        try {
          await work();
        } finally {
          provider.log(`${label}: ${Date.now() - start} мс`);
        }
      };
      const results = await Promise.allSettled([
        timed("Синхронизация активности", () => activity.sync()),
        timed("Синхронизация окон", async () => {
          await pollAgent();
          return windows.sync(windowState());
        }),
      ]);
      for (const result of results)
        if (result.status === "rejected") {
          report(result.reason);
          provider.log(
            `Ошибка фоновой синхронизации: ${result.reason?.message || result.reason}`,
          );
        }
      if (!valid()) return;
      // Удаляем только записанное событие: новое событие/сканирование
      // во время await не должно потерять свою запись в pending.
      for (const [file, time] of [...pending]) {
        if (!valid()) return;
        await record(file, time);
        if (pending.get(file) === time) pending.delete(file);
      }
      if (valid()) redraw();
    } catch (error) {
      report(error);
      provider.log(`Ошибка обновления активности: ${error.message}`);
    } finally {
      provider.log(
        `Фоновое обновление после сканирования: ${Date.now() - started} мс`,
      );
    }
  };
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) =>
      remember(document.uri),
    ),
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders((event) => {
      for (const folder of event.added) remember(folder.uri);
      selectedProject = undefined;
      void Promise.resolve(pollAgent())
        .catch(() => {})
        .then(() => windows.sync(windowState()))
        .then(() => redraw())
        .catch(report);
      redraw();
    }),
  );
  let syncing = false;
  const syncTimer = setInterval(async () => {
    if (syncing || provider.disposed) return;
    syncing = true;
    try {
      const indexChanged = await provider.syncIndex();
      const activityChanged = await activity.sync();
      await desktop.load();
      await pollAgent();
      const windowsChanged = await windows.sync(windowState());
      await desktop.sync();
      await desktop.processCreation(windows.id);
      const archiveChanged = await provider.loadArchive?.().catch(() => false);
      if (indexChanged || activityChanged || windowsChanged || archiveChanged)
        redraw();
    } catch (error) {
      report(error);
    } finally {
      syncing = false;
    }
  }, 2000);
  context.subscriptions.push({ dispose: () => clearInterval(syncTimer) });

  const newWindow = () => context.globalState.get(WINDOW_KEY, true);
  const updateMessage = () => {
    view.render();
    if (provider.status) output.appendLine(provider.status);
  };
  provider.onStatus = updateMessage;
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      // Настройки сканера применяются при следующем обновлении по кнопке.
      // Лимит последних проектов можно применить без обхода диска.
      if (event.affectsConfiguration("ivolCatalog")) redraw();
    }),
  );
  const updateMode = async () => {
    await vscode.commands.executeCommand(
      "setContext",
      "ivolCatalog.newWindow",
      newWindow(),
    );
    updateMessage();
  };
  const updateRoots = async () => {
    await vscode.commands.executeCommand(
      "setContext",
      "ivolCatalog.hasRoots",
      provider.roots.length > 0,
    );
    void provider.refresh();
  };

  // Единая обработка ошибок команд, включая сбои сохранения настроек.
  const register = (name, handler) => {
    context.subscriptions.push(
      vscode.commands.registerCommand(name, async (...args) => {
        try {
          await handler(...args);
        } catch (error) {
          vscode.window.showErrorMessage(`Каталог проектов: ${error.message}`);
        }
      }),
    );
  };

  register("ivolCatalog.addRoot", async () => {
    const selected = await vscode.window.showOpenDialog({
      title: "Выберите папку с проектами",
      openLabel: "Подключить папку",
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: true,
    });
    if (!selected || selected.length === 0) return;
    if (selected.some((uri) => uri.scheme !== "file")) {
      throw new Error("В первой версии поддерживаются только локальные папки.");
    }
    const added = await Promise.all(
      selected.map((uri) => fs.realpath(uri.fsPath)),
    );
    await provider.addRoots(added);
  });

  register("ivolCatalog.removeRoot", async (node) => {
    if (!node || !node.root) return;
    await provider.removeRoot(node.folder);
  });

  const findNode = (folder) => {
    const walk = (nodes) => {
      for (const node of nodes) {
        if (node.folder === folder) return node;
        const match = walk(node.children);
        if (match) return match;
      }
    };
    return walk(provider.nodes);
  };
  let moving = false;
  let updatingFavorites = false;
  register("ivolCatalog.toggleFavorite", async (input) => {
    if (moving || updatingFavorites || provider.scanning) return;
    const node = findNode(input?.folder);
    if (!node?.project) return;
    updatingFavorites = true;
    try {
      const beforeFavorites = provider.favorites;
      let favorites = [...beforeFavorites];
      if (favorites.includes(node.folder)) {
        favorites = favorites.filter((folder) => folder !== node.folder);
      } else {
        favorites.push(node.folder);
      }
      await provider.setFavorites(favorites, beforeFavorites);
      redraw();
    } finally {
      updatingFavorites = false;
    }
  });
  register("ivolCatalog.trashFolder", async (input) => {
    if (moving) return;
    moving = true;
    let trashed = false;
    try {
      const folder = input?.folder;
      const within = (base, file) => {
        const relative = path.relative(base, file);
        return (
          relative === "" ||
          (!path.isAbsolute(relative) &&
            relative !== ".." &&
            !relative.startsWith(".." + path.sep))
        );
      };
      const validate = async () => {
        const node = typeof folder === "string" ? findNode(folder) : undefined;
        if (
          !node ||
          node.root ||
          !path.isAbsolute(folder) ||
          !provider.roots.some((root) => within(root, folder)) ||
          provider.roots.some((root) => within(folder, root))
        )
          throw new Error(
            "Нельзя удалить корень каталога или папку вне видимого дерева.",
          );
        const info = await fs.lstat(folder);
        if (
          !info.isDirectory() ||
          info.isSymbolicLink() ||
          (await fs.realpath(folder)) !== folder
        )
          throw new Error("Папка недоступна или путь изменился.");
        if (
          vscode.workspace.textDocuments.some(
            (doc) =>
              doc.isDirty &&
              doc.uri.scheme === "file" &&
              within(folder, doc.uri.fsPath),
          )
        )
          throw new Error("Сначала сохраните несохранённые файлы этой папки.");
        return info;
      };
      const before = await validate();
      const choice = await vscode.window.showWarningMessage(
        "Переместить папку со всем содержимым в корзину?",
        {
          modal: true,
          detail: `${folder}\n\nСохраните файлы и остановите процессы во всех окнах. Файлы и процессы других окон проверить невозможно. Открытые окна автоматически не закрываются. При недоступной корзине удаление будет отменено.`,
        },
        "В корзину",
      );
      if (choice !== "В корзину") return;
      const after = await validate();
      if (before.dev !== after.dev || before.ino !== after.ino)
        throw new Error(
          "Папка была заменена во время подтверждения. Повторите действие.",
        );
      await vscode.workspace.fs.delete(vscode.Uri.file(folder), {
        recursive: true,
        useTrash: true,
      });
      trashed = true;
      await provider.removeFolder(folder);
      vscode.window.showInformationMessage(
        `Папка перемещена в корзину: ${folder}`,
      );
    } catch (error) {
      if (trashed)
        throw new Error(
          `Папка уже в корзине, но каталог не обновлён: ${error.message}`,
        );
      throw error;
    } finally {
      moving = false;
    }
  });
  // Архив: <корень>/ARCHIVE/<путь родителя>/<проект>.zip, исходник — в корзину.
  const isWithin = (base, file) => {
    const relative = path.relative(base, file);
    return (
      relative === "" ||
      (!path.isAbsolute(relative) &&
        relative !== ".." &&
        !relative.startsWith(".." + path.sep))
    );
  };
  const execute = (command, args) =>
    new Promise((resolve, reject) =>
      execFile(
        command,
        args,
        { maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) =>
          error
            ? reject(
                new Error(
                  `${path.basename(command)}: ${String(stderr || error.message)
                    .trim()
                    .slice(0, 400)}`,
                ),
              )
            : resolve(stdout),
      ),
    );
  const exists = async (file) => {
    try {
      await fs.lstat(file);
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  };
  provider.archiveTree = [];
  const loadArchive = async () => {
    const walk = async (folder, depth) => {
      let entries;
      try {
        entries = await fs.readdir(folder, { withFileTypes: true });
      } catch {
        return [];
      }
      const nodes = [];
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) {
          if (depth < 12)
            nodes.push({
              path: file,
              name: entry.name,
              dir: true,
              children: await walk(file, depth + 1),
            });
        } else if (entry.isFile()) {
          let info;
          try {
            info = await fs.stat(file);
          } catch {
            continue;
          }
          nodes.push({
            path: file,
            name: entry.name,
            dir: false,
            size: info.size,
            modified: info.mtimeMs,
            children: [],
          });
        }
      }
      return nodes.sort(
        (a, b) =>
          Number(b.dir) - Number(a.dir) ||
          (a.dir
            ? a.name.localeCompare(b.name, "ru", { numeric: true })
            : b.modified - a.modified),
      );
    };
    const tree = [];
    for (const root of provider.roots) {
      const folder = path.join(root, ARCHIVE_DIR);
      if (!(await exists(folder))) continue;
      tree.push({
        path: folder,
        name:
          provider.roots.length > 1
            ? `${ARCHIVE_DIR} · ${path.basename(root)}`
            : ARCHIVE_DIR,
        dir: true,
        children: await walk(folder, 0),
      });
    }
    const changed =
      JSON.stringify(tree) !== JSON.stringify(provider.archiveTree);
    provider.archiveTree = tree;
    return changed;
  };
  provider.loadArchive = loadArchive;
  void loadArchive()
    .then((changed) => changed && redraw())
    .catch(report);
  register("ivolCatalog.archiveProject", async (input) => {
    if (moving || updatingFavorites || provider.scanning) return;
    moving = true;
    let archived;
    let trashed = false;
    try {
      const folder = input?.folder;
      const root = provider.roots
        .filter(
          (r) =>
            typeof folder === "string" && r !== folder && isWithin(r, folder),
        )
        .sort((a, b) => b.length - a.length)[0];
      const validate = async () => {
        const node = typeof folder === "string" ? findNode(folder) : undefined;
        if (
          !node?.project ||
          node.root ||
          !root ||
          !path.isAbsolute(folder) ||
          provider.roots.some((r) => isWithin(folder, r))
        )
          throw new Error(
            "Архивировать можно только проект внутри видимого дерева.",
          );
        if (isWithin(path.join(root, ARCHIVE_DIR), folder))
          throw new Error("Проект уже лежит в архиве.");
        const info = await fs.lstat(folder);
        if (
          !info.isDirectory() ||
          info.isSymbolicLink() ||
          (await fs.realpath(folder)) !== folder
        )
          throw new Error("Папка недоступна или путь изменился.");
        if (
          vscode.workspace.textDocuments.some(
            (doc) =>
              doc.isDirty &&
              doc.uri.scheme === "file" &&
              isWithin(folder, doc.uri.fsPath),
          )
        )
          throw new Error("Сначала сохраните несохранённые файлы проекта.");
        return info;
      };
      const before = await validate();
      const zip = process.platform === "darwin";
      const extension = zip ? ".zip" : ".tar.gz";
      const target = path.join(
        root,
        ARCHIVE_DIR,
        path.relative(root, path.dirname(folder)),
      );
      const openElsewhere =
        windows.find(folder) || provider.ownOpenFolders?.has(folder);
      const choice = await vscode.window.showWarningMessage(
        "Архивировать проект и убрать его из дерева?",
        {
          modal: true,
          detail: `${folder}\n\nАрхив: ${path.join(target, path.basename(folder) + extension)}\n\nПапка будет сжата в один файл, проверена и перемещена в корзину.${openElsewhere ? "\n\n⚠ Проект открыт в окне VS Code — закройте его перед архивацией." : ""}\nОстановите процессы проекта во всех окнах.`,
        },
        "Архивировать",
      );
      if (choice !== "Архивировать") return;
      const after = await validate();
      if (before.dev !== after.dev || before.ino !== after.ino)
        throw new Error(
          "Папка была заменена во время подтверждения. Повторите действие.",
        );
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Архивация ${path.basename(folder)}…`,
        },
        async () => {
          await fs.mkdir(target, { recursive: true });
          if ((await fs.realpath(target)) !== target)
            throw new Error(`Папка архива является ссылкой: ${target}`);
          const base = path.basename(folder);
          let final = path.join(target, base + extension);
          if (await exists(final)) {
            const stamp = new Date()
              .toISOString()
              .replace(/[-:]/g, "")
              .replace("T", "-")
              .slice(0, 15);
            final = path.join(target, `${base}-${stamp}${extension}`);
          }
          if (await exists(final))
            throw new Error(`Архив уже существует: ${final}`);
          const partial = path.join(target, `.${path.basename(final)}.partial`);
          try {
            await fs.rm(partial, { force: true });
            if (zip) {
              await execute("/usr/bin/ditto", [
                "-c",
                "-k",
                "--sequesterRsrc",
                "--keepParent",
                folder,
                partial,
              ]);
              await execute("/usr/bin/unzip", ["-tq", partial]);
            } else {
              await execute("tar", [
                "-czf",
                partial,
                "-C",
                path.dirname(folder),
                base,
              ]);
              await execute("gzip", ["-t", partial]);
            }
            if (!(await fs.stat(partial)).size)
              throw new Error("Архив получился пустым.");
            if (await exists(final))
              throw new Error(`Архив уже существует: ${final}`);
            await fs.rename(partial, final);
          } finally {
            await fs.rm(partial, { force: true });
          }
          archived = final;
          await vscode.workspace.fs.delete(vscode.Uri.file(folder), {
            recursive: true,
            useTrash: true,
          });
          trashed = true;
          await provider.removeFolder(folder);
        },
      );
      await loadArchive().catch(report);
      redraw();
      vscode.window.showInformationMessage(`Проект заархивирован: ${archived}`);
    } catch (error) {
      await loadArchive().catch(report);
      if (trashed) {
        await provider.refresh().catch(report);
        throw new Error(
          `Архив создан (${archived}), папка в корзине, но каталог не обновлён: ${error.message}. Нажмите ↻.`,
        );
      }
      if (archived)
        throw new Error(
          `Архив создан (${archived}), но папку проекта удалить не удалось: ${error.message}. Удалите её вручную.`,
        );
      throw error;
    } finally {
      moving = false;
    }
  });
  register("ivolCatalog.revealArchive", async (file) => {
    if (typeof file !== "string") return;
    if (!provider.roots.some((r) => isWithin(path.join(r, ARCHIVE_DIR), file)))
      return;
    await vscode.commands.executeCommand(
      "revealFileInOS",
      vscode.Uri.file(file),
    );
  });
  register("ivolCatalog.moveProject", async (input, targetInput) => {
    if (moving || updatingFavorites) return;
    moving = true;
    let destination;
    let moved = false;
    try {
      const source = findNode(input?.folder);
      const target = findNode(targetInput?.folder);
      if (
        !source?.project ||
        source.root ||
        !target ||
        target.root ||
        target.project
      )
        throw new Error(
          "Переносите проект на каталог дерева, не на другой проект.",
        );
      const from = source.folder;
      const within = (base, file) => {
        const relative = path.relative(base, file);
        return (
          relative === "" ||
          (!relative.startsWith(".." + path.sep) &&
            relative !== ".." &&
            !path.isAbsolute(relative))
        );
      };
      destination = path.join(target.folder, path.basename(from));
      if (within(from, target.folder) || destination === from)
        throw new Error(
          "Нельзя переносить проект в себя, свои подпапки или в прежний каталог.",
        );
      if (provider.roots.some((root) => within(from, root)))
        throw new Error(
          "Проект содержит подключённый корень каталога; сначала отключите этот корень.",
        );
      const validate = async () => {
        if (
          !findNode(from)?.project ||
          findNode(target.folder)?.project ||
          !findNode(target.folder)
        )
          throw new Error("Дерево изменилось. Повторите перенос.");
        for (const folder of [from, target.folder]) {
          if (
            (await fs.realpath(folder)) !== folder ||
            !(await fs.lstat(folder)).isDirectory()
          )
            throw new Error(
              "Путь изменился или является символической ссылкой.",
            );
        }
        if ((await fs.stat(from)).dev !== (await fs.stat(target.folder)).dev)
          throw new Error(
            "Перенос между разными дисками не поддерживается. Используйте файловый менеджер.",
          );
        try {
          await fs.lstat(destination);
          throw new Error(
            `Папка уже существует: ${destination}. Перезапись запрещена.`,
          );
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        if (
          vscode.workspace.textDocuments.some(
            (doc) =>
              doc.isDirty &&
              doc.uri.scheme === "file" &&
              within(from, doc.uri.fsPath),
          )
        )
          throw new Error("Сначала сохраните несохранённые файлы проекта.");
      };
      await validate();
      const choice = await vscode.window.showWarningMessage(
        "Переместить папку проекта на диске?",
        {
          modal: true,
          detail: `Откуда: ${from}\nКуда: ${destination}\n\nСохраните файлы и остановите процессы проекта во всех окнах. Открытые окна останутся на старом пути — после переноса откройте проект из каталога заново. Окна автоматически не закрываются.`,
        },
        "Переместить",
      );
      if (choice !== "Переместить") return;
      await validate();
      await vscode.workspace.fs.rename(
        vscode.Uri.file(from),
        vscode.Uri.file(destination),
        { overwrite: false },
      );
      moved = true;
      const remap = (folder) =>
        within(from, folder)
          ? path.join(destination, path.relative(from, folder))
          : folder;
      await provider.moveFolder(from, destination);
      await activity.sync();
      for (const [folder, time] of Object.entries(activity.times))
        if (within(from, folder)) await activity.touch(remap(folder), time);
      await activity.touch(destination);
      view.expandFolder(target.folder);
      vscode.window.showInformationMessage(
        `Проект перенесён: ${destination}. Откройте его из каталога по новому пути.`,
      );
    } catch (error) {
      if (moved) {
        await provider.refresh();
        throw new Error(
          `Папка уже перенесена в ${destination}, но обновление каталога завершилось ошибкой: ${error.message}. Повторно переносить её не нужно.`,
        );
      }
      throw error;
    } finally {
      moving = false;
    }
  });
  const badFolderName = (text) => {
    const excluded = [
      ...vscode.workspace
        .getConfiguration("ivolCatalog")
        .get("excludedDirectories", DEFAULT_EXCLUDES),
      ".vscode",
      ".idea",
      ".fleet",
      ".zed",
      ".settings",
    ];
    return (
      !text ||
      text.startsWith(".") ||
      text === "." ||
      text === ".." ||
      /[/\\\x00-\x1f]/.test(text) ||
      text.length > 120 ||
      excluded.some((entry) => entry.toLowerCase() === text.toLowerCase())
    );
  };
  const insideRoots = (folder) =>
    provider.roots.some(
      (root) => folder === root || folder.startsWith(root + path.sep),
    );
  const createFolder = async (parent, options = {}) => {
    if (
      !parent ||
      (!options.anyParent &&
        !provider.roots.some(
          (root) =>
            parent === root ||
            (parent.startsWith(root + path.sep) && findNode(parent)),
        ))
    )
      throw new Error("Папка не принадлежит видимому дереву каталога.");
    // Не разрешаем подменять подключённый путь символической ссылкой.
    const actual = await fs.realpath(parent);
    if (actual !== parent || !(await fs.stat(parent)).isDirectory())
      throw new Error("Папка-родитель недоступна или является ссылкой.");
    if (
      options.project &&
      Object.entries(provider.preferences).some(
        ([folder, value]) =>
          value.project &&
          !value.projectContainer &&
          (parent === folder || parent.startsWith(folder + path.sep)),
      )
    )
      throw new Error(
        "Внутри единого проекта создаются обычные папки. Включите у родителя режим «Проект + папка», чтобы создавать вложенные проекты.",
      );
    const name =
      options.name ??
      (await vscode.window.showInputBox({
        title: options.title || `Создать папку внутри ${parent}`,
        prompt: options.prompt,
        placeHolder: options.placeHolder || "Название новой папки",
        validateInput: (value) =>
          badFolderName(value.trim())
            ? "Укажите одно имя до 120 символов, без / и запрещённых имён"
            : undefined,
      }));
    if (name === undefined) return;
    const text = name.trim();
    if (badFolderName(text)) throw new Error("Недопустимое имя папки.");
    // Повторно проверяем родителя после ввода, до записи на диск.
    if (
      (await fs.realpath(parent)) !== parent ||
      !(await fs.stat(parent)).isDirectory()
    )
      throw new Error("Папка-родитель изменилась.");
    let folder = path.join(parent, text);
    if (folder === parent || path.dirname(folder) !== parent)
      throw new Error("Некорректное имя папки.");
    try {
      await fs.mkdir(folder); // Без recursive: существующий файл/папка не перезаписывается.
    } catch (error) {
      // Категория могла существовать на диске, но не показываться (пустая).
      if (error.code !== "EEXIST" || !options.reuseExisting) throw error;
      const info = await fs.lstat(folder);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error(`«${text}» уже существует и не является папкой.`);
      folder = await fs.realpath(folder);
      if (path.dirname(folder) !== parent)
        throw new Error("Папка-категория указывает за пределы родителя.");
    }
    if (insideRoots(folder)) {
      try {
        await provider.addFolder(folder, options.project);
      } catch (error) {
        throw new Error(
          `Папка создана на диске (${folder}), но не удалось сохранить её в каталоге: ${error.message}`,
        );
      }
      view.expandFolder?.(parent);
    }
    return folder;
  };
  // Пошаговый выбор: показываем только один уровень групп, внутрь — по нажатию.
  const pickProjectParent = () =>
    new Promise((resolve) => {
      sortByActivity(provider.nodes, activity.times);
      const quick = vscode.window.createQuickPick();
      quick.title = "Новый проект: где создать?";
      quick.matchOnDescription = true;
      const stack = [];
      const groups = (nodes) =>
        [
          ...new Map(
            nodes
              .filter(
                (node) =>
                  !node.project ||
                  provider.preferences[node.folder]?.projectContainer,
              )
              .map((node) => [node.folder, node]),
          ).values(),
        ].sort(
          (a, b) =>
            (b.activity || 0) - (a.activity || 0) ||
            a.folder.localeCompare(b.folder, "ru", { numeric: true }),
        );
      const createHere = {
        iconPath: new vscode.ThemeIcon("new-folder"),
        tooltip: "Создать проект прямо в этой папке",
      };
      let finished = false;
      const done = (value) => {
        if (finished) return;
        finished = true;
        resolve(value);
        quick.dispose();
      };
      const show = () => {
        const current = stack[stack.length - 1];
        const items = [];
        if (current) {
          items.push(
            {
              label: `$(check) Создать здесь: ${provider.name(current)}`,
              description: current.folder,
              action: "here",
              folder: current.folder,
              alwaysShow: true,
            },
            { label: "$(arrow-left) Назад", action: "back", alwaysShow: true },
          );
        } else {
          items.push({
            label: "$(new-folder) Создать каталог первого уровня…",
            action: "category",
            alwaysShow: true,
          });
          items.push({
            label: "$(folder-opened) Выбрать другую папку на диске…",
            action: "browse",
            alwaysShow: true,
          });
        }
        const children = groups(
          current
            ? current.children
            : provider.nodes.flatMap((root) => root.children),
        );
        if (children.length)
          items.push({
            label: "Папки",
            kind: vscode.QuickPickItemKind.Separator,
          });
        for (const node of children) {
          const inner = groups(node.children).length;
          items.push({
            label: `$(folder) ${provider.name(node)}`,
            description: inner ? `${inner} ›` : "создать здесь",
            action: inner ? "enter" : "here",
            folder: node.folder,
            node,
            buttons: inner ? [createHere] : [],
          });
        }
        quick.buttons = current ? [vscode.QuickInputButtons.Back] : [];
        quick.placeholder = current
          ? `${current.folder} — выберите подпапку или «Создать здесь»`
          : "Поиск существующего каталога; новый каталог — отдельным пунктом";
        quick.value = "";
        quick.items = items;
      };
      const back = () => {
        stack.pop();
        show();
      };
      quick.onDidAccept(() => {
        const item = quick.selectedItems[0];
        if (!item) return;
        if (item.action === "back") return back();
        if (item.action === "enter") {
          stack.push(item.node);
          return show();
        }
        done({ action: item.action, folder: item.folder });
      });
      quick.onDidTriggerButton(() => back());
      quick.onDidTriggerItemButton(({ item }) =>
        done({ action: "here", folder: item.folder }),
      );
      quick.onDidHide(() => done(undefined));
      show();
      quick.show();
    });
  const createProject = async (parent, anyParent = false) => {
    if (provider.roots.includes(parent))
      throw new Error(
        "Выберите каталог внутри корня. На первом уровне создаются только каталоги, не проекты.",
      );
    const folder = await createFolder(parent, {
      anyParent,
      project: true,
      title: `Новый проект в ${parent}`,
      placeHolder: "Название проекта (папки)",
    });
    if (!folder) return;
    await vscode.commands.executeCommand(
      "vscode.openFolder",
      vscode.Uri.file(folder),
      { forceNewWindow: true },
    );
  };
  desktop.createProject = async ({ parent, name, browse }) => {
    if (vscode.env.remoteName)
      throw new Error("Создание доступно только в локальном окне.");
    await provider.syncIndex();
    if (provider.scanning)
      throw new Error("Каталог обновляется. Повторите после завершения.");
    if (provider.roots.includes(parent))
      throw new Error("Выберите каталог внутри корня, а не сам корень.");
    if (
      browse !== true &&
      (!findNode(parent) ||
        (findNode(parent).project &&
          !provider.preferences[parent]?.projectContainer))
    )
      throw new Error("Каталог больше недоступен. Выберите папку заново.");
    const folder = await createFolder(parent, {
      name,
      project: true,
      anyParent: browse === true,
    });
    try {
      await vscode.commands.executeCommand(
        "vscode.openFolder",
        vscode.Uri.file(folder),
        { forceNewWindow: true },
      );
    } catch (error) {
      throw new Error(
        `Проект создан: ${folder}, но окно не открылось: ${error.message}. Откройте его из каталога.`,
      );
    }
    return folder;
  };
  const setProjectMode = async (input, explicit) => {
    await provider.syncIndex();
    const node = findNode(input?.folder);
    if (!node || node.root || provider.roots.includes(node.folder)) return;
    if (explicit) {
      const choice = await vscode.window.showInformationMessage(
        "Сделать её проектом?",
        {
          modal: true,
          detail: `${provider.name(node)}
${node.folder}

Эта папка станет единым проектом. Все вложенные проекты перестанут отображаться отдельно и будут его содержимым. Файлы и папки на диске не изменятся. Вернуть автоматическое определение можно через «Вернуть автоопределение».`,
        },
        "Да",
      );
      if (choice !== "Да") return;
      await provider.syncIndex();
      if (!findNode(node.folder) || provider.roots.includes(node.folder))
        throw new Error("Папка изменилась в каталоге. Выберите её заново.");
      if (
        provider.roots.some((root) => root.startsWith(node.folder + path.sep))
      )
        throw new Error(
          "Внутри отдельно подключён корень каталога. Сначала отключите его, затем назначьте родительскую папку проектом.",
        );
    }
    const info = await fs.lstat(node.folder);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (await fs.realpath(node.folder)) !== node.folder
    )
      throw new Error("Папка недоступна или является ссылкой.");
    await provider.setPreference(node.folder, {
      project: explicit,
      projectContainer: false,
    });
  };
  register("ivolCatalog.toggleProjectContainer", async (input) => {
    await provider.syncIndex();
    const node = findNode(input?.folder);
    if (!node?.project || node.root || provider.roots.includes(node.folder))
      return;
    const enabled = await provider.toggleProjectContainer(node.folder);
    if (enabled) view.expandFolder(node.folder);
  });
  register("ivolCatalog.markProject", (input) => setProjectMode(input, true));
  register("ivolCatalog.autoProject", (input) => setProjectMode(input, false));
  // Правый клик по строке дерева: webview/context передаёт data-vscode-context.
  register("ivolCatalog.newProjectHere", async (input) => {
    const node = findNode(input?.folder);
    if (!node || node.root) return;
    await createProject(node.folder);
  });
  register("ivolCatalog.newProject", async () => {
    const choice = await pickProjectParent();
    if (!choice) return;
    if (choice.action === "category")
      return vscode.commands.executeCommand("ivolCatalog.treeMenu");
    let parent = choice.folder;
    if (choice.action === "browse") {
      const selected = await vscode.window.showOpenDialog({
        title: "Папка, в которой создать новый проект",
        openLabel: "Создать здесь",
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        defaultUri: provider.roots[0]
          ? vscode.Uri.file(provider.roots[0])
          : undefined,
      });
      if (!selected?.[0]) return;
      if (selected[0].scheme !== "file")
        throw new Error("Поддерживаются только локальные папки.");
      parent = await fs.realpath(selected[0].fsPath);
    }
    await createProject(parent, choice.action === "browse");
  });
  register("ivolCatalog.folderMenu", async (input) => {
    const node = findNode(input?.folder);
    if (!node || node.root || input?.recent) return;
    const choices = [
      { label: "$(new-folder) Создать новую папку", value: "create" },
    ];
    if (provider.preferences[node.folder]?.projectContainer)
      choices.push({
        label: "$(new-folder) Создать вложенный проект…",
        value: "nestedProject",
      });
    if (
      !provider.preferences[node.folder]?.project &&
      (!node.project || node.placeholder)
    )
      choices.push({
        label: "$(circle-outline) Сделать проектом…",
        value: "project",
        description: "Одна папка — один проект, без вложенных проектов",
      });
    if (!node.project)
      choices.push({
        label: "$(refresh) Добавить пропущенные папки",
        value: "include",
        description: "Показать существующие подпапки, включая пустые",
      });
    const choice = await vscode.window.showQuickPick(choices, {
      title: `Папка: ${provider.name(node)}`,
    });
    if (choice?.value === "nestedProject") await createProject(node.folder);
    if (choice?.value === "project") await setProjectMode(node, true);
    if (choice?.value === "create") await createFolder(node.folder);
    if (choice?.value === "include")
      await vscode.commands.executeCommand("ivolCatalog.includeFolders", node);
  });
  register("ivolCatalog.treeMenu", async () => {
    // Верхний плюс создаёт только каталог, без запуска создания проекта.
    const roots = provider.roots;
    if (!roots.length)
      return vscode.window.showInformationMessage(
        "Сначала подключите корневую папку.",
      );
    const selected =
      roots.length === 1
        ? roots[0]
        : (
            await vscode.window.showQuickPick(
              roots.map((folder) => ({
                label: path.basename(folder),
                description: folder,
                folder,
              })),
              { title: "Выберите корневую папку" },
            )
          )?.folder;
    if (selected)
      await createFolder(selected, {
        title: "Создать каталог первого уровня",
        placeHolder: "Название каталога, например JOB",
        prompt: `Каталог будет создан внутри ${selected}. Проекты добавляются в него отдельно.`,
      });
  });
  register("ivolCatalog.rename", async (input) => {
    const node = findNode(input?.folder);
    if (!node) return;
    const value = await vscode.window.showInputBox({
      title: "Название в каталоге — папка на диске не изменится",
      prompt: "Очистите поле, чтобы вернуть исходное название",
      value: provider.name(node),
      validateInput: (value) =>
        value.length > 120 || /[\r\n\x00-\x1f]/.test(value)
          ? "Не более 120 символов, без переносов строк"
          : undefined,
    });
    if (value !== undefined)
      await provider.setPreference(node.folder, { name: value.trim() });
  });
  register("ivolCatalog.includeFolders", async (input) => {
    const node = findNode(input?.folder);
    if (!node || node.project) return;
    await provider.setPreference(node.folder, { relaxed: true });
    view.expandFolder?.(node.folder);
  });
  register("ivolCatalog.hide", async (input) => {
    const node = findNode(input?.folder);
    if (!node || node.root) return;
    const choice = await vscode.window.showWarningMessage(
      "Точно скрыть папку?",
      {
        modal: true,
        detail: `${provider.name(node)}\n${node.folder}\n\nПапка и её вложенные проекты исчезнут из каталога. Файлы останутся на диске. Вернуть папку можно в настройках → «Скрыть / вернуть папки».`,
      },
      "Скрыть",
    );
    if (choice !== "Скрыть") return;
    const current = findNode(node.folder);
    if (!current || current.root) return;
    await provider.setPreference(current.folder, { hidden: true });
  });
  register("ivolCatalog.manageHidden", async () => {
    const folders = new Map();
    const walk = (nodes) => {
      for (const node of nodes) {
        if (!node.root) folders.set(node.folder, provider.name(node));
        walk(node.children);
      }
    };
    walk(provider.nodes);
    for (const [folder, value] of Object.entries(provider.preferences)) {
      if (value.hidden)
        folders.set(folder, value.name || path.basename(folder));
    }
    const items = [...folders].map(([folder, label]) => ({
      label,
      description: folder,
      folder,
      picked: !!provider.preferences[folder]?.hidden,
    }));
    const selected = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: "Скрытые папки",
      matchOnDescription: true,
      placeHolder:
        "Отмеченные папки скрыты. Снимите галочку, чтобы вернуть папку. Скрытие группы скрывает всю ветку.",
    });
    if (!selected) return;
    const hidden = new Set(selected.map((item) => item.folder));
    const preferences = { ...provider.preferences };
    for (const item of items)
      preferences[item.folder] = {
        ...preferences[item.folder],
        hidden: hidden.has(item.folder),
      };
    await provider.savePreferences(preferences);
  });

  register("ivolCatalog.settings", () => openSettings(context, provider));
  register("ivolCatalog.toggleMenuBar", async () => {
    if (process.platform !== "darwin") return;
    await desktop.load();
    await provider.updateDesktop({ enabled: !desktop.enabled });
  });
  register("ivolCatalog.refresh", () => provider.refresh(true));
  register("ivolCatalog.toggleNewWindow", async () => {
    await context.globalState.update(WINDOW_KEY, !newWindow());
    await updateMode();
  });

  register("ivolCatalog.openFolder", async (node) => {
    if (!node || typeof node.folder !== "string") return;
    const info = await fs.stat(node.folder);
    if (!info.isDirectory())
      throw new Error("Выбранный путь больше не является папкой.");
    if (node.project) await record(node.folder).catch(report);
    // Освежаем реестр непосредственно перед кликом: окно могло закрыться.
    await windows.sync(windowState()).catch(report);
    const opened = windows.find(canonicalPath(node.folder));
    if (opened?.id === windows.id) return;
    if (opened) {
      const target = vscode.Uri.parse(opened.target);
      if (target.scheme !== "file") {
        vscode.window.showInformationMessage(
          "Проект открыт в несохранённой рабочей области. Сохраните её в файл для переключения из каталога.",
        );
        return;
      }
      // VS Code сначала ищет точное совпадение папки/workspace и фокусирует
      // существующее окно. forceNewWindow защищает исходное окно при гонке закрытия.
      await vscode.commands.executeCommand("vscode.openFolder", target, {
        forceNewWindow: true,
      });
      return;
    }
    await vscode.commands.executeCommand(
      "vscode.openFolder",
      vscode.Uri.file(node.folder),
      {
        forceNewWindow: node.recent || newWindow(),
        forceReuseWindow: !node.recent && !newWindow(),
      },
    );
  });

  await updateMode();
  await updateRoots();

  // Показываем панель один раз, в том числе после обновления с версии 0.1.0.
  // Не меняем глобальные настройки интерфейса и не крадём фокус каждый запуск.
  const welcomeKey = "catalog.webviewReveal.v2";
  if (!context.globalState.get(welcomeKey, false)) {
    // Завершаем activate до focus: webview ждёт окончания активации.
    const timer = setTimeout(() => {
      if (provider.disposed) return;
      void vscode.commands
        .executeCommand("ivolCatalog.panel.focus")
        .then(async () => {
          if (view.visible) await context.globalState.update(welcomeKey, true);
        })
        .catch((error) =>
          output.appendLine(`Не удалось показать панель: ${error.message}`),
        );
    }, 0);
    context.subscriptions.push({ dispose: () => clearTimeout(timer) });
  }
}

module.exports = { activate };
