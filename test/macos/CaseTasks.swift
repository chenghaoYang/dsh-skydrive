import AppKit

// A visible inline editor whose accessibility node has no pointer bounds.
// This exercises the same native failure as Add Reminder, without an account,
// notifications, disk writes or any access to the user's reminders.
final class InlineTitle: NSTextField {
    override func accessibilityFrame() -> NSRect { .zero }
}

final class CaseTasks: NSObject, NSApplicationDelegate {
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 470, height: 360),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
    let count = NSTextField(labelWithString: "")
    let add = NSButton(title: "添加提醒事项", target: nil, action: nil)
    var rows = [InlineTitle]()
    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "本周待办"
        window.collectionBehavior = [.canJoinAllSpaces]
        window.isReleasedWhenClosed = false
        let body = window.contentView!
        let title = NSTextField(labelWithString: "本周待办    /    仅本窗口，关闭即清空")
        title.frame = NSRect(x: 24, y: 310, width: 400, height: 27)
        title.font = .systemFont(ofSize: 17, weight: .medium)
        body.addSubview(title)
        count.frame = NSRect(x: 24, y: 261, width: 200, height: 23)
        body.addSubview(count)
        add.frame = NSRect(x: 297, y: 252, width: 155, height: 39)
        add.target = self
        add.action = #selector(newTask)
        body.addSubview(add)
        let reset = NSButton(title: "重置示例", target: self, action: #selector(clear))
        reset.frame = NSRect(x: 321, y: 11, width: 129, height: 39)
        body.addSubview(reset)
        updateCount()
        window.center()
        window.makeKeyAndOrderFront(nil)
    }
    @objc func newTask() {
        let field = InlineTitle(string: "")
        field.frame = NSRect(x: 24, y: 206 - 38 * rows.count, width: 420, height: 27)
        field.font = .systemFont(ofSize: 15)
        field.setAccessibilityLabel("提醒标题 \(rows.count + 1)")
        rows.append(field)
        window.contentView!.addSubview(field)
        window.makeFirstResponder(field)
        updateCount()
    }
    func updateCount() {
        count.stringValue = "已添加 \(rows.count) 条"
        add.isEnabled = rows.count < 5
    }
    @objc func clear() {
        window.makeFirstResponder(nil)
        for field in rows { field.removeFromSuperview() }
        rows.removeAll()
        updateCount()
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let app = NSApplication.shared
let delegate = CaseTasks()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
