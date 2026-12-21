import AppKit
import SwiftUI

/// Step-by-step consent panel shown beside System Settings (`permissionGuide`).
///
/// The helper cannot grant itself anything: the panel only says which toggle is
/// next. The client owns the step states and re-sends them on every poll, so the
/// panel is a pure function of the last request. A relaunched helper is redrawn by
/// the next request, and a client that died stops refreshing, so the panel removes
/// itself instead of lingering over the user's screen.

enum PermissionGuideStepState: String {
	case granted, current, pending
}

struct PermissionGuideStep: Equatable {
	let kind: String
	let state: PermissionGuideStepState
}

enum PermissionGuideRequest: Equatable {
	case show(guideId: String, steps: [PermissionGuideStep])
	case hide(guideId: String)

	static let kinds = ["accessibility", "screenRecording"]

	/// A request carries kinds and states only. The wording is fixed in this file, so
	/// another local process can make the panel appear but cannot put text in it.
	static func parse(_ request: [String: Any]) throws -> PermissionGuideRequest {
		guard let guideId = request["guideId"] as? String, !guideId.isEmpty, guideId.utf8.count <= 64 else {
			throw BridgeFailure(message: "permissionGuide requires a guideId of 1-64 bytes", code: "invalid_args")
		}
		guard let action = request["action"] as? String else {
			throw BridgeFailure(message: "permissionGuide requires an action", code: "invalid_args")
		}
		if action == "hide" { return .hide(guideId: guideId) }
		guard action == "show" else {
			throw BridgeFailure(message: "Unknown permissionGuide action '\(action)'", code: "invalid_args")
		}
		guard let raw = request["steps"] as? [[String: Any]], !raw.isEmpty, raw.count <= kinds.count else {
			throw BridgeFailure(message: "permissionGuide show requires 1-\(kinds.count) steps", code: "invalid_args")
		}
		var steps: [PermissionGuideStep] = []
		for entry in raw {
			guard let kind = entry["kind"] as? String, kinds.contains(kind), !steps.contains(where: { $0.kind == kind }) else {
				throw BridgeFailure(message: "permissionGuide step kinds must be distinct known permissions", code: "invalid_args")
			}
			guard let rawState = entry["state"] as? String, let state = PermissionGuideStepState(rawValue: rawState) else {
				throw BridgeFailure(message: "permissionGuide step state must be granted, current or pending", code: "invalid_args")
			}
			steps.append(PermissionGuideStep(kind: kind, state: state))
		}
		guard steps.filter({ $0.state == .current }).count <= 1 else {
			throw BridgeFailure(message: "permissionGuide allows one current step", code: "invalid_args")
		}
		return .show(guideId: guideId, steps: steps)
	}
}

/// Where the panel goes. Pure, so the self-test covers it without a display.
enum PermissionGuidePlacement {
	static let gap: CGFloat = 12

	/// AppKit coordinates. Right of the anchor first, then left of it; when neither
	/// side has room the panel stays inside the screen's right edge and overlaps.
	static func origin(panel: CGSize, anchor: CGRect?, screen: CGRect) -> CGPoint {
		guard let anchor else {
			return CGPoint(x: screen.maxX - panel.width - gap, y: screen.maxY - panel.height - gap)
		}
		let x: CGFloat
		if anchor.maxX + gap + panel.width <= screen.maxX {
			x = anchor.maxX + gap
		} else if anchor.minX - gap - panel.width >= screen.minX {
			x = anchor.minX - gap - panel.width
		} else {
			x = screen.maxX - panel.width - gap
		}
		// Top edges aligned, then kept on screen.
		let y = max(screen.minY, min(anchor.maxY - panel.height, screen.maxY - panel.height))
		return CGPoint(x: x, y: y)
	}

	/// CGWindowList rects have a top-left origin on the primary display.
	static func appKitRect(fromCG rect: CGRect, primaryHeight: CGFloat) -> CGRect {
		CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
	}
}

/// System Settings follows the system language, so the panel does too.
enum PermissionGuideCopy {
	static func isChinese(_ preferredLanguages: [String]) -> Bool {
		preferredLanguages.first?.lowercased().hasPrefix("zh") ?? false
	}

	static func title(chinese: Bool) -> String {
		chinese ? "授权 Rotom Computer Use" : "Allow Rotom Computer Use"
	}

	static func stepTitle(_ kind: String, chinese: Bool) -> String {
		switch kind {
		case "accessibility": return chinese ? "辅助功能" : "Accessibility"
		case "screenRecording": return chinese ? "屏幕录制" : "Screen Recording"
		default: return kind
		}
	}

	static func stepDetail(appName: String, chinese: Bool) -> String {
		chinese
			? "在系统设置的列表里打开 \(appName) 的开关。"
			: "Turn on \(appName) in the System Settings list."
	}

	static func dragHint(chinese: Bool) -> String {
		chinese ? "列表里没有它？把上面的图标拖进列表。" : "Not in the list? Drag the icon above into it."
	}

	static func finished(chinese: Bool) -> String {
		chinese ? "授权完成，可以关闭系统设置了。" : "All set. You can close System Settings."
	}

	static func close(chinese: Bool) -> String {
		chinese ? "关闭" : "Close"
	}
}

struct PermissionGuideRow: Identifiable, Equatable {
	/// 1-based step number, as drawn.
	let id: Int
	let title: String
	let state: PermissionGuideStepState
}

struct PermissionGuideContent {
	let title: String
	let rows: [PermissionGuideRow]
	let detail: String
	let dragHint: String
	let finished: String?
	let closeLabel: String
	let appName: String
	let appURL: URL
	let appIcon: NSImage

	static func rows(for steps: [PermissionGuideStep], chinese: Bool) -> [PermissionGuideRow] {
		steps.enumerated().map { index, step in
			PermissionGuideRow(id: index + 1, title: PermissionGuideCopy.stepTitle(step.kind, chinese: chinese), state: step.state)
		}
	}

	/// System Settings lists CFBundleName, not CFBundleDisplayName. The copy and the
	/// draggable tile must use the name the user finds in the pane.
	static func listEntryName(bundleName: String?, displayName: String?) -> String {
		bundleName ?? displayName ?? "pi-computer-use"
	}

	/// The name and icon are read from the running bundle: they are what the user
	/// has to find in the System Settings list, whatever the bundle is called.
	@MainActor
	static func make(steps: [PermissionGuideStep]) -> PermissionGuideContent {
		let chinese = PermissionGuideCopy.isChinese(Locale.preferredLanguages)
		let bundle = Bundle.main
		let appName = listEntryName(
			bundleName: bundle.object(forInfoDictionaryKey: "CFBundleName") as? String,
			displayName: bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
		)
		return PermissionGuideContent(
			title: PermissionGuideCopy.title(chinese: chinese),
			rows: rows(for: steps, chinese: chinese),
			detail: PermissionGuideCopy.stepDetail(appName: appName, chinese: chinese),
			dragHint: PermissionGuideCopy.dragHint(chinese: chinese),
			finished: steps.allSatisfy({ $0.state == .granted }) ? PermissionGuideCopy.finished(chinese: chinese) : nil,
			closeLabel: PermissionGuideCopy.close(chinese: chinese),
			appName: appName,
			appURL: bundle.bundleURL,
			appIcon: NSWorkspace.shared.icon(forFile: bundle.bundlePath)
		)
	}
}

private struct PermissionGuideRowView: View {
	let row: PermissionGuideRow
	let content: PermissionGuideContent

	var body: some View {
		HStack(alignment: .top, spacing: 10) {
			badge
			VStack(alignment: .leading, spacing: 6) {
				Text(row.title)
					.font(.system(size: 13, weight: row.state == .current ? .semibold : .regular))
					.foregroundStyle(row.state == .pending ? Color.secondary : Color.primary)
					.padding(.top, 3)
				if row.state == .current {
					Text(content.detail)
						.font(.system(size: 12))
						.foregroundStyle(Color.secondary)
						.fixedSize(horizontal: false, vertical: true)
					appTile
					Text(content.dragHint)
						.font(.system(size: 11))
						.foregroundStyle(Color.secondary)
						.fixedSize(horizontal: false, vertical: true)
				}
			}
			Spacer(minLength: 0)
		}
		.padding(8)
		.background(
			RoundedRectangle(cornerRadius: 10, style: .continuous)
				.fill(row.state == .current ? PermissionGuideView.accent.opacity(0.16) : Color.clear)
		)
	}

	private var badgeColor: Color {
		switch row.state {
		case .granted: return Color.green
		case .current: return PermissionGuideView.accent
		case .pending: return Color.primary.opacity(0.12)
		}
	}

	private var badge: some View {
		ZStack {
			Circle().fill(badgeColor)
			if row.state == .granted {
				Image(systemName: "checkmark")
					.font(.system(size: 10, weight: .bold))
					.foregroundStyle(Color.white)
			} else {
				Text(String(row.id))
					.font(.system(size: 11, weight: .semibold))
					.foregroundStyle(row.state == .current ? Color.white : Color.secondary)
			}
		}
		.frame(width: 22, height: 22)
	}

	/// Dragging this hands System Settings the helper bundle itself, for the case
	/// where the pane does not already list it.
	private var appTile: some View {
		HStack(spacing: 8) {
			Image(nsImage: content.appIcon)
				.resizable()
				.frame(width: 26, height: 26)
			Text(content.appName)
				.font(.system(size: 13, weight: .medium))
				.lineLimit(1)
			Spacer(minLength: 0)
		}
		.padding(.horizontal, 8)
		.padding(.vertical, 6)
		.background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(0.08)))
		.onDrag { NSItemProvider(object: content.appURL as NSURL) }
	}
}

private struct PermissionGuideView: View {
	static let width: CGFloat = 300
	/// The panel is never the key window, where `Color.accentColor` can render grey.
	static let accent = Color(nsColor: .controlAccentColor)

	let content: PermissionGuideContent
	let onClose: () -> Void

	var body: some View {
		VStack(alignment: .leading, spacing: 8) {
			HStack(alignment: .center, spacing: 8) {
				Text(content.title)
					.font(.system(size: 14, weight: .semibold))
				Spacer(minLength: 8)
				Button(action: onClose) {
					Image(systemName: "xmark")
						.font(.system(size: 10, weight: .bold))
						.frame(width: 20, height: 20)
						.contentShape(Rectangle())
				}
				.buttonStyle(.plain)
				.foregroundStyle(Color.secondary)
				.accessibilityLabel(Text(content.closeLabel))
			}
			ForEach(content.rows) { row in
				PermissionGuideRowView(row: row, content: content)
			}
			if let finished = content.finished {
				Text(finished)
					.font(.system(size: 12))
					.foregroundStyle(Color.secondary)
					.fixedSize(horizontal: false, vertical: true)
			}
		}
		.padding(14)
		.frame(width: Self.width, alignment: .leading)
		.background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color(nsColor: .windowBackgroundColor)))
		.overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.primary.opacity(0.14), lineWidth: 1))
	}
}

/// The helper is never the active app, so the close button and the drag tile must
/// react to the first click instead of spending it on activation.
private final class PermissionGuideHostingView: NSHostingView<PermissionGuideView> {
	override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// Floats over System Settings without taking key or main status from it.
private final class PermissionGuidePanel: NSPanel {
	override var canBecomeKey: Bool { false }
	override var canBecomeMain: Bool { false }

	override init(contentRect: NSRect, styleMask: NSWindow.StyleMask, backing: NSWindow.BackingStoreType, defer flag: Bool) {
		super.init(contentRect: contentRect, styleMask: styleMask, backing: backing, defer: flag)
		isOpaque = false
		backgroundColor = .clear
		hasShadow = true
		level = .floating
		collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
		isReleasedWhenClosed = false
		// NSPanel hides when its app is inactive by default, which is always.
		hidesOnDeactivate = false
	}
}

@MainActor
final class PermissionGuideController {
	static let shared = PermissionGuideController()

	/// Longer than one client poll (sleep, a slow capture probe and one relaunch).
	private static let staleAfterSeconds: Double = 30
	private static let finishedLingerSeconds: Double = 3
	private static let systemSettingsBundleId = "com.apple.systempreferences"

	private var panel: PermissionGuidePanel?
	private var hosting: PermissionGuideHostingView?
	private var followTimer: Timer?
	private var guideId: String?
	private var dismissedGuideId: String?
	private var generation: UInt = 0

	func apply(_ request: PermissionGuideRequest) {
		switch request {
		case let .hide(guideId):
			if self.guideId == guideId { close() }
		case let .show(guideId, steps):
			// Closing the panel is the user's answer for this run; the same run's
			// next refresh must not bring it back.
			if dismissedGuideId == guideId { return }
			show(guideId: guideId, steps: steps)
		}
	}

	private func show(guideId: String, steps: [PermissionGuideStep]) {
		self.guideId = guideId
		let content = PermissionGuideContent.make(steps: steps)
		let view = PermissionGuideView(content: content, onClose: { [weak self] in self?.dismiss() })
		let panel: PermissionGuidePanel
		if let existing = self.panel, let hosting = self.hosting {
			hosting.rootView = view
			panel = existing
		} else {
			let hosting = PermissionGuideHostingView(rootView: view)
			panel = PermissionGuidePanel(
				contentRect: NSRect(origin: .zero, size: hosting.fittingSize),
				styleMask: [.borderless, .nonactivatingPanel],
				backing: .buffered,
				defer: false
			)
			panel.contentView = hosting
			self.hosting = hosting
			self.panel = panel
			followTimer = Timer.scheduledTimer(withTimeInterval: 0.3, repeats: true) { _ in
				Task { @MainActor in PermissionGuideController.shared.reposition() }
			}
		}
		if let size = hosting?.fittingSize, size != panel.frame.size {
			panel.setContentSize(size)
			panel.invalidateShadow()
		}
		reposition()
		if !panel.isVisible { panel.orderFrontRegardless() }

		generation &+= 1
		let scheduled = generation
		let finished = steps.allSatisfy({ $0.state == .granted })
		let seconds = finished ? Self.finishedLingerSeconds : Self.staleAfterSeconds
		Task { @MainActor [weak self] in
			try? await Task.sleep(for: .seconds(seconds))
			guard let self, self.generation == scheduled else { return }
			self.close()
		}
	}

	private func dismiss() {
		dismissedGuideId = guideId
		close()
	}

	private func close() {
		generation &+= 1
		followTimer?.invalidate()
		followTimer = nil
		guideId = nil
		hosting = nil
		guard let panel else { return }
		panel.orderOut(nil)
		panel.contentView = nil
		panel.close()
		self.panel = nil
	}

	/// The user moves and resizes System Settings while reading the steps.
	private func reposition() {
		guard let panel else { return }
		let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
		let anchor = Self.systemSettingsFrame().map { PermissionGuidePlacement.appKitRect(fromCG: $0, primaryHeight: primaryHeight) }
		var screen = NSScreen.main ?? NSScreen.screens.first
		if let anchor {
			let center = CGPoint(x: anchor.midX, y: anchor.midY)
			screen = NSScreen.screens.first(where: { $0.frame.contains(center) }) ?? screen
		}
		guard let visible = screen?.visibleFrame else { return }
		let origin = PermissionGuidePlacement.origin(panel: panel.frame.size, anchor: anchor, screen: visible)
		if panel.frame.origin != origin { panel.setFrameOrigin(origin) }
	}

	/// Window bounds and owner pids are readable without Screen Recording, which is
	/// exactly the permission that may still be missing here.
	private static func systemSettingsFrame() -> CGRect? {
		let pids = Set(NSRunningApplication.runningApplications(withBundleIdentifier: systemSettingsBundleId).map { $0.processIdentifier })
		guard !pids.isEmpty,
			let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
		else { return nil }
		var best: CGRect?
		for entry in windows {
			guard let owner = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pids.contains(owner) else { continue }
			guard ((entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0) == 0 else { continue }
			guard let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
				let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary)
			else { continue }
			if let current = best, current.width * current.height >= bounds.width * bounds.height { continue }
			best = bounds
		}
		return best
	}
}
