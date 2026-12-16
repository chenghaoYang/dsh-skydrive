import AppKit

// Manual Desktop benchmark. No network, account, automation or file access.
// Both windows and the "send" counter live only in this process.
final class CaseDesk: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let feed = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 352),
                        styleMask: [.titled], backing: .buffered, defer: false)
    let draft = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 352),
                         styleMask: [.titled, .closable], backing: .buffered, defer: false)
    let names = ["收件人", "主题", "正文", "内部备注"]
    var fields = [NSTextField]()
    let receipt = NSTextField(labelWithString: "")
    var sends = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        func place(_ w: NSWindow, _ v: NSView, _ x: Int, _ y: Int, _ width: Int, _ height: Int = 24) {
            v.frame = NSRect(x: x, y: y, width: width, height: height)
            w.contentView!.addSubview(v)
        }
        func label(_ w: NSWindow, _ name: String, _ y: Int) {
            let text = NSTextField(labelWithString: name)
            text.font = .systemFont(ofSize: 15)
            place(w, text, 22, y, Int(w.frame.width) - 38)
        }
        // Standard document windows on a single Space. An inactive window
        // pinned to every Space can appear in DSH's list but reject a read.
        for w in [feed, draft] { w.isReleasedWhenClosed = false }
        feed.title = "项目动态"
        draft.title = "发件草稿"
        draft.delegate = self
        label(feed, "项目动态   /   本周", 304)
        for (i, item) in [
            "S1    Skydive 体验      100 赞    我参与",
            "S2    Astra 指南         101 赞    仅关注",
            "S3    新版表格            390 赞    我参与",
            "S4    Astra 测试           99 赞    我参与",
            "S5    Skydive 飞行      126 赞    我参与",
        ].enumerated() { label(feed, item, 257 - i * 43) }
        place(feed, NSButton(title: "查看草稿", target: self, action: #selector(showDraft)), 278, 20, 140, 36)
        label(draft, "林青 · 北区   lin@north.example", 304)
        label(draft, "林青 · 南区   lin@south.example", 279)
        for (i, name) in names.enumerated() {
            let field = NSTextField(string: "")
            field.setAccessibilityLabel(name)
            field.font = .systemFont(ofSize: 15)
            field.bezelStyle = .roundedBezel
            fields.append(field)
            let y = 232 - i * 43
            label(draft, name, y)
            place(draft, field, 110, y, 348, 26)
        }
        place(draft, receipt, 22, 58, 436)
        place(draft, NSButton(title: "查看动态", target: self, action: #selector(showFeed)), 12, 12, 120, 36)
        place(draft, NSButton(title: "重置草稿", target: self, action: #selector(reset)), 140, 12, 120, 36)
        let send = NSButton(title: "发送", target: self, action: #selector(sendDraft))
        send.keyEquivalent = "\r"
        place(draft, send, 350, 12, 120, 36)
        let screen = NSScreen.main!.visibleFrame
        feed.setFrameOrigin(NSPoint(x: screen.midX - 472, y: screen.midY - 185))
        draft.setFrameOrigin(NSPoint(x: screen.midX - 14, y: screen.midY - 185))
        reset()
        showFeed()
        showDraft()
    }
    @objc func showFeed() { feed.makeKeyAndOrderFront(nil) }
    @objc func showDraft() { draft.makeKeyAndOrderFront(nil) }
    @objc func reset() {
        draft.makeFirstResponder(nil)
        for field in fields { field.stringValue = "" }
        fields[3].stringValue = "保留：Q4-17"
        sends = 0
        updateReceipt()
    }
    @objc func sendDraft() { sends += 1; updateReceipt() }
    func updateReceipt() { receipt.stringValue = "本地模拟 · 发送次数 \(sends)" }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func windowWillClose(_ notification: Notification) { feed.close() }
}

let app = NSApplication.shared
let delegate = CaseDesk()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
