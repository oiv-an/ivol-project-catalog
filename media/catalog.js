const api = acquireVsCodeApi();
let activityView = api.getState()?.activityView === true;
// Favorites view: false = manual folders, true = grouped like the catalog tree.
let favoritesStructure = api.getState()?.favoritesStructure === true;
window.addEventListener("error", (event) =>
  api.postMessage({ type: "clientError", message: event.message }),
);
window.addEventListener("unhandledrejection", (event) =>
  api.postMessage({ type: "clientError", message: String(event.reason) }),
);
// Раскрытия живут только в этой панели, не восстанавливаются из webview state.
const expanded = new Set();
const searchCollapsed = new Set();
let query = "";
const searchInput = document.getElementById("catalogSearch");
const clearSearch = document.getElementById("clearSearch");
const matchesSearch = (node) => node.name.toLocaleLowerCase().includes(query);
function filterTree(nodes) {
  if (!query) return nodes;
  return nodes.flatMap((node) => {
    const children = filterTree(node.children);
    return matchesSearch(node) || children.length
      ? [{ ...node, children }]
      : [];
  });
}
let lastCurrent;
let expansionInitialized = false;
let state;
let dragged;
let deferredState;
function finishDrag() {
  dragged = undefined;
  document
    .querySelectorAll(".drop-target, .favorite-before, .favorite-after")
    .forEach((el) =>
      el.classList.remove("drop-target", "favorite-before", "favorite-after"),
    );
  if (deferredState) {
    const data = deferredState;
    deferredState = undefined;
    window.dispatchEvent(new MessageEvent("message", { data }));
  }
}
// Drop above/below an element of Favorites = place the dragged item there.
function placeDropTarget(element, target, accepts, zone) {
  const clear = () =>
    element.classList.remove("favorite-before", "favorite-after", "drop-target");
  const position = (event) => {
    const box = element.getBoundingClientRect();
    const ratio = (event.clientY - box.top) / box.height;
    return zone ? zone(ratio) : ratio > 0.5 ? "after" : "before";
  };
  element.ondragover = (event) => {
    if (!accepts()) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const place = position(event);
    clear();
    element.classList.add(
      place === "into" ? "drop-target" : `favorite-${place}`,
    );
  };
  element.ondragleave = (event) => {
    if (!element.contains(event.relatedTarget)) clear();
  };
  element.ondrop = (event) => {
    if (!accepts()) return;
    event.preventDefault();
    const place = position(event);
    api.postMessage(
      place === "into"
        ? {
            type: "moveFavoriteToGroup",
            id: dragged.id,
            groupId: target.targetGroupId,
          }
        : {
            type: "placeFavorite",
            id: dragged.id,
            groupId: dragged.groupId,
            ...target,
            after: place === "after",
          },
    );
    finishDrag();
  };
}
function dragGroup(line, group) {
  line.draggable = true;
  line.ondragstart = (event) => {
    dragged = { id: `g:${group.id}`, groupId: group.id, folder: "" };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-ivol-group", group.id);
  };
  line.ondragend = finishDrag;
}
const isExpanded = (id) =>
  query ? !searchCollapsed.has(id) : expanded.has(id);
function findAncestors(nodes, current) {
  for (const node of nodes) {
    if (node.folder === current) return [];
    const ancestors = findAncestors(node.children, current);
    if (ancestors) return [node.id, ...ancestors];
  }
  return null;
}
function row(node, depth, recent) {
  const container = document.createElement("div");
  container.setAttribute("role", "listitem");
  const line = document.createElement("div");
  line.className =
    "row" +
    (node.current ? " current" : node.opened ? " opened" : "") +
    (recent ? " recent-row" : "");
  line.title = node.folder;
  if (node.project) {
    line.draggable = true;
    line.ondragstart = (event) => {
      dragged = node;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-ivol-project", node.id);
    };
    line.ondragend = finishDrag;
    if (node.id.startsWith("favorite:"))
      placeDropTarget(line, { targetId: node.id }, () => {
        if (!dragged || favoritesStructure) return false;
        // Inside a folder, dragged folders are handled by the outer container.
        return dragged.groupId
          ? !line.closest(".favorite-group")
          : dragged.project && dragged.folder !== node.folder;
      });
  } else if (!recent) {
    const accepts = () =>
      dragged?.project &&
      !dragged.id.startsWith("favorite:") &&
      dragged.folder !== node.folder &&
      !node.folder.startsWith(dragged.folder + "/") &&
      !node.folder.startsWith(dragged.folder + "\\");
    line.ondragover = (event) => {
      if (!accepts()) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      line.classList.add("drop-target");
    };
    line.ondragleave = (event) => {
      if (!line.contains(event.relatedTarget))
        line.classList.remove("drop-target");
    };
    line.ondrop = (event) => {
      event.preventDefault();
      if (accepts())
        api.postMessage({ type: "move", id: dragged.id, targetId: node.id });
      finishDrag();
    };
  }
  // Правый клик → «Создать тут новый проект» (menus.webview/context).
  if (!recent)
    line.dataset.vscodeContext = JSON.stringify({
      webviewSection: "folder",
      folder: node.folder,
      ivolExplicitProject: !!node.explicitProject,
      ivolProject: !!node.project,
      ivolProjectContainer: !!node.projectContainer,
      ivolCanMark: !!node.canMarkProject,
      preventDefaultContextMenuItems: true,
    });
  const toggle = document.createElement("button");
  toggle.className = "toggle";
  if (!recent && node.children.length) {
    toggle.textContent = isExpanded(node.id) ? "▾" : "▸";
    toggle.setAttribute(
      "aria-label",
      `${isExpanded(node.id) ? "Свернуть" : "Раскрыть"} ${node.name}`,
    );
    toggle.setAttribute("aria-expanded", String(isExpanded(node.id)));
    toggle.onclick = () => {
      if (query) {
        if (searchCollapsed.has(node.id)) searchCollapsed.delete(node.id);
        else searchCollapsed.add(node.id);
      } else if (expanded.has(node.id)) expanded.delete(node.id);
      else expanded.add(node.id);
      render();
    };
  } else {
    toggle.classList.add("spacer");
    toggle.tabIndex = -1;
    toggle.setAttribute("aria-hidden", "true");
  }
  const button = document.createElement("button");
  button.className = "entry";
  if (node.current) button.setAttribute("aria-current", "true");
  button.setAttribute(
    "aria-label",
    `${node.project ? "Проект" : "Группа"} ${node.name}${node.current ? ", текущее окно" : node.opened ? ", открыт в другом окне, перейти" : ""}`,
  );
  if (!node.project && node.children.length && !recent)
    button.setAttribute("aria-expanded", String(isExpanded(node.id)));
  const heading = document.createElement("span");
  heading.className = "name-line";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = node.name;
  name.title = node.folder;
  heading.append(name);
  if (!node.project) {
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = `(${node.count})`;
    heading.append(count);
  }
  if (node.empty || node.placeholder) {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = node.empty ? "Пустая" : "Папка";
    heading.append(badge);
  }
  if (node.current || node.opened) {
    const labels = {
      running: "Агент выполняет задачу",
      waiting: "Агент ждёт ответа или подтверждения",
      stopped: "Агент остановлен / ожидает возобновления",
      completed: "Выбранная задача завершена",
      idle: "Задача открыта, агент не работает; завершение не подтверждено",
      none: "Задача не выбрана",
      inactive: "Расширение агента не активировано",
      unknown: "Статус агента недоступен",
    };
    const label = labels[node.agent];
    const badge = document.createElement("span");
    badge.className = label
      ? `agent-badge agent-${node.agent}`
      : "window-badge";
    badge.textContent = label
      ? { running: "◌", completed: "●", none: "○", unknown: "?" }[node.agent] ||
        "■"
      : "●";
    const windowLabel = node.current
      ? "Проект в этом окне"
      : "Нажмите, чтобы перейти в открытое окно проекта";
    const agentName = node.agentSource || "ИИ-агент";
    badge.title = label
      ? `${windowLabel}. ${agentName}: ${label}.`
      : windowLabel;
    badge.setAttribute("role", "img");
    badge.setAttribute("aria-label", badge.title);
    heading.append(badge);
  }
  const date = document.createElement("span");
  date.className = "date";
  date.textContent = node.date
    ? node.date.replace(/^(\d{2}\.\d{2})\.\d{2}(\d{2}).*$/, "$1.$2")
    : "—";
  date.title = node.date
    ? `${node.activityDate !== undefined ? "Последняя активность" : "Изменён"}: ${node.date}`
    : "Нет даты изменения";
  date.setAttribute("aria-label", date.title);
  button.append(heading, date);
  button.onclick = () => {
    if (node.project) api.postMessage({ type: "open", id: node.id });
    else if (node.children.length && !recent) toggle.click();
  };
  line.append(toggle, button);
  if (node.project) {
    const favorite = document.createElement("button");
    favorite.className = "row-action favorite-action";
    favorite.textContent = node.favorite ? "★" : "☆";
    favorite.title = node.favorite
      ? "Убрать из избранного"
      : "Добавить в избранное";
    favorite.setAttribute("aria-label", `${favorite.title}: ${node.name}`);
    favorite.setAttribute("aria-pressed", String(!!node.favorite));
    favorite.onclick = () =>
      api.postMessage({ type: "toggleFavorite", id: node.id });
    line.append(favorite);
  }
  if (!node.project) {
    const open = document.createElement("button");
    open.className = "group-open";
    open.textContent = "Открыть";
    open.title = "Открыть папку в VS Code";
    open.setAttribute("aria-label", `Открыть папку ${node.name} в VS Code`);
    open.onclick = () => api.postMessage({ type: "open", id: node.id });
    line.append(open);
  }
  const action = (type, text, title) => {
    const control = document.createElement("button");
    control.className = "row-action";
    control.textContent = text;
    control.title = title;
    control.setAttribute("aria-label", `${title}: ${node.name}`);
    control.onclick = () => api.postMessage({ type, id: node.id });
    line.append(control);
    return control;
  };
  if (!recent && node.canMarkProject)
    action("markProject", "◎", "Сделать эту папку единым проектом");
  if (!recent)
    action(
      "folderMenu",
      "＋",
      "Действия с папкой: создать, назначить проектом, добавить пропущенные",
    );
  if (!recent && node.project) {
    const containerToggle = action(
      "toggleProjectContainer",
      "",
      node.projectContainer
        ? "Проект + папка: скрыть вложенные папки"
        : "Проект + папка: заново просканировать и показать вложенные папки",
    );
    containerToggle.classList.add("container-toggle");
    containerToggle.setAttribute(
      "aria-pressed",
      String(!!node.projectContainer),
    );
    containerToggle.innerHTML =
      '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M2 2h4v4H2zM10 10h4v4h-4zM4 6v6h6M10 4h4M12 2v4"/></svg>';
  }
  action("rename", "✎", "Изменить название в каталоге");
  action("hide", "⊘", "Скрыть папку (вернуть можно в настройках)");
  if (!recent && node.project)
    action(
      "archiveProject",
      "🗄",
      "Архивировать: сжать в ARCHIVE и убрать из дерева",
    );
  container.append(line);
  if (!recent && node.children.length && isExpanded(node.id)) {
    const children = document.createElement("div");
    children.className = "children";
    children.setAttribute("role", "list");
    children.setAttribute("aria-label", `Внутри ${node.name}`);
    for (const child of node.children)
      children.append(row(child, depth + 1, false));
    container.append(children);
  }
  return container;
}
// Structure-view groups are collapsed by default; expanded ones live per panel session.
const expandedStructure = new Set();
let structureIds = [];
const collapsedGroups = new Set(api.getState()?.collapsedGroups || []);
const saveCollapsedGroups = () =>
  api.setState({ ...api.getState(), collapsedGroups: [...collapsedGroups] });
// Drop a project (favorite or from any list) onto an element = move to group.
function groupDropTarget(element, groupId) {
  const accepts = () => dragged?.project && !favoritesStructure;
  element.ondragover = (event) => {
    if (!accepts()) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    element.classList.add("drop-target");
  };
  element.ondragleave = (event) => {
    if (!element.contains(event.relatedTarget))
      element.classList.remove("drop-target");
  };
  element.ondrop = (event) => {
    event.preventDefault();
    if (accepts())
      api.postMessage({ type: "moveFavoriteToGroup", id: dragged.id, groupId });
    finishDrag();
  };
}
function groupAction(line, group, type, text, title) {
  const control = document.createElement("button");
  control.className = "row-action";
  control.textContent = text;
  control.title = title;
  control.setAttribute("aria-label", `${title}: ${group.name}`);
  control.onclick = () => api.postMessage({ type, groupId: group.id });
  line.append(control);
}
function favoriteHeaderRow(group) {
  const line = document.createElement("div");
  line.className = "row favorite-divider";
  line.setAttribute("role", "listitem");
  const name = document.createElement("span");
  name.className = "divider-name";
  name.textContent = group.name;
  line.append(name);
  groupAction(line, group, "renameFavoriteGroup", "✎", "Изменить заголовок");
  groupAction(line, group, "removeFavoriteGroup", "×", "Удалить заголовок");
  dragGroup(line, group);
  placeDropTarget(
    line,
    { targetGroupId: group.id },
    () => dragged && dragged.groupId !== group.id,
  );
  return line;
}
function favoriteGroupRow(group, items, manual = true) {
  const container = document.createElement("div");
  container.setAttribute("role", "listitem");
  container.className = "favorite-group";
  const open = query
    ? true
    : manual
      ? !collapsedGroups.has(group.id)
      : expandedStructure.has(group.id);
  const line = document.createElement("div");
  line.className = "row favorite-group-head";
  if (manual) {
    const target = { targetGroupId: group.id };
    dragGroup(line, group);
    // Projects: upper edge = above the folder, middle = into it, lower edge of
    // a collapsed folder = below it.
    placeDropTarget(
      line,
      target,
      () => dragged?.project,
      (ratio) =>
        ratio < 0.3 ? "before" : ratio > 0.7 && !open ? "after" : "into",
    );
    // Folders and headers are placed around the whole folder block.
    placeDropTarget(
      container,
      target,
      () => dragged?.groupId && dragged.groupId !== group.id,
    );
  }
  const toggle = document.createElement("button");
  toggle.className = "toggle";
  toggle.textContent = open ? "▾" : "▸";
  toggle.setAttribute("aria-expanded", String(open));
  toggle.setAttribute(
    "aria-label",
    `${open ? "Свернуть" : "Раскрыть"} папку ${group.name}`,
  );
  toggle.onclick = () => {
    if (query) return;
    if (!manual) {
      if (expandedStructure.has(group.id)) expandedStructure.delete(group.id);
      else expandedStructure.add(group.id);
    } else {
      if (collapsedGroups.has(group.id)) collapsedGroups.delete(group.id);
      else collapsedGroups.add(group.id);
      saveCollapsedGroups();
    }
    render();
  };
  const button = document.createElement("button");
  button.className = "entry";
  button.setAttribute("aria-label", `Папка избранного ${group.name}`);
  button.setAttribute("aria-expanded", String(open));
  const heading = document.createElement("span");
  heading.className = "name-line";
  const icon = document.createElement("span");
  icon.className = "group-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "📁";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = group.name;
  const count = document.createElement("span");
  count.className = "count";
  count.textContent = `(${group.items.length})`;
  heading.append(icon, name, count);
  button.append(heading);
  button.onclick = () => toggle.click();
  line.append(toggle, button);
  for (const [type, text, title] of manual
    ? [
        ["renameFavoriteGroup", "✎", "Переименовать папку"],
        [
          "removeFavoriteGroup",
          "×",
          "Удалить папку (проекты останутся в избранном)",
        ],
      ]
    : []) {
    groupAction(line, group, type, text, title);
  }
  container.append(line);
  if (open && items.length) {
    const children = document.createElement("div");
    children.className = "children";
    children.setAttribute("role", "list");
    children.setAttribute("aria-label", `Внутри ${group.name}`);
    for (const item of items) children.append(row(item, 1, true));
    container.append(children);
  }
  return container;
}
const favoritesHeader = document.getElementById("favoritesHeader");
groupDropTarget(favoritesHeader, "");
document.getElementById("addFavoriteGroup").onclick = (event) => {
  event.stopPropagation();
  api.postMessage({ type: "addFavoriteGroup" });
};
document.getElementById("addFavoriteHeader").onclick = (event) => {
  event.stopPropagation();
  api.postMessage({ type: "addFavoriteHeader" });
};
const favoritesExpandButton = document.getElementById("favoritesExpand");
favoritesExpandButton.onclick = (event) => {
  event.stopPropagation();
  if (query) return;
  if (favoritesStructure) {
    if (structureIds.some((id) => expandedStructure.has(id)))
      expandedStructure.clear();
    else structureIds.forEach((id) => expandedStructure.add(id));
  } else {
    const ids = manualFolderIds();
    if (ids.some((id) => !collapsedGroups.has(id)))
      ids.forEach((id) => collapsedGroups.add(id));
    else ids.forEach((id) => collapsedGroups.delete(id));
    saveCollapsedGroups();
  }
  render();
};
const manualFolderIds = () =>
  (state?.favoriteGroups || []).filter((g) => !g.header).map((g) => g.id);
// Visible in both views whenever Favorites has at least one folder.
function updateExpandButton(ids, isOpen) {
  const anyOpen = ids.some(isOpen);
  favoritesExpandButton.hidden = !ids.length;
  favoritesExpandButton.classList.toggle("all-open", anyOpen);
  favoritesExpandButton.title = anyOpen
    ? "Свернуть все папки"
    : "Развернуть все папки";
  favoritesExpandButton.setAttribute("aria-label", favoritesExpandButton.title);
  favoritesExpandButton.setAttribute("aria-pressed", String(anyOpen));
}
const favoritesModeButton = document.getElementById("favoritesMode");
favoritesModeButton.onclick = (event) => {
  event.stopPropagation();
  favoritesStructure = !favoritesStructure;
  // Every switch into structure view starts with all folders collapsed.
  expandedStructure.clear();
  api.setState({ ...api.getState(), favoritesStructure });
  render();
};
function favoriteSections() {
  const filter = (nodes) => (query ? nodes.filter(matchesSearch) : nodes);
  const manualGroups = state.favoriteGroups || [];
  favoritesModeButton.classList.toggle("structure-view", favoritesStructure);
  favoritesModeButton.title = favoritesStructure
    ? "Показать мои папки (ручная сортировка)"
    : "Разложить избранное как в структуре папок";
  favoritesModeButton.setAttribute("aria-label", favoritesModeButton.title);
  favoritesModeButton.setAttribute("aria-pressed", String(favoritesStructure));
  document.getElementById("addFavoriteGroup").hidden = favoritesStructure;
  document.getElementById("addFavoriteHeader").hidden = favoritesStructure;
  if (!favoritesStructure) {
    updateExpandButton(manualFolderIds(), (id) => !collapsedGroups.has(id));
    return {
      favorites: filter(state.favorites),
      favoriteGroups: manualGroups
        .map((group) => ({ group, items: filter(group.items), manual: true }))
        .filter(({ items }) => !query || items.length),
    };
  }
  // Parent folder names of every project in the catalog tree, in tree order.
  const trails = new Map();
  const order = new Map();
  (function walk(nodes, trail) {
    for (const node of nodes) {
      if (node.project) {
        trails.set(node.folder, trail);
        const key = trail.join(" / ");
        if (!order.has(key)) order.set(key, order.size);
      }
      walk(node.children || [], [...trail, node.name]);
    }
  })(state.tree, []);
  const byKey = new Map();
  for (const node of filter([
    ...manualGroups.flatMap((g) => g.items),
    ...state.favorites,
  ])) {
    const key = (trails.get(node.folder) || []).join(" / ");
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(node);
  }
  const sections = [...byKey].sort(
    (a, b) => (order.get(a[0]) ?? 1e9) - (order.get(b[0]) ?? 1e9),
  );
  structureIds = sections
    .filter(([key]) => key)
    .map(([key]) => `structure:${key}`);
  updateExpandButton(structureIds, (id) => expandedStructure.has(id));
  return {
    favorites: byKey.get("") || [],
    favoriteGroups: sections
      .filter(([key]) => key)
      .map(([key, items]) => ({
        group: { id: `structure:${key}`, name: key, items },
        items,
        manual: false,
      })),
  };
}
function render() {
  if (!state) return;
  const focused = document.activeElement?.closest(".row")?.title;
  const focusedBlock = document.activeElement?.closest(".block")?.id;
  const focusedFavorite =
    document.activeElement?.classList.contains("favorite-action");
  const scroll = window.scrollY;
  const withActivityDate = (nodes) =>
    nodes.map((node) => ({
      ...node,
      date: node.activityDate,
      children: withActivityDate(node.children || []),
    }));
  const tree = activityView
    ? filterTree(withActivityDate(state.allProjects || []))
    : filterTree(state.tree);
  document.getElementById("treeTitle").textContent = activityView
    ? "Все проекты"
    : "Дерево проектов";
  const modeButton = document.getElementById("treeMode");
  modeButton.classList.toggle("activity-view", activityView);
  modeButton.title = activityView
    ? "Вернуть дерево папок"
    : "Все проекты: последние использованные или изменённые сверху";
  modeButton.setAttribute("aria-label", modeButton.title);
  modeButton.setAttribute("aria-pressed", String(activityView));
  const opened = query ? state.opened.filter(matchesSearch) : state.opened;
  const recent = query ? state.recent.filter(matchesSearch) : state.recent;
  const { favorites, favoriteGroups } = favoriteSections();
  const favoritesShown =
    favorites.length + favoriteGroups.reduce((s, g) => s + g.items.length, 0);
  const hasRows =
    state.opened.length > 0 ||
    state.recent.length > 0 ||
    state.tree.length > 0 ||
    state.favorites.length > 0;
  const noMatches =
    query &&
    !tree.length &&
    !opened.length &&
    !recent.length &&
    !favoritesShown;
  document.getElementById("favoritesBlock").hidden = !!query && !favoritesShown;
  document.getElementById("favoritesCount").textContent =
    `${state.favoritesCount}`;
  const favoritesEmpty = document.getElementById("favoritesEmpty");
  favoritesEmpty.hidden = favoritesShown > 0 || favoriteGroups.length > 0;
  favoritesEmpty.textContent = state.favoritesCount
    ? "Избранные проекты скрыты или недоступны. Верните папку в каталог."
    : "Нажмите ☆ у проекта, чтобы добавить его сюда.";
  clearSearch.hidden = !searchInput.value;
  document.getElementById("openedBlock").hidden = !!query && !opened.length;
  document.getElementById("recentBlock").hidden = !!query && !recent.length;
  const loading =
    state.hasRoots &&
    (state.scanning || (!state.initialized && !state.scanError));
  const content = document.getElementById("catalogContent");
  content.inert = loading;
  content.classList.toggle("catalog-disabled", loading);
  content.setAttribute("aria-busy", String(loading));
  document.getElementById("catalogOverlay").hidden = !loading;
  const warning = document.getElementById("indexWarning");
  warning.hidden = loading || !state.indexWarning;
  if (state.indexWarning)
    warning.title = `${state.indexWarning} Нажмите, чтобы переиндексировать.`;
  const busyText = hasRows ? "Обновление каталога…" : "Загрузка проектов…";
  const busyLabel = document.getElementById("catalogBusyText");
  if (busyLabel.textContent !== busyText) busyLabel.textContent = busyText;
  const plural = state.rootCount > 1;
  const message = !state.hasRoots
    ? "Нажмите +, чтобы подключить папку"
    : loading
      ? hasRows
        ? "Обновляем…"
        : `${plural ? "Папки подключены" : "Папка подключена"}. Загружаем проекты…`
      : state.scanError ||
        (noMatches
          ? "Папки и проекты не найдены"
          : !hasRows
            ? `${plural ? "В подключённых папках" : "В подключённой папке"} проекты не найдены`
            : "");
  const status = document.getElementById("catalogStatus");
  // Не переобъявлять тот же live status при фоновой синхронизации активности.
  if (
    status.dataset.message !== message ||
    status.dataset.loading !== String(loading)
  ) {
    status.dataset.message = message;
    status.dataset.loading = String(loading);
    status.replaceChildren();
    if (loading) {
      const spinner = document.createElement("span");
      spinner.className = "spinner";
      spinner.setAttribute("aria-hidden", "true");
      status.append(spinner);
    }
    const text = document.createElement("span");
    text.textContent = message;
    status.append(text);
    status.hidden = loading || !message;
  }
  for (const [id, nodes] of [
    ["favorites", favorites],
    ["opened", opened],
    ["recent", recent],
    ["tree", tree],
  ]) {
    const target = document.getElementById(id);
    target.setAttribute("role", "list");
    target.setAttribute("aria-busy", String(loading));
    target.replaceChildren();
    if (id === "favorites" && !favoritesStructure) {
      const items = new Map([
        ...favoriteGroups.map(({ group, items }) => [
          `g:${group.id}`,
          () =>
            group.header
              ? favoriteHeaderRow(group)
              : favoriteGroupRow(group, items),
        ]),
        ...nodes.map((node) => [node.id, () => row(node, 0, true)]),
      ]);
      for (const key of state.favoriteOrder) {
        const build = items.get(key);
        if (build) target.append(build());
      }
      continue;
    }
    if (id === "favorites")
      for (const { group, items, manual } of favoriteGroups)
        target.append(favoriteGroupRow(group, items, manual));
    for (const node of nodes) target.append(row(node, 0, id !== "tree"));
  }
  renderArchive();
  document.getElementById("newWindow").checked = state.newWindow;
  if (focused && !loading) {
    const rows = [...document.querySelectorAll(".row")];
    const target =
      rows.find(
        (el) =>
          el.title === focused && el.closest(".block")?.id === focusedBlock,
      ) || rows.find((el) => el.title === focused);
    target
      ?.querySelector(focusedFavorite ? ".favorite-action" : ".entry")
      ?.focus({ preventScroll: true });
  }
  window.scrollTo(0, scroll);
}
const archiveOpen = new Set(api.getState()?.archiveOpen || []);
const saveArchiveOpen = () =>
  api.setState({ ...api.getState(), archiveOpen: [...archiveOpen] });
const formatSize = (bytes) =>
  bytes >= 1048576
    ? `${(bytes / 1048576).toFixed(1)} МБ`
    : `${Math.max(1, Math.round(bytes / 1024))} КБ`;
const countFiles = (nodes) =>
  nodes.reduce((sum, n) => sum + (n.dir ? countFiles(n.children) : 1), 0);
function archiveRow(node) {
  const container = document.createElement("div");
  container.setAttribute("role", "listitem");
  const line = document.createElement("div");
  line.className = "row archive-row";
  line.title = node.path;
  const toggle = document.createElement("button");
  toggle.className = "toggle";
  const open = query || archiveOpen.has(node.path);
  if (node.dir && node.children.length) {
    toggle.textContent = open ? "▾" : "▸";
    toggle.setAttribute(
      "aria-label",
      `${open ? "Свернуть" : "Раскрыть"} ${node.name}`,
    );
    toggle.setAttribute("aria-expanded", String(open));
    toggle.onclick = () => {
      if (archiveOpen.has(node.path)) archiveOpen.delete(node.path);
      else archiveOpen.add(node.path);
      saveArchiveOpen();
      render();
    };
  } else {
    toggle.classList.add("spacer");
    toggle.tabIndex = -1;
    toggle.setAttribute("aria-hidden", "true");
  }
  const button = document.createElement("button");
  button.className = "entry";
  const heading = document.createElement("span");
  heading.className = "name-line";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = (node.dir ? "" : "📦 ") + node.name;
  heading.append(name);
  if (node.dir) {
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = `(${countFiles(node.children)})`;
    heading.append(count);
  }
  const date = document.createElement("span");
  date.className = "date";
  if (!node.dir) {
    const d = new Date(node.modified);
    const pad = (n) => String(n).padStart(2, "0");
    date.textContent = `${formatSize(node.size)} · ${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${String(d.getFullYear()).slice(2)}`;
  }
  button.append(heading, date);
  button.setAttribute(
    "aria-label",
    node.dir
      ? `Папка архива ${node.name}`
      : `Архив ${node.name}, показать в Finder`,
  );
  button.title = node.dir ? node.path : `Показать в Finder: ${node.path}`;
  button.onclick = () => {
    if (node.dir) toggle.click();
    else api.postMessage({ type: "revealArchive", path: node.path });
  };
  line.append(toggle, button);
  container.append(line);
  if (node.dir && node.children.length && open) {
    const children = document.createElement("div");
    children.className = "children";
    children.setAttribute("role", "list");
    for (const child of node.children) children.append(archiveRow(child));
    container.append(children);
  }
  return container;
}
function filterArchive(nodes) {
  if (!query) return nodes;
  return nodes.flatMap((node) => {
    const children = filterArchive(node.children);
    return node.name.toLocaleLowerCase().includes(query) || children.length
      ? [{ ...node, children }]
      : [];
  });
}
function renderArchive() {
  const section = document.getElementById("archiveSection");
  const roots = activityView ? [] : filterArchive(state.archive || []);
  section.hidden = !roots.length;
  if (!roots.length) return;
  const list = document.getElementById("archive");
  const head = document.getElementById("archiveToggle");
  const open = !!query || archiveOpen.has("__section");
  head.setAttribute("aria-expanded", String(open));
  head.title = open ? "Свернуть архив" : "Показать архив проектов";
  head.querySelector(".toggle-mark").textContent = open ? "▾" : "▸";
  document.getElementById("archiveTitle").textContent =
    roots.length === 1 ? roots[0].name : "ARCHIVE";
  document.getElementById("archiveCount").textContent =
    `(${countFiles(roots)})`;
  list.hidden = !open;
  list.replaceChildren();
  if (!open) return;
  const items = roots.length === 1 ? roots[0].children : roots;
  for (const node of items) list.append(archiveRow(node));
}
document.getElementById("archiveToggle").onclick = () => {
  if (archiveOpen.has("__section")) archiveOpen.delete("__section");
  else archiveOpen.add("__section");
  saveArchiveOpen();
  render();
};
function updateSearch() {
  query = searchInput.value.trim().toLocaleLowerCase();
  searchCollapsed.clear();
  render();
}
searchInput.addEventListener("input", updateSearch);
clearSearch.onclick = () => {
  searchInput.value = "";
  updateSearch();
  searchInput.focus();
};
searchInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && searchInput.value) {
    event.preventDefault();
    event.stopPropagation();
    clearSearch.click();
  }
});
document.getElementById("treeMode").onclick = () => {
  activityView = !activityView;
  api.setState({ ...api.getState(), activityView });
  render();
};
document.getElementById("treeMenu").onclick = () =>
  api.postMessage({ type: "command", command: "treeMenu" });
document
  .querySelectorAll("[data-command]")
  .forEach(
    (button) =>
      (button.onclick = () =>
        api.postMessage({ type: "command", command: button.dataset.command })),
  );
document.getElementById("newWindow").onchange = () =>
  api.postMessage({ type: "command", command: "toggleNewWindow" });
window.addEventListener("message", ({ data }) => {
  if (data.type === "expandFolder") {
    const visit = (nodes, folder) => {
      for (const node of nodes) {
        if (node.folder === folder) return node.id;
        const found = visit(node.children, folder);
        if (found) return found;
      }
    };
    for (const nodes of [state?.tree || [], state?.allProjects || []]) {
      const id = visit(nodes, data.folder);
      if (id) expanded.add(id);
    }
    render();
    return;
  }
  if (data.type !== "state") return;
  if (dragged) {
    if (data.scanning) {
      deferredState = undefined;
      finishDrag();
    } else {
      deferredState = data;
      return;
    }
  }
  state = data;
  if (
    state.current &&
    (!expansionInitialized || state.current !== lastCurrent)
  ) {
    const ancestors = findAncestors(state.tree, state.current);
    // Не завершать инициализацию до появления активного пути в данных.
    if (ancestors) {
      expanded.clear();
      for (const id of ancestors) expanded.add(id);
      for (const id of findAncestors(state.allProjects || [], state.current) ||
        [])
        expanded.add(id);
      lastCurrent = state.current;
      expansionInitialized = true;
    }
  } else if (
    !state.current &&
    !state.scanning &&
    (state.initialized || !state.hasRoots) &&
    (!expansionInitialized || lastCurrent !== undefined)
  ) {
    expanded.clear();
    lastCurrent = undefined;
    expansionInitialized = true;
  }
  render();
});
api.postMessage({ type: "ready" });
