import AppKit

// A drawing that changes on reset. The window's text alone cannot tell a
// model the order of the four colors.
final class Swatches: NSView {
    var colors = [NSColor.systemRed, .systemGreen, .systemBlue, .systemYellow].shuffled()
    override func draw(_ dirtyRect: NSRect) {
        for (i, color) in colors.enumerated() {
            color.setFill()
            NSBezierPath(ovalIn: NSRect(x: 2 + i * 34, y: 3, width: 21, height: 21)).fill()
        }
    }
}

// A native target for manual DSH Computer Use tests. No files, network,
// scripting, automation privileges, or access to other applications.
final class TransferPad: NSObject, NSApplicationDelegate, NSTextViewDelegate {
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 520, height: 390),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
    let editor = NSTextView()
    let selected = NSTextField(labelWithString: "")
    let swatches = Swatches()
    let level = NSSlider(value: 20, minValue: 0, maxValue: 100, target: nil, action: nil)
    let amount = NSTextField(labelWithString: "")
    let toggle = NSButton(checkboxWithTitle: "标为已核对", target: nil, action: nil)
    let initial = "蓝组：待填\n绿组：待填\n备注：保持不变"
    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "交接记录"
        window.collectionBehavior = [.canJoinAllSpaces]
        window.isReleasedWhenClosed = false
        let body = window.contentView!
        func place(_ v: NSView, _ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) {
            v.frame = NSRect(x: x, y: y, width: w, height: h)
            body.addSubview(v)
        }
        let title = NSTextField(labelWithString: "交接记录")
        title.font = .systemFont(ofSize: 23, weight: .semibold)
        place(title, 24, 331, 200, 35)
        place(swatches, 195, 336, 134, 27)
        let scope = NSTextField(labelWithString: "仅在本窗口保留")
        scope.textColor = .secondaryLabelColor
        place(scope, 375, 340, 130, 20)
        let scroll = NSScrollView()
        scroll.borderType = .bezelBorder
        scroll.hasVerticalScroller = true
        place(scroll, 24, 176, 472, 144)
        editor.frame = NSRect(origin: .zero, size: scroll.contentSize)
        editor.isRichText = false
        editor.isVerticallyResizable = true
        editor.autoresizingMask = [.width]
        editor.font = .monospacedSystemFont(ofSize: 18, weight: .regular)
        editor.textContainerInset = NSSize(width: 10, height: 12)
        editor.setAccessibilityLabel("交接正文")
        editor.delegate = self
        scroll.documentView = editor
        selected.textColor = .secondaryLabelColor
        place(selected, 24, 145, 472, 21)
        place(NSTextField(labelWithString: "完成度"), 24, 99, 64, 22)
        level.setAccessibilityLabel("完成度")
        level.numberOfTickMarks = 11
        level.allowsTickMarkValuesOnly = true
        level.target = self
        level.action = #selector(valueChanged)
        place(level, 90, 96, 340, 32)
        place(amount, 448, 99, 55, 22)
        place(toggle, 24, 37, 210, 26)
        place(NSButton(title: "还原示例", target: self, action: #selector(reset)), 378, 29, 120, 38)
        window.initialFirstResponder = editor
        reset()
        window.center()
        window.makeKeyAndOrderFront(nil)
    }
    @objc func reset() {
        swatches.colors.shuffle()
        swatches.needsDisplay = true
        editor.string = initial
        editor.setSelectedRange(NSRange(location: 0, length: 0))
        toggle.state = .off
        level.integerValue = 20
        valueChanged()
        updateRange()
    }
    func updateRange() {
        let range = editor.selectedRange()
        selected.stringValue = "选区起点 \(range.location)    长度 \(range.length)"
    }
    func textViewDidChangeSelection(_ notification: Notification) { updateRange() }
    @objc func valueChanged() { amount.stringValue = "\(level.integerValue)%" }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let app = NSApplication.shared
let delegate = TransferPad()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
