import AppKit
import Foundation
import Darwin
import ApplicationServices

struct Agent: Decodable { let status: String; let folder: String?; let source: String? }
struct Project: Decodable { let folder: String; let name: String }
struct CatalogGroup: Decodable { let folder: String; let name: String; let children: [CatalogGroup] }
struct Creation: Decodable { let `protocol`: Int; let groups: [CatalogGroup] }
struct CreationResult: Decodable { let id: String; let folder: String?; let error: String? }
struct Desktop: Decodable {
    let `protocol`: Int
    let menuBar: Bool
    let labelLength: Int
    let focused: Bool
    let agentTime: Double
    let projects: [Project]
    let creation: Creation?
}
struct Control: Decodable { let enabled: Bool; let time: Double; let labelLength: Int? }
struct WindowEntry: Decodable {
    let id: String
    let pid: Int32
    let time: Double
    let target: String
    let agent: Agent?
    let desktop: Desktop?
}
struct Item {
    let folder: String
    let name: String
    let target: String
    let status: String
    let source: String
    let focused: Bool
    var minimized: Bool? = nil
}

final class MenuController: NSObject, NSApplicationDelegate {
    let storage: URL
    let cli: String
    let lockFD: Int32
    var standalone: Bool
    var connectedWindows = 0
    var timer: Timer?
    var animationTimer: Timer?
    var animationFrame = 0
    var iconRanges: [(range: NSRange, status: String)] = []
    var items: [Item] = []
    // Связываем реестр проектов с реальным окном только при подтверждённом фокусе.
    // Названия окон не уникальны и не подходят для определения проекта.
    var nativeWindows: [String: AXUIElement] = [:]
    var focusCandidate: (id: String, window: AXUIElement, heartbeat: Double)?
    var strip: NSStatusItem?
    var segments: [(folder: String?, start: CGFloat, end: CGFloat)] = []
    var creationPopover: NSPopover?
    var parentButton: NSPopUpButton?
    var nameField: NSTextField?
    var creationMessage: NSTextField?
    var createButton: NSButton?
    var selectedParent: String?
    var browseParent = false
    var creationWindow: WindowEntry?
    var pendingCreation: (id: String, file: URL, time: Date)?
    var labelLength = 4
    var lastOpen = Date.distantPast
    var launching = false
    var emptyTicks = 0
    var recoveryWork: DispatchWorkItem?
    var clientsGraceUntil = Date().addingTimeInterval(60)
    var lastTick = Date()
    // Только последнее действие: диагностика не накапливает историю кликов.
    var lastClick: [String: Any] = [:]
    var lastSwitch: [String: Any] = [:]
    let manager = FileManager.default

    init(storage: URL, cli: String, lockFD: Int32, standalone: Bool) {
        self.storage = storage
        self.cli = cli
        self.lockFD = lockFD
        self.standalone = standalone
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let workspace = NSWorkspace.shared.notificationCenter
        workspace.addObserver(self, selector: #selector(restoreMenuBar), name: NSWorkspace.didWakeNotification, object: nil)
        workspace.addObserver(self, selector: #selector(restoreMenuBar), name: NSWorkspace.sessionDidBecomeActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(restoreMenuBar), name: NSApplication.didChangeScreenParametersNotification, object: nil)
        tick()
        let timer = Timer(timeInterval: 2, target: self, selector: #selector(tick), userInfo: nil, repeats: true)
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        let animation = Timer(timeInterval: 0.125, target: self, selector: #selector(animateIcons), userInfo: nil, repeats: true)
        RunLoop.main.add(animation, forMode: .common)
        animation.tolerance = 0.03
        animationTimer = animation
    }

    @objc func restoreMenuBar() {
        // После сна AppKit может считать старый элемент видимым, хотя строка
        // меню уже пересоздана. Восстанавливаем регистрацию, сохраняя autosaveName.
        clientsGraceUntil = Date().addingTimeInterval(60)
        emptyTicks = 0
        recoveryWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.creationPopover?.close()
            if let strip = self.strip { NSStatusBar.system.removeStatusItem(strip) }
            self.strip = nil
            self.tick()
        }
        recoveryWork = work
        // Объединяем уведомления пробуждения/мониторов, даём системе обновить экраны.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1, execute: work)
    }

    func readWindows() -> [WindowEntry] {
        let now = Date().timeIntervalSince1970 * 1000
        guard let urls = try? manager.contentsOfDirectory(at: storage, includingPropertiesForKeys: nil) else { return [] }
        return urls.compactMap { url in
            guard !url.lastPathComponent.hasPrefix("."), url.pathExtension == "json",
                  let data = try? Data(contentsOf: url),
                  let window = try? JSONDecoder().decode(WindowEntry.self, from: data),
                  window.pid > 0, now - window.time >= 0, now - window.time < 30000,
                  kill(window.pid, 0) == 0 || errno == EPERM else { return nil }
            return window
        }
    }

    var windowDetection: [String: Any] = [:]

    func axValue(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var value: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard error == .success else {
            windowDetection["lastAXError"] = ["attribute": attribute, "code": error.rawValue]
            return nil
        }
        return value
    }

    func minimizedStates(_ windows: [WindowEntry]) -> [String: Bool] {
        let trusted = AXIsProcessTrusted()
        windowDetection = ["accessibilityTrusted": trusted]
        let liveIDs = Set(windows.map { $0.id })
        nativeWindows = nativeWindows.filter { liveIDs.contains($0.key) }
        guard trusted else { nativeWindows.removeAll(); focusCandidate = nil; return [:] }
        var editorURL = URL(fileURLWithPath: cli).resolvingSymlinksInPath()
        while editorURL.path != "/" && editorURL.pathExtension.lowercased() != "app" {
            editorURL.deleteLastPathComponent()
        }
        guard let editor = NSWorkspace.shared.runningApplications.first(where: {
            !$0.isTerminated && $0.bundleURL?.resolvingSymlinksInPath().path == editorURL.path
        }) else { nativeWindows.removeAll(); return [:] }
        let app = AXUIElementCreateApplication(editor.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 0.2)
        let focused = windows.filter { $0.desktop?.focused == true }
        windowDetection["editorActive"] = editor.isActive
        windowDetection["focusedRegistryIDs"] = focused.map { $0.id }
        let previousCandidate = focusCandidate
        focusCandidate = nil
        if editor.isActive, focused.count == 1,
           let value = axValue(app, kAXFocusedWindowAttribute),
           CFGetTypeID(value) == AXUIElementGetTypeID() {
            let native = value as! AXUIElement
            if (axValue(native, kAXMinimizedAttribute) as? Bool) == false {
                focusCandidate = (focused[0].id, native, focused[0].time)
                // Ждём следующего heartbeat: при переключении реестр может ещё
                // содержать фокус предыдущего окна. Не связываем по одному снимку.
                if let candidate = previousCandidate, candidate.id == focused[0].id,
                   CFEqual(candidate.window, native), focused[0].time > candidate.heartbeat {
                    nativeWindows = nativeWindows.filter { $0.key == focused[0].id || !CFEqual($0.value, native) }
                    nativeWindows[focused[0].id] = native
                }
            }
        }
        mapByTitle(app, windows)
        var states: [String: Bool] = [:]
        for (id, native) in nativeWindows {
            if let minimized = axValue(native, kAXMinimizedAttribute) as? Bool {
                states[id] = minimized
            }
        }
        windowDetection["mappedWindowIDs"] = Array(nativeWindows.keys).sorted()
        windowDetection["minimizedByWindowID"] = states
        return states
    }

    func windowDescription(_ item: Item) -> String {
        if item.minimized == true { return " · Окно свёрнуто" }
        if item.minimized == nil { return " · Свёрнутость не определена" }
        return ""
    }

    // Запасное сопоставление без ожидания фокуса: заголовок окна VS Code
    // заканчивается на «— ИМЯ_ПАПКИ». Связываем только однозначные пары:
    // одно окно реестра с этим именем и ровно одно несопоставленное AX-окно.
    func mapByTitle(_ app: AXUIElement, _ windows: [WindowEntry]) {
        let unmapped = windows.filter { nativeWindows[$0.id] == nil }
        guard !unmapped.isEmpty,
              let list = axValue(app, kAXWindowsAttribute) as? [AXUIElement] else { return }
        let mapped = Array(nativeWindows.values)
        let free = list.filter { candidate in !mapped.contains(where: { CFEqual($0, candidate) }) }
        var names: [String: Int] = [:]
        for window in windows {
            guard let projects = window.desktop?.projects, projects.count == 1 else { continue }
            names[projects[0].name, default: 0] += 1
        }
        var byTitle: [String] = []
        for window in unmapped {
            guard let projects = window.desktop?.projects, projects.count == 1,
                  names[projects[0].name] == 1 else { continue }
            let name = projects[0].name
            let matches = free.filter { native in
                guard let title = axValue(native, kAXTitleAttribute) as? String else { return false }
                return title == name || title.hasSuffix(" — " + name) || title.hasSuffix(" - " + name)
            }
            guard matches.count == 1 else { continue }
            nativeWindows[window.id] = matches[0]
            byTitle.append(window.id)
        }
        if !byTitle.isEmpty { windowDetection["titleMappedIDs"] = byTitle }
    }

    @objc func enableWindowDetection() {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
    }

    @objc func tick() {
        let tickTime = Date()
        if tickTime.timeIntervalSince(lastTick) > 15 || tickTime < lastTick {
            restoreMenuBar()
        }
        lastTick = tickTime
        let control = (try? Data(contentsOf: storage.appendingPathComponent(".menubar-control.json")))
            .flatMap { try? JSONDecoder().decode(Control.self, from: $0) }
        if let control = control {
            // Постоянный выбор общий для приложения и плагина, включая первый запуск.
            if !control.enabled { NSApp.terminate(nil); return }
            standalone = false
        }
        let windows = readWindows()
        let enabled = windows.filter { $0.desktop?.protocol == 1 && $0.desktop?.menuBar == true }
        connectedWindows = windows.filter { $0.desktop?.protocol == 1 }.count
        if !enabled.isEmpty { standalone = false }
        let noClients = control == nil ? enabled.isEmpty : connectedWindows == 0
        if noClients && !standalone {
            if Date() < clientsGraceUntil {
                // Сохраняем проекты при временно устаревших heartbeat окон,
                // но не показываем старый статус агента как актуальный.
                items = items.map { Item(folder: $0.folder, name: $0.name, target: $0.target,
                                        status: "unknown", source: $0.source, focused: false) }
                render()
                writeHeartbeat()
                return
            }
            emptyTicks += 1
            // Небольшой запас на перезапуск последнего Extension Host.
            if emptyTicks >= 3 { NSApp.terminate(nil) }
            return
        }
        emptyTicks = 0
        if let length = control?.labelLength {
            labelLength = min(12, max(2, length))
        } else if let configuration = (enabled.isEmpty ? windows : enabled)
            .filter({ $0.desktop?.protocol == 1 }).sorted(by: { $0.time > $1.time }).first?.desktop {
            labelLength = min(12, max(2, configuration.labelLength))
        }
        let now = Date().timeIntervalSince1970 * 1000
        let rank = ["running": 8, "waiting": 7, "stopped": 6, "completed": 5, "idle": 4, "unknown": 3, "none": 2, "inactive": 1, "": 0]
        let minimized = minimizedStates(windows)
        var grouped: [String: Item] = [:]
        // Все окна нового протокола, не только инициатор запуска помощника.
        for window in windows.sorted(by: { $0.id < $1.id }) {
            guard let desktop = window.desktop, desktop.protocol == 1 else { continue }
            for project in desktop.projects where project.folder.hasPrefix("/") {
                var status = window.agent?.status ?? ""
                var source = window.agent?.source ?? ""
                if let agentFolder = window.agent?.folder, !agentFolder.isEmpty, agentFolder != project.folder {
                    status = "none"
                    source = ""
                }
                if !status.isEmpty && (now - desktop.agentTime > 10000 || now - desktop.agentTime < 0) {
                    status = "unknown"
                }
                if rank[status] == nil { status = "unknown" }
                let item = Item(folder: project.folder, name: project.name, target: window.target,
                                status: status, source: source, focused: desktop.focused, minimized: minimized[window.id])
                if let previous = grouped[project.folder] {
                    let chosen = desktop.focused ? item : previous
                    let better = (rank[status] ?? 0) > (rank[previous.status] ?? 0)
                    let agentStatus = better ? status : previous.status
                    let agentSource = better ? source : ((rank[status] ?? 0) == (rank[previous.status] ?? 0) && previous.source.isEmpty ? source : previous.source)
                    grouped[project.folder] = Item(folder: chosen.folder, name: chosen.name, target: chosen.target,
                                                   status: agentStatus, source: agentSource, focused: previous.focused || desktop.focused,
                                                   minimized: previous.minimized == false || item.minimized == false ? false
                                                       : (previous.minimized == true && item.minimized == true ? true : nil))
                } else { grouped[project.folder] = item }
            }
        }
        items = grouped.values.sorted {
            let order = $0.name.localizedStandardCompare($1.name)
            return order == .orderedSame ? $0.folder < $1.folder : order == .orderedAscending
        }
        pollCreation()
        render()
        writeHeartbeat()
    }

    func writeHeartbeat() {
        let buttonWindow = strip?.button?.window
        let heartbeat: [String: Any] = [
            "protocol": 1, "pid": getpid(), "time": Date().timeIntervalSince1970 * 1000,
            "standalone": standalone, "connectedWindows": connectedWindows,
            "projects": items.count, "statusItemVisible": strip?.isVisible ?? false,
            "buttonWindowVisible": buttonWindow?.isVisible ?? false,
            "buttonTitle": strip?.button?.attributedTitle.string ?? "",
            "buttonTitles": strip.map { [$0.button?.attributedTitle.string ?? ""] } ?? [],
            "statusItemCount": strip == nil ? 0 : 1,
            "buttonFrame": buttonWindow.map { NSStringFromRect($0.frame) } ?? "",
            "screen": buttonWindow?.screen?.localizedName ?? "",
            "version": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "",
            "launching": launching, "lastClick": lastClick, "lastSwitch": lastSwitch,
            "windowDetection": windowDetection
        ]
        if let data = try? JSONSerialization.data(withJSONObject: heartbeat) {
            try? data.write(to: storage.appendingPathComponent(".menubar-heartbeat.json"), options: .atomic)
        }
    }

    func shortLabels() -> [String: String] {
        func start(_ item: Item) -> String { String(item.name.prefix(labelLength)).uppercased() }
        let groups = Dictionary(grouping: items, by: start)
        var result: [String: String] = [:]
        for item in items {
            var text = start(item)
            if (groups[text]?.count ?? 0) > 1 {
                text = String(item.name.prefix(labelLength)).uppercased() + "…" + String(item.name.suffix(3)).uppercased()
            }
            result[item.folder] = text
        }
        let duplicates = Dictionary(grouping: items, by: { result[$0.folder]! })
        for group in duplicates.values where group.count > 1 {
            for (index, item) in group.enumerated() {
                let parent = URL(fileURLWithPath: item.folder).deletingLastPathComponent().lastPathComponent
                // Номер гарантирует различимость даже одинаковых родительских имён.
                result[item.folder]! += "·" + String(parent.prefix(2)).uppercased() + "\(index + 1)"
            }
        }
        return result
    }

    func state(_ status: String) -> (String, NSColor, String) {
        switch status {
        case "running": return ("↻", .systemGreen, "Агент работает")
        case "waiting": return ("◷", .systemOrange, "Агент ждёт ответа")
        case "stopped": return ("Ⅱ", .secondaryLabelColor, "Агент остановлен")
        case "completed": return ("●", .systemGreen, "Выбранная задача завершена")
        case "idle": return ("·", .secondaryLabelColor, "Задача открыта · агент не работает, завершение не подтверждено")
        case "none": return ("○", .secondaryLabelColor, "Задача не выбрана")
        case "inactive": return ("○", .secondaryLabelColor, "Агент не активирован")
        case "unknown": return ("?", .systemOrange, "Статус агента недоступен или устарел")
        default: return ("·", .secondaryLabelColor, "Агент не установлен")
        }
    }

    func stateText(_ item: Item) -> String {
        let base = state(item.status).2
        return item.source.isEmpty ? base : "\(item.source): \(base)"
    }

    func menuForProjects() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let connection = NSMenuItem(title: connectedWindows > 0
            ? "Подключено окон VS Code: \(connectedWindows)"
            : "Приложение работает · ожидание VS Code", action: nil, keyEquivalent: "")
        connection.isEnabled = false
        menu.addItem(connection)
        let create = NSMenuItem(title: "Новый проект…", action: #selector(showCreation), keyEquivalent: "")
        create.target = self
        menu.addItem(create)
        menu.addItem(.separator())
        if items.isEmpty {
            let item = NSMenuItem(title: "Нет открытых проектов каталога", action: nil, keyEquivalent: "")
            item.isEnabled = false
            menu.addItem(item)
        }
        for project in items {
            let info = state(project.status)
            let marker = project.minimized == true ? " ↘↖" : ""
            let item = NSMenuItem(title: "\(info.0)\(marker) \(project.name) — \(stateText(project))\(windowDescription(project))", action: #selector(menuClicked(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = project.folder
            item.toolTip = project.folder
            if project.focused { item.state = .on }
            menu.addItem(item)
        }
        menu.addItem(.separator())
        if !AXIsProcessTrusted() {
            let access = NSMenuItem(title: "↘↖ Включить определение свёрнутых окон…", action: #selector(enableWindowDetection), keyEquivalent: "")
            access.target = self
            menu.addItem(access)
        } else {
            let hint = NSMenuItem(title: "↘↖ Для определения сначала активируйте каждое окно", action: nil, keyEquivalent: "")
            hint.isEnabled = false
            menu.addItem(hint)
        }
        let note = NSMenuItem(title: "Настройки: VS Code → Проекты → ⚙", action: nil, keyEquivalent: "")
        note.isEnabled = false
        menu.addItem(note)
        let quit = NSMenuItem(title: "Завершить IVOL Cataloger", action: #selector(quitApp), keyEquivalent: "")
        quit.target = self
        menu.addItem(quit)
        return menu
    }

    @objc func quitApp() {
        // Иначе включённый плагин автоматически запустит приложение снова.
        let control: [String: Any] = ["enabled": false, "labelLength": labelLength,
                                      "time": Date().timeIntervalSince1970 * 1000]
        do {
            let data = try JSONSerialization.data(withJSONObject: control)
            try data.write(to: storage.appendingPathComponent(".menubar-control.json"), options: .atomic)
            NSApp.terminate(nil)
        } catch {
            notify("Не удалось сохранить выключение: \(error.localizedDescription)")
        }
    }

    func makeStatusItem(name: String, position: Double) -> NSStatusItem {
        // Новые элементы macOS добавляет слева — за разделителем Hidden Bar.
        // Задаём только начальную позицию наших кнопок, ручную перестановку сохраняем.
        let positionKey = "NSStatusItem Preferred Position " + name
        if UserDefaults.standard.object(forKey: positionKey) == nil {
            UserDefaults.standard.set(position, forKey: positionKey)
        }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.autosaveName = name
        return item
    }

    func icon(_ status: String) -> NSAttributedString {
        let frame = animationFrame
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let image = NSImage(size: NSSize(width: 12, height: 12), flipped: false) { _ in
            let color: NSColor = (status == "running" || status == "completed") ? .systemGreen
                : (status == "waiting" || status == "unknown" ? .systemOrange
                    : (status == "none" || status == "inactive" ? NSColor(calibratedWhite: 0.7, alpha: 1)
                        : (status == "idle" ? .secondaryLabelColor : .labelColor)))
            color.setStroke()
            color.setFill()
            if status == "running" {
                for index in 0..<8 {
                    let phase = reduceMotion ? index : (index - frame + 8) % 8
                    color.withAlphaComponent(0.25 + CGFloat(phase) / 7 * 0.75).setStroke()
                    let angle = CGFloat(index) * .pi / 4
                    let ray = NSBezierPath()
                    ray.lineWidth = 1.6
                    ray.lineCapStyle = .round
                    ray.move(to: NSPoint(x: 6 + cos(angle) * 3, y: 6 + sin(angle) * 3))
                    ray.line(to: NSPoint(x: 6 + cos(angle) * 5, y: 6 + sin(angle) * 5))
                    ray.stroke()
                }
            } else if status == "waiting" {
                let circle = NSBezierPath(ovalIn: NSRect(x: 1.5, y: 1.5, width: 9, height: 9))
                circle.lineWidth = 1.3; circle.stroke()
                let hands = NSBezierPath(); hands.lineWidth = 1.3; hands.lineCapStyle = .round
                hands.move(to: NSPoint(x: 6, y: 9)); hands.line(to: NSPoint(x: 6, y: 6)); hands.line(to: NSPoint(x: 8, y: 5)); hands.stroke()
            } else if status == "stopped" {
                NSBezierPath(roundedRect: NSRect(x: 3, y: 2, width: 2, height: 8), xRadius: 0.5, yRadius: 0.5).fill()
                NSBezierPath(roundedRect: NSRect(x: 7, y: 2, width: 2, height: 8), xRadius: 0.5, yRadius: 0.5).fill()
            } else if status == "unknown" {
                ("?" as NSString).draw(at: NSPoint(x: 2.5, y: -1), withAttributes: [.font: NSFont.boldSystemFont(ofSize: 12), .foregroundColor: color])
            } else if status == "inactive" || status == "none" {
                let circle = NSBezierPath(ovalIn: NSRect(x: 1.5, y: 1.5, width: 9, height: 9)); circle.lineWidth = 1.6; circle.stroke()
            } else if status == "completed" {
                NSBezierPath(ovalIn: NSRect(x: 1.5, y: 1.5, width: 9, height: 9)).fill()
            } else {
                NSBezierPath(ovalIn: NSRect(x: 4, y: 4, width: 4, height: 4)).fill()
            }
            return true
        }
        let attachment = NSTextAttachment()
        attachment.image = image
        attachment.bounds = NSRect(x: 0, y: -2, width: 12, height: 12)
        return NSAttributedString(attachment: attachment)
    }

    @objc func animateIcons() {
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
              let button = strip?.button, strip?.isVisible == true,
              iconRanges.contains(where: { $0.status == "running" }) else { return }
        animationFrame = (animationFrame + 1) % 8
        let title = NSMutableAttributedString(attributedString: button.attributedTitle)
        // Меняем только картинки одинакового размера: подписи и зоны кликов не прыгают.
        for entry in iconRanges where entry.status == "running" {
            title.replaceCharacters(in: entry.range, with: icon(entry.status))
        }
        button.attributedTitle = title
    }

    func render() {
        // Один штатный элемент: macOS переносит всю полоску через Command-drag.
        if strip == nil {
            strip = makeStatusItem(name: "ivol.catalog.project-strip", position: 60)
        }
        guard let strip = strip, let button = strip.button else { return }
        strip.isVisible = true
        let labels = shortLabels()
        let title = NSMutableAttributedString(string: "＋", attributes: [
            .font: NSFont.systemFont(ofSize: 15, weight: .medium), .foregroundColor: NSColor.labelColor])
        segments = [("", 0, title.size().width)]
        iconRanges = []
        // Оставляем место системным значкам; остальные проекты доступны в меню +N.
        let screenWidth = button.window?.screen?.frame.width ?? NSScreen.main?.frame.width ?? 1440
        let limit = max(180, min(1200, screenWidth * 0.55))
        for (index, project) in items.enumerated() {
            let font = NSFont.systemFont(ofSize: 12, weight: project.focused ? .semibold : .regular)
            let part = NSMutableAttributedString(string: "  ", attributes: [.font: font])
            let iconOffset = part.length
            part.append(icon(project.status))
            part.append(NSAttributedString(string: (project.minimized == true ? " ↘↖ " : " ") + (labels[project.folder] ?? project.name),
                attributes: [.font: font, .foregroundColor: NSColor.labelColor]))
            let start = title.size().width
            if start + part.size().width > limit - 65 && index > 0 {
                let more = NSAttributedString(string: "  +\(items.count - index)  ",
                    attributes: [.font: NSFont.systemFont(ofSize: 12, weight: .regular), .foregroundColor: NSColor.labelColor])
                title.append(more)
                segments.append((nil, start, title.size().width))
                break
            }
            iconRanges.append((NSRange(location: title.length + iconOffset, length: 1), project.status))
            title.append(part)
            segments.append((project.folder, start, title.size().width))
        }
        strip.length = ceil(title.size().width) + 12
        button.attributedTitle = title
        button.toolTip = "＋ — Новый проект\n\n" + items.map { "\($0.name) — \(stateText($0))\(windowDescription($0))\n\($0.folder)" }.joined(separator: "\n\n")
            + "\n\nКлик по названию — перейти; правый клик — все проекты; ⌘ + перетаскивание — вся полоска"
        button.setAccessibilityLabel("Новый проект; " + items.map { "\($0.name), \(stateText($0))\(windowDescription($0))" }.joined(separator: "; "))
        button.target = self
        button.action = #selector(projectClicked(_:))
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])
    }

    @objc func projectClicked(_ sender: NSStatusBarButton) {
        lastClick = ["time": Date().timeIntervalSince1970 * 1000, "source": "strip"]
        defer { writeHeartbeat() }
        guard let event = NSApp.currentEvent else { lastClick["result"] = "no-event"; return }
        lastClick["eventType"] = event.type.rawValue
        // Command используется самой системой для перестановки, не открываем проект.
        if event.modifierFlags.contains(.command) { lastClick["result"] = "command-drag"; return }
        if event.type == .rightMouseUp {
            lastClick["result"] = "menu"
            menuForProjects().popUp(positioning: nil, at: NSPoint(x: 0, y: sender.bounds.height), in: sender)
            return
        }
        let eventPoint = sender.convert(event.locationInWindow, from: nil)
        guard let buttonWindow = sender.window else { lastClick["result"] = "no-window"; return }
        // Системная строка может передать синтетическое событие с центром кнопки.
        // Для выбора сегмента используем текущий курсор в координатах экрана AppKit.
        let screenPoint = NSEvent.mouseLocation
        let point = sender.convert(buttonWindow.convertPoint(fromScreen: screenPoint), from: nil)
        lastClick["eventPointX"] = Double(eventPoint.x)
        lastClick["eventPointY"] = Double(eventPoint.y)
        lastClick["screenPoint"] = NSStringFromPoint(screenPoint)
        lastClick["coordinateSource"] = "screen-cursor"
        guard sender.bounds.contains(point) else {
            lastClick["result"] = "cursor-outside-show-menu"
            menuForProjects().popUp(positioning: nil, at: NSPoint(x: 0, y: sender.bounds.height), in: sender)
            return
        }
        let titleRect = sender.cell?.titleRect(forBounds: sender.bounds) ?? sender.bounds
        let start = titleRect.midX - sender.attributedTitle.size().width / 2
        let x = point.x - start
        lastClick["pointX"] = Double(point.x)
        lastClick["pointY"] = Double(point.y)
        lastClick["bounds"] = NSStringFromRect(sender.bounds)
        lastClick["titleRect"] = NSStringFromRect(titleRect)
        lastClick["titleWidth"] = Double(sender.attributedTitle.size().width)
        lastClick["textX"] = Double(x)
        lastClick["segments"] = segments.map { ["folder": $0.folder ?? "", "start": Double($0.start), "end": Double($0.end)] as [String: Any] }
        guard let segment = segments.first(where: { x >= $0.start && x < $0.end }) else {
            lastClick["result"] = "miss-show-menu"
            menuForProjects().popUp(positioning: nil, at: NSPoint(x: 0, y: sender.bounds.height), in: sender)
            return
        }
        lastClick["result"] = segment.folder == nil ? "overflow" : "project"
        lastClick["folder"] = segment.folder ?? ""
        if segment.folder == "" { showCreation() }
        else if let folder = segment.folder { openProject(folder) }
        else { menuForProjects().popUp(positioning: nil, at: NSPoint(x: 0, y: sender.bounds.height), in: sender) }
    }

    @objc func showCreation() {
        guard let button = strip?.button else { return }
        if let popover = creationPopover, popover.isShown { popover.performClose(nil); return }
        if pendingCreation != nil { return }
        creationWindow = readWindows().filter { $0.desktop?.creation?.protocol == 1 }
            .sorted { $0.time > $1.time }.first
        let controller = NSViewController()
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 246))
        controller.view = view
        func label(_ text: String, _ y: CGFloat) -> NSTextField {
            let field = NSTextField(labelWithString: text)
            field.frame = NSRect(x: 18, y: y, width: 384, height: 22)
            view.addSubview(field)
            return field
        }
        let heading = label("Новый проект", 210)
        heading.font = .boldSystemFont(ofSize: 15)
        _ = label("Куда", 177)
        let parent = NSPopUpButton(frame: NSRect(x: 15, y: 145, width: 390, height: 30), pullsDown: false)
        parent.setAccessibilityLabel("Каталог для нового проекта")
        let menu = NSMenu()
        menu.autoenablesItems = false
        let placeholder = NSMenuItem(title: "Выберите каталог…", action: nil, keyEquivalent: "")
        menu.addItem(placeholder)
        func addGroups(_ groups: [CatalogGroup], to menu: NSMenu) {
            for group in groups {
                let item = NSMenuItem(title: group.name, action: #selector(selectCreationParent(_:)), keyEquivalent: "")
                item.target = self; item.representedObject = group.folder; item.toolTip = group.folder
                if !group.children.isEmpty {
                    let submenu = NSMenu(); submenu.autoenablesItems = false
                    let here = NSMenuItem(title: "Создать здесь: " + group.name, action: #selector(selectCreationParent(_:)), keyEquivalent: "")
                    here.target = self; here.representedObject = group.folder
                    submenu.addItem(here); submenu.addItem(.separator())
                    addGroups(group.children, to: submenu)
                    item.submenu = submenu
                }
                menu.addItem(item)
            }
        }
        addGroups(creationWindow?.desktop?.creation?.groups ?? [], to: menu)
        menu.addItem(.separator())
        let browse = NSMenuItem(title: "Другая папка на диске…", action: #selector(browseCreationParent), keyEquivalent: "")
        browse.target = self; menu.addItem(browse)
        parent.menu = menu; view.addSubview(parent); parentButton = parent
        _ = label("Название", 116)
        let name = NSTextField(frame: NSRect(x: 18, y: 85, width: 384, height: 26))
        name.placeholderString = "Название проекта (папки)"
        name.setAccessibilityLabel("Название нового проекта")
        name.target = self; name.action = #selector(submitCreation)
        view.addSubview(name); nameField = name
        let message = NSTextField(wrappingLabelWithString: creationWindow == nil
            ? "Нет подключённого окна новой версии. Перезапустите окно VS Code." : "Папка откроется в новом окне VS Code.")
        message.frame = NSRect(x: 18, y: 12, width: 334, height: 62)
        message.font = .systemFont(ofSize: 11); message.textColor = .secondaryLabelColor
        view.addSubview(message); creationMessage = message
        let create = NSButton(title: "", target: self, action: #selector(submitCreation))
        create.image = NSImage(systemSymbolName: "plus.rectangle.on.folder", accessibilityDescription: "Создать проект и открыть новое окно")
        create.bezelStyle = .rounded; create.toolTip = "Создать проект и открыть новое окно (Enter)"
        create.setAccessibilityLabel("Создать проект и открыть новое окно")
        create.frame = NSRect(x: 357, y: 30, width: 45, height: 32)
        create.isEnabled = creationWindow != nil
        view.addSubview(create); createButton = create
        selectedParent = nil; browseParent = false
        let popover = NSPopover(); popover.behavior = .transient
        popover.contentViewController = controller; creationPopover = popover
        let rect = button.cell?.titleRect(forBounds: button.bounds) ?? button.bounds
        popover.show(relativeTo: NSRect(x: rect.minX, y: 0, width: 22, height: button.bounds.height), of: button, preferredEdge: .minY)
        NSApp.activate(ignoringOtherApps: true)
        popover.contentViewController?.view.window?.makeKey()
        popover.contentViewController?.view.window?.makeFirstResponder(name)
    }

    func chooseParent(_ folder: String, browse: Bool) {
        selectedParent = folder; browseParent = browse
        // Отдельный первый пункт показывает выбранную подпапку любого уровня.
        parentButton?.item(at: 0)?.title = URL(fileURLWithPath: folder).lastPathComponent
        parentButton?.selectItem(at: 0); parentButton?.toolTip = folder
        creationMessage?.stringValue = folder
    }

    @objc func selectCreationParent(_ sender: NSMenuItem) {
        guard let folder = sender.representedObject as? String else { return }
        chooseParent(folder, browse: false)
    }

    @objc func browseCreationParent() {
        creationPopover?.behavior = .applicationDefined
        let panel = NSOpenPanel()
        panel.title = "Куда создать новый проект"
        panel.prompt = "Выбрать"
        panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.allowsMultipleSelection = false
        if panel.runModal() == .OK, let url = panel.url {
            chooseParent(url.resolvingSymlinksInPath().path, browse: true)
        }
        creationPopover?.behavior = .transient
    }

    @objc func submitCreation() {
        guard pendingCreation == nil else { return }
        guard let parent = selectedParent else { creationMessage?.stringValue = "Сначала выберите каталог «Куда»."; return }
        let name = (nameField?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != ".", name != "..", name.utf16.count <= 120,
              !name.contains("/"), !name.contains("\\"), name.rangeOfCharacter(from: .controlCharacters) == nil else {
            creationMessage?.stringValue = "Укажите одно имя до 120 символов, без / и \\."; return
        }
        guard let window = creationWindow,
              readWindows().contains(where: { $0.id == window.id && $0.desktop?.creation?.protocol == 1 }) else {
            creationMessage?.stringValue = "Окно VS Code отключилось. Закройте форму и откройте заново."; return
        }
        let id = UUID().uuidString
        let file = storage.appendingPathComponent(".menubar-create-\(window.id).json")
        let request: [String: Any] = ["protocol": 1, "id": id, "windowID": window.id,
            "time": Date().timeIntervalSince1970 * 1000, "parent": parent, "name": name, "browse": browseParent]
        do {
            let data = try JSONSerialization.data(withJSONObject: request)
            try data.write(to: file, options: .atomic)
            pendingCreation = (id, file, Date())
            createButton?.isEnabled = false; nameField?.isEnabled = false; parentButton?.isEnabled = false
            creationPopover?.behavior = .applicationDefined
            creationMessage?.stringValue = "Создаю проект и открываю новое окно…"
        } catch { creationMessage?.stringValue = error.localizedDescription }
    }

    func pollCreation() {
        guard let pending = pendingCreation else { return }
        let resultURL = URL(fileURLWithPath: pending.file.path + ".result")
        if let data = try? Data(contentsOf: resultURL),
           let result = try? JSONDecoder().decode(CreationResult.self, from: data), result.id == pending.id {
            try? manager.removeItem(at: resultURL)
            pendingCreation = nil
            creationPopover?.behavior = .transient
            if let error = result.error {
                creationMessage?.stringValue = error
                createButton?.isEnabled = true; nameField?.isEnabled = true; parentButton?.isEnabled = true
            } else { creationPopover?.performClose(nil) }
        } else if Date().timeIntervalSince(pending.time) > 35 {
            // Не переотправляем: расширение могло уже создать папку и ещё открывать окно.
            try? manager.removeItem(at: pending.file)
            pendingCreation = nil; creationPopover?.behavior = .transient
            creationMessage?.stringValue = "Нет подтверждения. Проверьте каталог и окна VS Code перед повтором. Закройте форму и откройте заново."
        }
    }

    @objc func menuClicked(_ sender: NSMenuItem) {
        lastClick = ["time": Date().timeIntervalSince1970 * 1000, "source": "menu", "folder": sender.representedObject as? String ?? ""]
        if let folder = sender.representedObject as? String { openProject(folder) }
        writeHeartbeat()
    }

    func notify(_ text: String) {
        let alert = NSAlert()
        alert.messageText = "IVOL Cataloger"
        alert.informativeText = text
        alert.addButton(withTitle: "Понятно")
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }

    func openProject(_ folder: String) {
        guard !launching else { lastClick["ignored"] = "busy"; return }
        guard Date().timeIntervalSince(lastOpen) > 0.7 else { lastClick["ignored"] = "throttled"; return }
        let requestID = UUID().uuidString
        lastSwitch = ["id": requestID, "time": Date().timeIntervalSince1970 * 1000, "folder": folder, "stage": "resolve-window"]
        defer { writeHeartbeat() }
        // Проверяем живое окно повторно: клик не должен открывать уже закрытый проект.
        let windows = readWindows()
        guard let window = windows.sorted(by: { ($0.desktop?.focused == true ? 1 : 0) > ($1.desktop?.focused == true ? 1 : 0) })
            .first(where: { $0.desktop?.projects.contains(where: { $0.folder == folder }) == true }) else {
            lastSwitch["stage"] = "window-not-found"
            tick()
            return
        }
        lastSwitch["windowID"] = window.id
        lastSwitch["windowPID"] = window.pid
        lastSwitch["target"] = window.target
        lastSwitch["stage"] = "validate-target"
        guard let target = URL(string: window.target), target.isFileURL else {
            notify("Сначала сохраните рабочую область в VS Code. Переключение на несохранённую рабочую область не поддерживается.")
            return
        }
        guard manager.fileExists(atPath: target.path) else {
            notify("Папка или файл рабочей области больше не существует.")
            return
        }
        lastSwitch["stage"] = "resolve-editor"
        var editorURL = URL(fileURLWithPath: cli).resolvingSymlinksInPath()
        while editorURL.path != "/" && editorURL.pathExtension.lowercased() != "app" {
            editorURL.deleteLastPathComponent()
        }
        guard let executable = Bundle(url: editorURL)?.executableURL,
              manager.isExecutableFile(atPath: executable.path) else {
            notify("Не удалось найти приложение VS Code для переключения окна.")
            return
        }
        guard let editor = NSWorkspace.shared.runningApplications.first(where: {
            !$0.isTerminated && $0.bundleURL?.resolvingSymlinksInPath().path == editorURL.path
        }) else {
            tick()
            notify("Приложение VS Code уже закрыто.")
            return
        }
        lastSwitch["editorPID"] = editor.processIdentifier
        // Запрос VS Code открыть папку не разворачивает окно из Dock.
        // Разворачиваем только подтверждённо сопоставленное окно этого проекта.
        if AXIsProcessTrusted(), let native = nativeWindows[window.id] {
            AXUIElementSetMessagingTimeout(native, 0.3)
            if (axValue(native, kAXMinimizedAttribute) as? Bool) == true {
                let result = AXUIElementSetAttributeValue(native, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                lastSwitch["axRestore"] = result.rawValue
            }
            AXUIElementPerformAction(native, kAXRaiseAction as CFString)
        } else {
            lastSwitch["axRestore"] = AXIsProcessTrusted() ? "not-mapped" : "no-access"
        }
        lastSwitch["executable"] = executable.path
        let process = Process()
        // Прямой executable передаёт запрос существующему VS Code через single-instance IPC.
        // Оболочка code на macOS запускает open -n -g и завершается раньше обработки запроса.
        process.executableURL = executable
        // VS Code находит открытую папку/workspace и сам восстанавливает свёрнутое окно.
        // new-window защищает другое активное окно при гонке закрытия целевого.
        process.arguments = ["--new-window", target.path]
        var environment = ProcessInfo.processInfo.environment
        environment.removeValue(forKey: "VSCODE_IPC_HOOK_CLI")
        environment.removeValue(forKey: "ELECTRON_RUN_AS_NODE")
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { [weak self] process in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.launching = false
                self.lastSwitch["stage"] = "process-exited"
                self.lastSwitch["exitCode"] = process.terminationStatus
                self.lastSwitch["exitTime"] = Date().timeIntervalSince1970 * 1000
                if process.terminationStatus != 0 {
                    self.writeHeartbeat()
                    self.notify("Не удалось переключить окно VS Code (код \(process.terminationStatus)).")
                } else if !editor.isTerminated {
                    // Результат активации приложения ещё не доказывает фокус выбранного окна.
                    self.lastSwitch["unhideAccepted"] = editor.unhide()
                    self.lastSwitch["activationAccepted"] = editor.activate(options: [.activateIgnoringOtherApps])
                    self.lastSwitch["stage"] = "activation-requested"
                }
                self.writeHeartbeat()
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
                    guard let self = self, self.lastSwitch["id"] as? String == requestID else { return }
                    let current = self.readWindows()
                    let selected = current.first(where: { $0.id == window.id })
                    self.lastSwitch["windowStillRegistered"] = selected != nil
                    self.lastSwitch["selectedWindowFocused"] = selected?.desktop?.focused ?? false
                    self.lastSwitch["editorActive"] = editor.isActive
                    self.lastSwitch["editorHidden"] = editor.isHidden
                    self.lastSwitch["checkedAt"] = Date().timeIntervalSince1970 * 1000
                    self.writeHeartbeat()
                }
            }
        }
        do {
            launching = true
            lastOpen = Date()
            lastSwitch["stage"] = "starting-process"
            try process.run()
            lastSwitch["stage"] = "process-running"
            lastSwitch["processPID"] = process.processIdentifier
        } catch {
            launching = false
            lastSwitch["stage"] = "start-error"
            lastSwitch["error"] = error.localizedDescription
            notify("Не удалось запустить VS Code: \(error.localizedDescription)")
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        recoveryWork?.cancel()
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        NotificationCenter.default.removeObserver(self)
        timer?.invalidate()
        animationTimer?.invalidate()
        try? manager.removeItem(at: storage.appendingPathComponent(".menubar-heartbeat.json"))
        flock(lockFD, LOCK_UN)
        close(lockFD)
    }
}

let arguments = CommandLine.arguments
func argument(_ key: String) -> String? {
    guard let index = arguments.firstIndex(of: key), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
}
let standalone = argument("--storage") == nil || arguments.contains("--standalone")
let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
let directory = argument("--storage") ?? support.appendingPathComponent("Code/User/globalStorage/ivol.ivol-project-catalog/windows").path
let cli = argument("--cli") ?? "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
guard directory.hasPrefix("/"), cli.hasPrefix("/") else { exit(2) }
let storage = URL(fileURLWithPath: directory, isDirectory: true)
try FileManager.default.createDirectory(at: storage, withIntermediateDirectories: true)
// Блокировка ядра не устаревает после аварийного завершения процесса.
let lockFD = open(storage.appendingPathComponent(".menubar.lock").path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
guard lockFD >= 0 else { exit(3) }
guard flock(lockFD, LOCK_EX | LOCK_NB) == 0 else { close(lockFD); exit(0) }
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = MenuController(storage: storage, cli: cli, lockFD: lockFD, standalone: standalone)
app.delegate = controller
app.run()
