import Foundation
import ApplicationServices

/// Standard attribute names requested in one
/// `AXUIElementCopyMultipleAttributeValues` round-trip per node.
///
/// `AXActionNames` is included in the batch so builds that expose it answer in the
/// same call; builds that reject it return an AXError placeholder in that slot, which
/// the decoder records as unavailable so the caller can fall back to
/// `AXUIElementCopyActionNames`.
enum AXBatchAttributeName {
	static let role = "AXRole"
	static let subrole = "AXSubrole"
	static let actions = "AXActionNames"
	static let title = "AXTitle"
	static let description = "AXDescription"
	static let value = "AXValue"
	static let position = "AXPosition"
	static let size = "AXSize"
	static let identifier = "AXIdentifier"
	static let focused = "AXFocused"
	static let enabled = "AXEnabled"
	static let placeholder = "AXPlaceholderValue"
	static let help = "AXHelp"
	static let children = "AXChildren"
	static let visibleRows = "AXVisibleRows"
	static let visibleColumns = "AXVisibleColumns"
	static let visibleCells = "AXVisibleCells"
	static let visibleChildren = "AXVisibleChildren"
	static let rows = "AXRows"

	static let lookNames: [String] = [
		role, subrole, actions, title, description, value, position, size, identifier,
		focused, enabled, placeholder, help, children, visibleRows, visibleColumns,
		visibleCells, visibleChildren, rows,
	]
}

struct AXBatchSnapshot {
	var role = ""
	var subrole = ""
	var actions: [String] = []
	/// `true` when the batch returned a usable value for `AXActionNames`; `false` means
	/// the slot was an error placeholder and the caller should use the dedicated action API.
	var actionsDecoded = false
	var title = ""
	var description = ""
	var value: String?
	var position: CGPoint?
	var size: CGSize?
	var identifier = ""
	var focused = false
	var enabled: Bool?
	var placeholder: String?
	var help: String?
	var children: [AXUIElement] = []
	var visibleRows: [AXUIElement]?
	var visibleColumns: [AXUIElement]?
	var visibleCells: [AXUIElement]?
	var visibleChildren: [AXUIElement]?
	var rows: [AXUIElement] = []

	var frame: CGRect? {
		guard let position, let size, size.width > 0, size.height > 0 else { return nil }
		return CGRect(origin: position, size: size)
	}
}

enum AXBatchReader {
	/// Bounded timeout applied to the target app while describing an outline. A slow
	/// Electron/Chromium/JBR renderer can stall one attribute query, so the walk must
	/// fail fast instead of hanging every node.
	static let lookMessagingTimeout: Float = 0.4

	static func read(_ element: AXUIElement, names: [String] = AXBatchAttributeName.lookNames) -> AXBatchSnapshot {
		// The timeout lives on this element only and is restored to 0 (the global
		// default) before returning, so concurrent walks never race a shared element.
		AXUIElementSetMessagingTimeout(element, lookMessagingTimeout)
		defer { AXUIElementSetMessagingTimeout(element, 0) }
		var raw: CFArray?
		let status = AXUIElementCopyMultipleAttributeValues(
			element,
			names as CFArray,
			AXCopyMultipleAttributeOptions(rawValue: 0),
			&raw
		)
		if status == .success, let raw {
			let snapshot = decode(names: names, values: raw as? [Any] ?? [])
			if !snapshot.role.isEmpty || !names.contains(AXBatchAttributeName.actions) {
				return snapshot
			}
			// A valid snapshot with an empty role slot (e.g. an anonymous container)
			// keeps its title, children and geometry; only the action slot is filled
			// from the dedicated API instead of discarding the whole batch.
			let fallback = actionNamesFallback(element)
			return fillActions(snapshot, actions: fallback.names, decoded: fallback.decoded)
		}
		if !names.contains(AXBatchAttributeName.actions) {
			return AXBatchSnapshot()
		}
		// A build that rejects the optional AXActionNames slot must not lose the
		// whole node; retry once without it and fall back to AXUIElementCopyActionNames.
		let withoutActions = names.filter { $0 != AXBatchAttributeName.actions }
		return read(element, names: withoutActions)
	}

	static func fillActions(_ snapshot: AXBatchSnapshot, actions: [String], decoded: Bool) -> AXBatchSnapshot {
		var filled = snapshot
		filled.actions = actions
		filled.actionsDecoded = decoded
		return filled
	}

	private static func actionNamesFallback(_ element: AXUIElement) -> (names: [String], decoded: Bool) {
		var raw: CFArray?
		let status = AXUIElementCopyActionNames(element, &raw)
		guard status == .success else { return ([], false) }
		if let names = raw as? [String] { return (names, true) }
		if let anyNames = raw as? [Any] { return (anyNames.compactMap { $0 as? String }, true) }
		return ([], true)
	}

	/// Pure decoder for the returned value array.
	///
	/// The array is positional. Missing slots and `AXError` placeholders are treated as
	/// absent values rather than strings or booleans, so a slow or unsupported attribute
	/// cannot turn into `"<AXError>"` content in an outline.
	static func decode(names: [String], values: [Any?]) -> AXBatchSnapshot {
		var snapshot = AXBatchSnapshot()
		for (index, name) in names.enumerated() {
			guard index < values.count else { continue }
			let raw = usableValue(values[index])
			switch name {
			case AXBatchAttributeName.role:
				snapshot.role = raw as? String ?? ""
			case AXBatchAttributeName.subrole:
				snapshot.subrole = raw as? String ?? ""
			case AXBatchAttributeName.actions:
				guard let raw else { continue }
				snapshot.actionsDecoded = true
				if let list = raw as? [String] {
					snapshot.actions = list
				} else if let anyList = raw as? [Any] {
					snapshot.actions = anyList.compactMap { $0 as? String }
				}
			case AXBatchAttributeName.title:
				snapshot.title = raw as? String ?? ""
			case AXBatchAttributeName.description:
				snapshot.description = raw as? String ?? ""
			case AXBatchAttributeName.value:
				if let text = raw as? String { snapshot.value = text }
			case AXBatchAttributeName.position:
				snapshot.position = point(from: raw)
			case AXBatchAttributeName.size:
				snapshot.size = size(from: raw)
			case AXBatchAttributeName.identifier:
				snapshot.identifier = raw as? String ?? ""
			case AXBatchAttributeName.focused:
				snapshot.focused = boolean(from: raw) ?? false
			case AXBatchAttributeName.enabled:
				snapshot.enabled = boolean(from: raw)
			case AXBatchAttributeName.placeholder:
				snapshot.placeholder = raw as? String
			case AXBatchAttributeName.help:
				snapshot.help = raw as? String
			case AXBatchAttributeName.children:
				snapshot.children = elementArray(raw)
			case AXBatchAttributeName.visibleRows:
				snapshot.visibleRows = optionalElementArray(raw)
			case AXBatchAttributeName.visibleColumns:
				snapshot.visibleColumns = optionalElementArray(raw)
			case AXBatchAttributeName.visibleCells:
				snapshot.visibleCells = optionalElementArray(raw)
			case AXBatchAttributeName.visibleChildren:
				snapshot.visibleChildren = optionalElementArray(raw)
			case AXBatchAttributeName.rows:
				snapshot.rows = elementArray(raw)
			default:
				continue
			}
		}
		return snapshot
	}

	/// `nil` for missing slots and AXError placeholders.
	static func usableValue(_ value: Any?) -> Any? {
		guard let value else { return nil }
		if value is NSNull { return nil }
		let cfValue = value as CFTypeRef
		if CFGetTypeID(cfValue) == AXValueGetTypeID() {
			let axValue = unsafeBitCast(cfValue, to: AXValue.self)
			if AXValueGetType(axValue) == .axError { return nil }
		}
		return value
	}

	private static func point(from raw: Any?) -> CGPoint? {
		guard let raw else { return nil }
		let cfValue = raw as CFTypeRef
		guard CFGetTypeID(cfValue) == AXValueGetTypeID() else { return nil }
		let axValue = unsafeBitCast(cfValue, to: AXValue.self)
		guard AXValueGetType(axValue) == .cgPoint else { return nil }
		var point = CGPoint.zero
		guard AXValueGetValue(axValue, .cgPoint, &point) else { return nil }
		return point
	}

	private static func size(from raw: Any?) -> CGSize? {
		guard let raw else { return nil }
		let cfValue = raw as CFTypeRef
		guard CFGetTypeID(cfValue) == AXValueGetTypeID() else { return nil }
		let axValue = unsafeBitCast(cfValue, to: AXValue.self)
		guard AXValueGetType(axValue) == .cgSize else { return nil }
		var size = CGSize.zero
		guard AXValueGetValue(axValue, .cgSize, &size) else { return nil }
		return size
	}

	private static func boolean(from raw: Any?) -> Bool? {
		guard let raw else { return nil }
		if let boolValue = raw as? Bool { return boolValue }
		if let number = raw as? NSNumber { return number.boolValue }
		return nil
	}

	private static func elementArray(_ raw: Any?) -> [AXUIElement] {
		guard let raw else { return [] }
		if let array = raw as? [AXUIElement] { return array }
		guard let anyArray = raw as? [AnyObject] else { return [] }
		return anyArray.compactMap(asAXElement)
	}

	private static func optionalElementArray(_ raw: Any?) -> [AXUIElement]? {
		guard let raw else { return nil }
		return elementArray(raw)
	}

	private static func asAXElement(_ value: AnyObject) -> AXUIElement? {
		let cfValue = value as CFTypeRef
		guard CFGetTypeID(cfValue) == AXUIElementGetTypeID() else { return nil }
		return unsafeBitCast(cfValue, to: AXUIElement.self)
	}
}

/// Pure walk policy shared by the outline walk and its self-test.
enum LookWalkPolicy {
	static let textInputRoles: Set<String> = [
		"AXTextField", "AXTextArea", "AXTextView", "AXSearchField", "AXComboBox", "AXEditableText", "AXSecureTextField",
	]

	static func shouldEnqueueChildren(offscreen: Bool, focused: Bool, role: String) -> Bool {
		if !offscreen { return true }
		return focused && textInputRoles.contains(role)
	}
}
