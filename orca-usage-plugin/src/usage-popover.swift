import AppKit
import Foundation
import SQLite3

/// Orca's worker appearance.read returns only a revision. Read the active desktop
/// profile's theme in read-only mode. A system theme or unfamiliar layout leaves
/// the panel's appearance unset so AppKit follows macOS, including automatic changes.
private func orcaAppearance() -> NSAppearance.Name? {
    struct Index: Decodable { let activeProfileId: String }
    let env = ProcessInfo.processInfo.environment
    let root = [env["ORCA_USER_DATA_PATH"], env["ORCA_USER_DATA"]]
        .compactMap { $0 }.first { $0.hasPrefix("/") }.map { URL(fileURLWithPath: $0) }
        ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/orca")
    guard let data = try? Data(contentsOf: root.appendingPathComponent("orca-profile-index.json")),
          let id = try? JSONDecoder().decode(Index.self, from: data).activeProfileId,
          id.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil else { return nil }
    let file = root.appendingPathComponent("profiles/\(id)/profile-state.db")
    guard let authority = try? String(contentsOf: file.appendingPathExtension("authority"), encoding: .utf8),
          authority.trimmingCharacters(in: .whitespacesAndNewlines) == "sqlite" else { return nil }

    var db: OpaquePointer?
    defer { sqlite3_close(db) }
    guard sqlite3_open_v2(file.path, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOFOLLOW, nil) == SQLITE_OK else { return nil }
    let query = "SELECT json_extract(payload, '$.theme') FROM profile_state_documents WHERE domain = 'settings'"
    var statement: OpaquePointer?
    defer { sqlite3_finalize(statement) }
    guard sqlite3_prepare_v2(db, query, -1, &statement, nil) == SQLITE_OK,
          sqlite3_step(statement) == SQLITE_ROW,
          let value = sqlite3_column_text(statement, 0) else { return nil }
    switch String(cString: value) {
    case "dark": return .darkAqua
    case "light": return .aqua
    default: return nil
    }
}

struct UsageRow: Decodable {
    let label: String
    let used: Double?
    let remaining: String?
    let stale: Bool
    /// The worker's pace level: "ok", "warn" or "high".
    let level: String?
}

struct TokenTotals: Decodable {
    let input: Int
    let output: Int
    let cacheRead: Int
    let cacheWrite: Int
}

/// A newer cc-remote build in its source checkout, and the update the button runs.
struct UpdateInfo: Decodable {
    let current: String
    let latest: String
    /// "idle", "running", "done", "partial" (cc-remote updated, the plugin not) or "failed".
    let state: String
    let message: String?
}

/// The remote claude against its update channel, and the update its button runs there.
struct HostClaudeInfo: Decodable {
    let current: String
    let latest: String?
    let channel: String
    let available: Bool
    /// "idle", "running", "done", "stopped" (the server is off and isn't started for this) or "failed".
    let state: String
    let message: String?
}

struct UsageState: Decodable {
    let rows: [UsageRow]
    let tokens: TokenTotals?
    let querying: Bool
    let queryFailed: Bool
    /// The central server, said beside the refresh button as Orca's panel says "all agents".
    let host: String?
    let update: UpdateInfo?
    let hostClaude: HostClaudeInfo?
}

/// What the worker sends, a line each: the state to show, kept up to date while the panel is hidden,
/// or "toggle" for a click on the status-bar item.
struct Message: Decodable {
    let type: String
    let state: UsageState?
}

func rgb(_ hex: UInt32) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
}

/// The remote status line's green, amber and red (xterm 114, 221, 203) on a dark background; a
/// deeper shade of each on a light one, where the pale ones would barely show.
func paceColour(_ level: String?) -> NSColor {
    let dark: UInt32, light: UInt32
    switch level {
    case "high": (dark, light) = (0xFF5F5F, 0xE5484D)
    case "warn": (dark, light) = (0xFFD75F, 0xE0A800)
    default: (dark, light) = (0x87D787, 0x46A758)
    }
    return NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? rgb(dark) : rgb(light)
    }
}

final class Meter: NSView {
    let used: Double
    let level: String?
    init(frame: NSRect, used: Double, level: String?) {
        self.used = min(100, max(0, used))
        self.level = level
        super.init(frame: frame)
        setAccessibilityElement(true)
        setAccessibilityRole(.progressIndicator)
        setAccessibilityValue(self.used)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override func draw(_ dirtyRect: NSRect) {
        // A faint track: withAlphaComponent replaces a colour's alpha, so start from an opaque label colour.
        NSColor.labelColor.withAlphaComponent(0.08).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
        guard used > 0 else { return }
        let width = max(bounds.height, bounds.width * used / 100)
        paceColour(level).setFill()
        NSBezierPath(roundedRect: NSRect(x: 0, y: 0, width: width, height: bounds.height), xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
    }
}

/// A bar where a value goes while there is none yet, pulsing as Orca's own loading skeletons do
/// (Tailwind's animate-pulse: down to half and back every two seconds).
final class Placeholder: NSView {
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override var wantsUpdateLayer: Bool { true }
    // Runs under the view's light or dark appearance, which the colour resolves for.
    override func updateLayer() {
        layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.1).cgColor
        layer?.cornerRadius = min(4, bounds.height / 2)
    }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard window != nil, let layer, layer.animation(forKey: "pulse") == nil else { return }
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 1
        pulse.toValue = 0.5
        pulse.duration = 1
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        pulse.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0, 0.6, 1)
        // In step with the clock: every bar pulses together, and a render's new bars carry on the same pulse.
        pulse.timeOffset = CACurrentMediaTime().truncatingRemainder(dividingBy: 2)
        layer.add(pulse, forKey: "pulse")
    }
}

/// The panel's rounded background and its hairline border. Its colours are set in updateLayer, under
/// the view's own light or dark appearance, which AppKit calls again when that changes: the panel waits
/// hidden for hours, through automatic appearance's switches, and colours resolved once when it was laid
/// out left it dark under light mode's black text.
final class Backdrop: NSView {
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.cornerRadius = 12
        layer?.masksToBounds = true
        layer?.borderWidth = 0.5
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override var wantsUpdateLayer: Bool { true }
    override func updateLayer() {
        layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
        layer?.borderColor = NSColor.separatorColor.cgColor
    }
}

/// A button that takes the click which also brings the panel forward.
class FirstMouseButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// The refresh button of Orca's usage panel: 20 points square, Lucide's refresh-cw at 12 points in
/// the secondary colour, and while the pointer is over it a rounded backdrop and the full colour.
final class RefreshButton: FirstMouseButton {
    convenience init(help: String, target: AnyObject, action: Selector) {
        self.init(frame: NSRect(x: 0, y: 0, width: 20, height: 20))
        title = ""
        imagePosition = .noImage
        isBordered = false
        bezelStyle = .regularSquare
        self.target = target
        self.action = action
        setAccessibilityLabel(help)
        wantsLayer = true
        drawIcon()
    }

    /// Lucide's refresh-cw (ISC License, https://lucide.dev), the icon Orca's panel turns: on a 24-unit
    /// grid, y down, both arcs centred on (12, 12). Orca turns it about the middle of its box, the
    /// arcs' centre, so the circle stays put and only the arrowheads go round.
    private static let refreshCw: CGPath = {
        let path = CGMutablePath()
        /// An SVG arc, the small one with sweep 1 (clockwise on a y-down grid), to `end`.
        func arc(to end: CGPoint, radius r: CGFloat) {
            let start = path.currentPoint
            let dx = end.x - start.x, dy = end.y - start.y, chord = hypot(dx, dy)
            let h = sqrt(max(0, r * r - chord * chord / 4))
            // Clockwise on screen: the centre is to the right of the way the arc goes.
            let centre = CGPoint(x: (start.x + end.x) / 2 - dy / chord * h, y: (start.y + end.y) / 2 + dx / chord * h)
            path.addArc(center: centre, radius: r, startAngle: atan2(start.y - centre.y, start.x - centre.x), endAngle: atan2(end.y - centre.y, end.x - centre.x), clockwise: false)
        }
        // M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8
        path.move(to: CGPoint(x: 3, y: 12))
        arc(to: CGPoint(x: 12, y: 3), radius: 9)
        arc(to: CGPoint(x: 18.74, y: 5.74), radius: 9.75)
        path.addLine(to: CGPoint(x: 21, y: 8))
        // M21 3v5h-5
        path.move(to: CGPoint(x: 21, y: 3))
        path.addLine(to: CGPoint(x: 21, y: 8))
        path.addLine(to: CGPoint(x: 16, y: 8))
        // M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16
        path.move(to: CGPoint(x: 21, y: 12))
        arc(to: CGPoint(x: 12, y: 21), radius: 9)
        arc(to: CGPoint(x: 5.26, y: 18.26), radius: 9.75)
        path.addLine(to: CGPoint(x: 3, y: 16))
        // M8 16H3v5
        path.move(to: CGPoint(x: 8, y: 16))
        path.addLine(to: CGPoint(x: 3, y: 16))
        path.addLine(to: CGPoint(x: 3, y: 21))
        return path
    }()

    /// The icon: one vector layer, the same at rest and while it turns.
    private let iconLayer = CAShapeLayer()

    var hovered = false {
        didSet {
            drawIcon()
            needsDisplay = true
        }
    }

    /// Turns the icon clockwise, a turn a second, as Orca's `animate-spin` does: the refresh button,
    /// while usage is being refreshed. A layer animation, which the window server runs on its own.
    var spinning = false {
        didSet {
            guard spinning != oldValue else { return }
            if spinning { startSpinning() } else { iconLayer.removeAnimation(forKey: "spin") }
        }
    }

    // The panel never becomes the active window, so tracking has to run regardless.
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        drawIcon()
    }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        drawIcon()
    }

    /// The icon at 12 points, as Orca's panel sizes it (strokes 2 units wide, 1 point), in the
    /// secondary colour or the full one under the pointer, for this view's light or dark appearance.
    private func drawIcon() {
        guard let layer else { return }
        var colour: CGColor?
        effectiveAppearance.performAsCurrentDrawingAppearance {
            colour = (hovered ? NSColor.labelColor : .secondaryLabelColor).cgColor
        }
        let size: CGFloat = 12, unit = size / 24
        // The grid is y down, as a flipped layer's sublayers are; otherwise turned the right way up.
        var grid = layer.contentsAreFlipped() ? CGAffineTransform(scaleX: unit, y: unit) : CGAffineTransform(a: unit, b: 0, c: 0, d: -unit, tx: 0, ty: size)
        // A new colour at once, not a layer's implicit fade.
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        iconLayer.path = RefreshButton.refreshCw.copy(using: &grid)
        iconLayer.fillColor = nil
        iconLayer.strokeColor = colour
        iconLayer.lineWidth = 2 * unit
        iconLayer.lineCap = .round
        iconLayer.lineJoin = .round
        iconLayer.contentsScale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
        // Its middle, the arcs' centre, on the button's: the point it turns about.
        iconLayer.bounds = CGRect(x: 0, y: 0, width: size, height: size)
        iconLayer.position = CGPoint(x: bounds.midX, y: bounds.midY)
        if iconLayer.superlayer == nil { layer.addSublayer(iconLayer) }
        CATransaction.commit()
    }

    private func startSpinning() {
        let turn = CABasicAnimation(keyPath: "transform.rotation.z")
        turn.fromValue = 0
        // Clockwise: a negative angle, unless the layer's geometry is flipped as its view is.
        turn.toValue = (layer?.contentsAreFlipped() ?? isFlipped ? 1 : -1) * 2 * CGFloat.pi
        turn.duration = 1
        turn.repeatCount = .infinity
        turn.timingFunction = CAMediaTimingFunction(name: .linear)
        // At the display's own rate, as a browser runs a CSS animation: 120 Hz on ProMotion, not 60.
        if #available(macOS 12.0, *) { turn.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120) }
        // In step with the clock, so a button a render puts in its place carries on the same turn.
        turn.timeOffset = CACurrentMediaTime().truncatingRemainder(dividingBy: 1)
        iconLayer.add(turn, forKey: "spin")
    }

    override func draw(_ dirtyRect: NSRect) {
        if hovered {
            NSColor.labelColor.withAlphaComponent(0.1).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 5, yRadius: 5).fill()
        }
        super.draw(dirtyRect)
    }
}

final class UsagePanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

/// The panel, started hidden when the plugin starts and kept between clicks, which only show or
/// hide it: starting AppKit for each click took one to two seconds on a busy machine. It is laid out
/// as each state comes, so a click shows it filled in at once. Quits when the worker's pipe closes.
final class Popover: NSObject, NSWindowDelegate {
    let width: CGFloat = 330
    let panel: UsagePanel
    /// Where the status-bar item was clicked, and that point's screen: where the panel opens.
    var anchor = NSEvent.mouseLocation
    /// The screen it is laid out for: at first the one the pointer is on, where the first click most likely is.
    var screen: NSScreen? = NSScreen.screens.first(where: { $0.frame.contains(NSEvent.mouseLocation) }) ?? NSScreen.main
    var state = UsageState(rows: [], tokens: nil, querying: true, queryFailed: false, host: nil, update: nil, hostClaude: nil)
    var height: CGFloat = 100
    var outsideMonitor: Any?
    private var appearanceTimer: Timer?
    /// Where and when a click outside closed it. A click on the status-bar item does that too, before
    /// its toggle comes: that toggle mustn't open it again.
    var closedBy: (point: NSPoint, at: Date)?
    var bytes = Data()

    override init() {
        panel = UsagePanel(contentRect: NSRect(x: 0, y: 0, width: 330, height: 250), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        super.init()
        panel.delegate = self
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        render()
        FileHandle.standardInput.readabilityHandler = { [weak self] file in
            let next = file.availableData
            guard !next.isEmpty else { DispatchQueue.main.async { NSApp.terminate(nil) }; return }
            DispatchQueue.main.async { self?.receive(next) }
        }
    }

    func receive(_ data: Data) {
        bytes.append(data)
        if bytes.count > 131_072 { bytes.removeAll(); return }
        while let newline = bytes.firstIndex(of: 10) {
            let line = bytes.prefix(upTo: newline)
            bytes.removeSubrange(...newline)
            guard let message = try? JSONDecoder().decode(Message.self, from: Data(line)) else { continue }
            if message.type == "toggle" { toggle() }
            else if message.type == "state", let state = message.state { self.state = state; render() }
        }
    }

    func toggle() {
        if panel.isVisible { close(); return }
        let point = NSEvent.mouseLocation
        // The click on the item that has just closed it: its toggle comes from the same place.
        if let closed = closedBy, Date().timeIntervalSince(closed.at) < 2, hypot(point.x - closed.point.x, point.y - closed.point.y) < 24 {
            closedBy = nil
            return
        }
        open(at: point)
    }

    private func syncAppearance() {
        let name = orcaAppearance()
        if panel.appearance?.name != name {
            panel.appearance = name.flatMap { NSAppearance(named: $0) }
        }
    }

    func open(at point: NSPoint) {
        syncAppearance()
        // Only while visible. The next click always reads the latest setting.
        appearanceTimer?.invalidate()
        appearanceTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            self?.syncAppearance()
        }
        anchor = point
        let target = NSScreen.screens.first(where: { $0.frame.contains(point) }) ?? NSScreen.main ?? NSScreen.screens[0]
        // Laid out already for the screen it was last on; another one may have another scale.
        if target !== screen { screen = target; render() } else { place() }
        // What changed while it was hidden, such as the appearance, drawn before it shows.
        panel.displayIfNeeded()
        panel.orderFrontRegardless()
        outsideMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            guard let self = self else { return }
            let point = NSEvent.mouseLocation
            if !self.panel.frame.contains(point) { self.close(clickedAt: point) }
        }
        tell("shown")
    }

    func close(clickedAt point: NSPoint? = nil) {
        appearanceTimer?.invalidate()
        appearanceTimer = nil
        panel.orderOut(nil)
        if let outsideMonitor { NSEvent.removeMonitor(outsideMonitor) }
        outsideMonitor = nil
        closedBy = point.map { (point: $0, at: Date()) }
        tell("hidden")
    }

    /// Tells the worker it was shown, which refreshes the usage then, or hidden.
    func tell(_ event: String) {
        FileHandle.standardOutput.write(Data("{\"event\":\"\(event)\"}\n".utf8))
    }

    /// Beside the click, above it when there is room, kept on its screen.
    func place() {
        let visible = (screen ?? NSScreen.main ?? NSScreen.screens[0]).visibleFrame.insetBy(dx: 8, dy: 8)
        let x = min(max(anchor.x - width / 2, visible.minX), max(visible.minX, visible.maxX - width))
        let y = anchor.y + height + 12 <= visible.maxY ? max(visible.minY, anchor.y + 12) : max(visible.minY, anchor.y - height - 12)
        panel.setFrame(NSRect(x: x, y: y, width: width, height: height), display: false)
    }

    func label(_ text: String, size: CGFloat, weight: NSFont.Weight = .regular, colour: NSColor = .labelColor) -> NSTextField {
        let field = NSTextField(labelWithString: text)
        field.font = .systemFont(ofSize: size, weight: weight)
        field.textColor = colour
        field.lineBreakMode = .byTruncatingTail
        return field
    }


    /// How many rows the skeleton has: as many as most plans list.
    let skeletonRows = 3

    func render() {
        let rows = Array(state.rows.prefix(12))
        // No values yet and a refresh on the way: bars where they will go.
        let skeleton = rows.isEmpty && state.querying
        let banner: CGFloat = (state.update == nil ? 0 : 52) + (state.hostClaude == nil ? 0 : 52)
        let bodyHeight = CGFloat(max(42, (skeleton ? skeletonRows : rows.count) * 56 + (state.tokens == nil ? 0 : 42))) + banner
        height = min(450, bodyHeight + 58)
        place()

        let background = Backdrop(frame: NSRect(x: 0, y: 0, width: width, height: height))
        panel.contentView = background

        let title = label("远程 Claude 用量", size: 13, weight: .semibold)
        title.frame = NSRect(x: 14, y: height - 31, width: 200, height: 17)
        background.addSubview(title)
        // Beside the refresh button, as in Orca's usage panel: the server, or that a refresh failed.
        // A refresh in progress only turns the icon.
        let failed = state.queryFailed && !state.querying
        let note = label(failed ? "更新失败" : state.host ?? "", size: 11, colour: failed ? .systemOrange : .secondaryLabelColor)
        note.alignment = .right
        note.frame = NSRect(x: width - 192, y: height - 30, width: 150, height: 15)
        background.addSubview(note)
        // No close button: a click anywhere else closes it.
        let refresh = RefreshButton(help: "刷新用量", target: self, action: #selector(refreshPressed))
        refresh.setFrameOrigin(NSPoint(x: width - 34, y: height - 32))
        refresh.spinning = state.querying
        background.addSubview(refresh)
        let rule = NSBox(frame: NSRect(x: 0, y: height - 41, width: width, height: 1))
        rule.boxType = .separator
        background.addSubview(rule)

        let scroll = NSScrollView(frame: NSRect(x: 0, y: 8, width: width, height: height - 50))
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = bodyHeight > scroll.frame.height
        scroll.autohidesScrollers = true
        let body = NSView(frame: NSRect(x: 0, y: 0, width: width, height: bodyHeight))
        scroll.documentView = body
        background.addSubview(scroll)

        if let update = state.update {
            let failed = update.state == "failed" || update.state == "partial"
            let heading: String
            switch update.state {
            case "running": heading = "正在更新 cc-remote…"
            case "done": heading = "cc-remote 已更新"
            case "partial": heading = "cc-remote 已更新，用量插件未更新"
            case "failed": heading = "cc-remote 更新失败"
            default: heading = "cc-remote 有新版本"
            }
            addBanner(to: body, top: bodyHeight - 4, width: width, heading: heading,
                      detail: update.message ?? "已安装 \(update.current) → 源码 \(update.latest)", failed: failed,
                      button: update.state == "idle" || failed ? (failed ? "重试" : "更新") : nil, action: #selector(updatePressed))
        }
        if let claude = state.hostClaude {
            let failed = claude.state == "failed" || claude.state == "stopped"
            let heading: String
            let detail: String
            switch claude.state {
            case "running": heading = "正在更新远端 Claude…"; detail = claude.message ?? "在服务器上运行 claude update"
            case "done": heading = "远端 Claude 已更新"; detail = claude.message ?? claude.current
            case "stopped": heading = "服务器未开机，远端 Claude 没有更新"; detail = claude.message ?? "发一条聊天消息让它开机后再更新"
            case "failed": heading = "远端 Claude 更新失败"; detail = claude.message ?? "运行 cc-remote update --host-claude 查看原因"
            default: heading = "远端 Claude 有新版本"; detail = "已安装 \(claude.current) → \(claude.channel) 渠道 \(claude.latest ?? "")"
            }
            addBanner(to: body, top: bodyHeight - 4 - (state.update == nil ? 0 : 52), width: width, heading: heading, detail: detail, failed: failed,
                      button: claude.state == "idle" || failed ? (failed ? "重试" : "更新") : nil, action: #selector(hostClaudeUpdatePressed))
        }

        for (index, row) in rows.enumerated() {
            let top = bodyHeight - banner - CGFloat(index * 56)
            let name = label(row.label, size: 12, weight: .medium)
            name.frame = NSRect(x: 16, y: top - 18, width: 190, height: 16)
            body.addSubview(name)
            let percentage = label(row.used.map { String(format: "%g%%", $0) } ?? "暂无数据", size: 12, weight: .medium)
            percentage.alignment = .right
            percentage.frame = NSRect(x: width - 105, y: top - 18, width: 89, height: 16)
            body.addSubview(percentage)
            if let used = row.used {
                let meter = Meter(frame: NSRect(x: 16, y: top - 30, width: width - 32, height: 4), used: used, level: row.level)
                meter.setAccessibilityLabel("\(row.label)已用")
                body.addSubview(meter)
            }
            let reset = row.remaining.map { "\($0) 后重置" } ?? (row.stale ? "数据已过期" : "")
            let detail = label(reset + (row.stale && row.remaining != nil ? " · 数据可能过期" : ""), size: 10, colour: .secondaryLabelColor)
            detail.frame = NSRect(x: 16, y: top - 48, width: width - 32, height: 14)
            body.addSubview(detail)
        }
        if skeleton {
            // Where a row's name, percentage, bar and reset go.
            for index in 0..<skeletonRows {
                let top = bodyHeight - banner - CGFloat(index * 56)
                for frame in [NSRect(x: 16, y: top - 15, width: 96, height: 10), NSRect(x: width - 52, y: top - 15, width: 36, height: 10),
                              NSRect(x: 16, y: top - 30, width: width - 32, height: 4), NSRect(x: 16, y: top - 45, width: 110, height: 8)] {
                    body.addSubview(Placeholder(frame: frame))
                }
            }
            body.setAccessibilityElement(true)
            body.setAccessibilityRole(.group)
            body.setAccessibilityLabel("正在读取用量")
        }

        if let tokens = state.tokens {
            let separator = NSBox(frame: NSRect(x: 16, y: 34, width: width - 32, height: 1))
            separator.boxType = .separator
            body.addSubview(separator)
            let first = label("会话 Token：输入 \(tokens.input) · 输出 \(tokens.output)", size: 10, colour: .secondaryLabelColor)
            first.frame = NSRect(x: 16, y: 18, width: width - 32, height: 14)
            body.addSubview(first)
            let second = label("缓存读取 \(tokens.cacheRead) · 写入 \(tokens.cacheWrite)", size: 10, colour: .secondaryLabelColor)
            second.frame = NSRect(x: 16, y: 4, width: width - 32, height: 14)
            body.addSubview(second)
        }
        scroll.contentView.scroll(to: NSPoint(x: 0, y: max(0, bodyHeight - scroll.contentView.bounds.height)))
        scroll.reflectScrolledClipView(scroll.contentView)
        panel.displayIfNeeded()
    }

    @objc func refreshPressed() {
        FileHandle.standardOutput.write(Data("{\"action\":\"refresh\"}\n".utf8))
    }
    @objc func updatePressed() {
        FileHandle.standardOutput.write(Data("{\"action\":\"update\"}\n".utf8))
    }
    @objc func hostClaudeUpdatePressed() {
        FileHandle.standardOutput.write(Data("{\"action\":\"host-claude-update\"}\n".utf8))
    }

    /// One update banner, 52 points from `top` down: a heading, a line of detail, and its button.
    func addBanner(to body: NSView, top: CGFloat, width: CGFloat, heading: String, detail: String, failed: Bool, button: String?, action: Selector) {
        let title = label(heading, size: 12, weight: .medium, colour: failed ? .systemOrange : .labelColor)
        title.frame = NSRect(x: 16, y: top - 18, width: width - 112, height: 16)
        body.addSubview(title)
        let line = label(detail, size: 10, colour: .secondaryLabelColor)
        line.frame = NSRect(x: 16, y: top - 34, width: width - 112, height: 14)
        line.toolTip = detail
        body.addSubview(line)
        if let button {
            let control = FirstMouseButton(title: button, target: self, action: action)
            control.bezelStyle = .rounded
            control.controlSize = .small
            control.frame = NSRect(x: width - 88, y: top - 32, width: 72, height: 26)
            body.addSubview(control)
        }
        let separator = NSBox(frame: NSRect(x: 16, y: top - 46, width: width - 32, height: 1))
        separator.boxType = .separator
        body.addSubview(separator)
    }
    func windowWillClose(_ notification: Notification) { NSApp.terminate(nil) }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let popover = Popover()
app.run()
withExtendedLifetime(popover) {}
