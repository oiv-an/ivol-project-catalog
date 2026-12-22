const vscode = require("vscode");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const { favoriteLayout } = require("./catalog-index");

class CatalogPanel {
  constructor(context, model) {
    this.context = context;
    this.model = model;
    this.events = new vscode.EventEmitter();
    this.onDidChangeVisibility = this.events.event;
    this.subscription = model.onDidChangeTreeData(() => this.render());
    this.allowed = new Map();
  }
  get visible() {
    return this.view?.visible || false;
  }
  async reveal() {
    this.render();
  }
  expandFolder(folder) {
    void this.view?.webview.postMessage({ type: "expandFolder", folder });
  }
  async resolveWebviewView(view) {
    this.view = view;
    const root = vscode.Uri.joinPath(this.context.extensionUri, "media");
    view.webview.options = { enableScripts: true, localResourceRoots: [root] };
    console.info(
      "Каталог проектов: создание панели",
      this.context.extension.packageJSON.version,
    );
    let css, js;
    try {
      [css, js] = await Promise.all([
        fs.readFile(vscode.Uri.joinPath(root, "catalog.css").fsPath, "utf8"),
        fs.readFile(vscode.Uri.joinPath(root, "catalog.js").fsPath, "utf8"),
      ]);
    } catch (error) {
      view.webview.html =
        "<html><body>Не удалось загрузить панель каталога. Подробности в журнале Extension Host.</body></html>";
      console.error("Каталог проектов: ресурсы панели", error);
      return;
    }
    const nonce = randomBytes(16).toString("hex");
    const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"><style nonce="${nonce}">${css}</style></head><body>
      <div id="catalogContent">
      <nav aria-label="Управление каталогом"><button data-command="addRoot" title="Подключить папку">＋</button><button data-command="refresh" title="Переиндексировать все проекты">↻</button><button id="indexWarning" class="index-warning" data-command="refresh" type="button" title="Индекс неполный: проверьте доступ/лимиты. Нажмите, чтобы переиндексировать" aria-label="Индекс неполный. Переиндексировать" hidden>⚠</button><button data-command="settings" title="Настройки">⚙</button><label><input id="newWindow" type="checkbox">Новое окно</label></nav>
      <div class="catalog-search" role="search" aria-label="Поиск в каталоге"><input id="catalogSearch" type="search" placeholder="Поиск папок и проектов…" aria-label="Поиск папок и проектов по названию" aria-controls="tree opened recent favorites" autocomplete="off" spellcheck="false"><button id="clearSearch" type="button" title="Очистить поиск (Escape)" aria-label="Очистить поиск" hidden>×</button></div>
      <button class="new-project" data-command="newProject" type="button" title="Создать папку нового проекта и открыть её в новом окне"><span class="new-project-icon" aria-hidden="true">＋</span>Новый проект</button>
      <div id="catalogStatus" class="catalog-status" role="status" aria-live="polite" aria-atomic="true"></div>
      <section id="openedBlock" class="block recent"><header><h2>Открытые проекты</h2></header><div id="opened"></div></section>
      <section id="favoritesBlock" class="block favorites"><header id="favoritesHeader"><h2>⭐ Избранное</h2><span id="favoritesCount" class="count"></span><button id="favoritesExpand" type="button" title="Развернуть все папки" aria-label="Развернуть все папки" aria-pressed="false" hidden><svg class="expand-all" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 3l4 4 4-4M4 9l4 4 4-4"/></svg><svg class="collapse-all" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 7l4-4 4 4M4 13l4-4 4 4"/></svg></button><button id="favoritesMode" type="button" title="Разложить избранное как в структуре папок" aria-label="Разложить избранное как в структуре папок" aria-pressed="false"><svg class="mode-manual" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3 4h10M3 8h10M3 12h10"/></svg><svg class="mode-structure" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3 2v11h4M3 7h4M9 5h5M9 12h5"/></svg></button><button id="addFavoriteHeader" type="button" title="Добавить заголовок-разделитель" aria-label="Добавить заголовок-разделитель"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M5 2v7M11 2v7M5 5.5h6M2 13h12"/></svg></button><button id="addFavoriteGroup" type="button" title="Создать папку в избранном" aria-label="Создать папку в избранном"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M2 4V3h4l2 2h6v8H2V4ZM8 7v4M6 9h4"/></svg></button></header><div id="favorites"></div><p id="favoritesEmpty" class="empty">Нажмите ☆ у проекта, чтобы добавить его сюда.</p></section>
      <section id="recentBlock" class="block recent"><header><h2>Последние активные проекты</h2></header><div id="recent"></div></section>
      <section id="treeBlock" class="block tree"><header><h2 id="treeTitle">Дерево проектов</h2><button id="treeMode" type="button" title="Показать все проекты по последней активности" aria-label="Показать все проекты по последней активности" aria-pressed="false"><svg class="mode-clock" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="6"/><path d="M8 4v4l3 2"/></svg><svg class="mode-folder" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M2 4V3h4l2 2h6v8H2V4Z"/></svg></button><button id="treeMenu" type="button" title="Создать каталог первого уровня" aria-label="Создать каталог первого уровня">＋</button></header><div id="tree"></div><div id="archiveSection" class="archive" hidden><button id="archiveToggle" class="archive-head" type="button" aria-expanded="false"><span class="toggle-mark" aria-hidden="true">▸</span><span class="archive-icon" aria-hidden="true">🗄</span><span id="archiveTitle">ARCHIVE</span><span id="archiveCount" class="count"></span></button><div id="archive" role="list" aria-label="Архив проектов" hidden></div></div></section>
      </div>
      <div id="catalogOverlay" class="catalog-overlay" hidden><div class="catalog-busy" role="status" aria-live="polite" aria-atomic="true"><span class="spinner" aria-hidden="true"></span><span id="catalogBusyText">Обновление каталога…</span></div></div>
      <script nonce="${nonce}">${js}</script></body></html>`;
    const subscriptions = [
      view.onDidChangeVisibility(() => {
        this.events.fire({ visible: view.visible });
        this.render();
      }),
      view.webview.onDidReceiveMessage(async (message) => {
        try {
          if (!message || typeof message !== "object") return;
          if (message.type === "ready") {
            console.info(
              "Каталог проектов: интерфейс готов",
              this.context.extension.packageJSON.version,
            );
            return this.render();
          }
          if (message.type === "clientError") {
            console.error(
              "Каталог проектов: ошибка интерфейса",
              String(message.message).slice(0, 1000),
            );
            return;
          }
          if (
            ["addFavoriteGroup", "addFavoriteHeader"].includes(message.type)
          ) {
            const header = message.type === "addFavoriteHeader";
            const name = (
              await vscode.window.showInputBox({
                prompt: header
                  ? "Текст заголовка"
                  : "Название папки в избранном",
                validateInput: (v) =>
                  v.trim() ? undefined : "Введите название",
              })
            )?.trim();
            if (name)
              await this.model.addFavoriteGroup(name.slice(0, 100), header);
            return this.render();
          }
          if (
            ["renameFavoriteGroup", "removeFavoriteGroup"].includes(
              message.type,
            ) &&
            typeof message.groupId === "string"
          ) {
            const group = this.model.favoriteGroups.find(
              (g) => g.id === message.groupId,
            );
            if (!group) return this.render();
            if (message.type === "renameFavoriteGroup") {
              const name = (
                await vscode.window.showInputBox({
                  prompt: group.header
                    ? "Текст заголовка"
                    : "Название папки в избранном",
                  value: group.name,
                  validateInput: (v) =>
                    v.trim() ? undefined : "Введите название",
                })
              )?.trim();
              if (name && name !== group.name)
                await this.model.renameFavoriteGroup(
                  group.id,
                  name.slice(0, 100),
                );
            } else if (group.header) {
              await this.model.removeFavoriteGroup(group.id);
            } else {
              const answer = await vscode.window.showWarningMessage(
                `Удалить папку «${group.name}»? Проекты останутся в избранном.`,
                { modal: true },
                "Удалить",
              );
              if (answer === "Удалить")
                await this.model.removeFavoriteGroup(group.id);
            }
            return this.render();
          }
          if (
            message.type === "moveFavoriteToGroup" &&
            typeof message.id === "string" &&
            typeof message.groupId === "string"
          ) {
            const source = this.allowed.get(message.id);
            if (
              !this.model.scanning &&
              source?.project &&
              (message.groupId === "" ||
                this.model.favoriteGroups.some(
                  (g) => g.id === message.groupId && !g.header,
                ))
            )
              await this.model.moveFavoriteToGroup(
                source.folder,
                message.groupId,
              );
            return this.render();
          }
          if (message.type === "placeFavorite") {
            const resolve = (id, groupId) => {
              if (typeof groupId === "string")
                return this.model.favoriteGroups.some((g) => g.id === groupId)
                  ? { groupId }
                  : undefined;
              const node = this.allowed.get(id);
              return node?.project ? { folder: node.folder } : undefined;
            };
            const source = resolve(message.id, message.groupId);
            const target = resolve(message.targetId, message.targetGroupId);
            if (
              !this.model.scanning &&
              source &&
              target &&
              typeof message.after === "boolean"
            )
              await this.model.placeFavorite(source, target, message.after);
            return this.render();
          }
          if (
            message.type === "move" &&
            typeof message.id === "string" &&
            typeof message.targetId === "string"
          ) {
            const source = this.allowed.get(message.id);
            const target = this.allowed.get(message.targetId);
            if (source?.project && target && !target.project && !target.recent)
              await vscode.commands.executeCommand(
                "ivolCatalog.moveProject",
                source,
                target,
              );
            return this.render();
          }
          if (
            message.type === "revealArchive" &&
            typeof message.path === "string"
          ) {
            await vscode.commands.executeCommand(
              "ivolCatalog.revealArchive",
              message.path,
            );
            return;
          }
          if (
            [
              "open",
              "rename",
              "hide",
              "includeFolders",
              "folderMenu",
              "markProject",
              "toggleProjectContainer",
              "toggleFavorite",
              "archiveProject",
            ].includes(message.type) &&
            typeof message.id === "string"
          ) {
            const node = this.allowed.get(message.id);
            if (node)
              await vscode.commands.executeCommand(
                `ivolCatalog.${message.type === "open" ? "openFolder" : message.type}`,
                node,
              );
          } else if (
            message.type === "command" &&
            [
              "addRoot",
              "refresh",
              "settings",
              "toggleNewWindow",
              "manageHidden",
              "treeMenu",
              "newProject",
            ].includes(message.command)
          ) {
            await vscode.commands.executeCommand(
              `ivolCatalog.${message.command}`,
            );
          }
          this.render();
        } catch (error) {
          vscode.window.showErrorMessage(`Каталог проектов: ${error.message}`);
        }
      }),
    ];
    view.onDidDispose(() => {
      subscriptions.forEach((s) => s.dispose());
      if (this.view === view) this.view = undefined;
    });
    view.webview.html = html;
    this.render();
  }
  render() {
    if (!this.view) return;
    this.allowed.clear();
    const favorites = new Set(this.model.favorites);
    const convert = (node) => {
      this.allowed.set(node.id, node);
      const windowStatus = node.project
        ? this.model.windowStatus?.(node.folder) || ""
        : "";
      return {
        id: node.id,
        name: this.model.name(node),
        empty: !!node.empty,
        placeholder: !!node.placeholder,
        relaxed: !!this.model.preferences[node.folder]?.relaxed,
        explicitProject: !!this.model.preferences[node.folder]?.project,
        projectContainer:
          !!this.model.preferences[node.folder]?.projectContainer,
        canMarkProject:
          !node.root &&
          (!node.project || node.placeholder) &&
          !this.model.roots.includes(node.folder) &&
          !this.model.preferences[node.folder]?.project,
        folder: node.folder,
        project: !!node.project,
        favorite: favorites.has(node.folder),
        current: windowStatus === "current",
        opened: windowStatus === "open",
        agent: windowStatus ? this.model.agentStatus?.(node.folder) || "" : "",
        agentSource: windowStatus
          ? this.model.agentSource?.(node.folder) || ""
          : "",
        date: node.modified
          ? new Date(node.modified).toLocaleString("ru-RU", {
              day: "2-digit",
              month: "2-digit",
              year: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            })
          : "",
        count: node.project ? null : this.model.countProjects(node),
        children: node.children.map(convert),
      };
    };
    const rows = this.model.getChildren();
    const favoriteGroups = this.model.favoriteGroups;
    const grouped = new Set(favoriteGroups.flatMap((g) => g.folders));
    const favoriteNodes = this.model.favoriteProjects;
    const favoriteByFolder = new Map(favoriteNodes.map((n) => [n.folder, n]));
    void this.view.webview.postMessage({
      type: "state",
      current: this.model.currentFolder,
      scanning: this.model.scanning,
      initialized:
        this.model.initialized &&
        this.model.scannedRoots === JSON.stringify(this.model.roots),
      scanError: this.model.scanError,
      indexWarning: this.model.indexWarning || "",
      rootCount: this.model.roots.length,
      favorites: favoriteNodes
        .filter((n) => !grouped.has(n.folder))
        .map(convert),
      favoriteGroups: favoriteGroups.map((g) => ({
        id: g.id,
        name: g.name,
        header: g.header,
        items: g.folders.flatMap((f) =>
          favoriteByFolder.has(f) ? [convert(favoriteByFolder.get(f))] : [],
        ),
      })),
      favoriteOrder: favoriteLayout({
        favorites: this.model.favorites,
        favoriteGroups,
        favoriteOrder: this.model.sharedIndex?.favoriteOrder,
      }),
      favoritesCount: favorites.size,
      opened: (this.model.roots.length
        ? this.model.openProjects || []
        : []
      ).map(convert),
      recent: (this.model.roots.length ? this.model.topProjects || [] : []).map(
        convert,
      ),
      tree: rows.filter((n) => !n.section && !n.recent).map(convert),
      allProjects: (this.model.roots.length
        ? this.model.allProjects || []
        : []
      ).map(function withActivity(node) {
        return {
          ...convert(node),
          activityDate: node.activity
            ? new Date(node.activity).toLocaleString("ru-RU", {
                day: "2-digit",
                month: "2-digit",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })
            : "",
          children: node.children.map(withActivity),
        };
      }),
      archive: this.model.roots.length ? this.model.archiveTree || [] : [],
      newWindow: this.context.globalState.get("catalog.newWindow", true),
      hasRoots: this.model.roots.length > 0,
    });
  }
  dispose() {
    this.subscription.dispose();
    this.events.dispose();
  }
}
module.exports = { CatalogPanel };
