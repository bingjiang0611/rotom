import Foundation
import ScreenCaptureKit

/// Thread-safe cache with a monotonic short TTL.
///
/// Injected clock so self-tests can prove hit, invalidation and expiry without waiting.
final class ShortTTLCache<Key: Hashable, Value>: @unchecked Sendable {
	private struct Entry {
		let value: Value
		let storedAt: TimeInterval
	}

	private let lock = NSLock()
	private let ttl: TimeInterval
	private let now: () -> TimeInterval
	private var entries: [Key: Entry] = [:]
	private var hitCount = 0
	private var missCount = 0

	init(ttl: TimeInterval, now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
		self.ttl = ttl
		self.now = now
	}

	func get(_ key: Key) -> Value? {
		lock.lock()
		defer { lock.unlock() }
		guard let entry = entries[key] else {
			missCount += 1
			return nil
		}
		if now() - entry.storedAt >= ttl {
			entries.removeValue(forKey: key)
			missCount += 1
			return nil
		}
		hitCount += 1
		return entry.value
	}

	func put(_ key: Key, value: Value) {
		lock.lock()
		defer { lock.unlock() }
		entries[key] = Entry(value: value, storedAt: now())
	}

	func invalidate(_ key: Key) {
		lock.lock()
		defer { lock.unlock() }
		entries.removeValue(forKey: key)
	}

	func removeAll() {
		lock.lock()
		defer { lock.unlock() }
		entries.removeAll()
	}

	func stats() -> (hits: Int, misses: Int, count: Int) {
		lock.lock()
		defer { lock.unlock() }
		return (hitCount, missCount, entries.count)
	}
}

/// Short-TTL window map for `SCShareableContent.excludingDesktopWindows`.
///
/// Enumerating shareable windows costs ~1.2-1.5 s cold on macOS, and every look plus
/// its act readback paid that cost independently. Back-to-back observations reuse the
/// snapshot; a miss invalidates it so a newly opened window can be captured at once.
final class ShareableContentCache: @unchecked Sendable {
	static let shared = ShareableContentCache()
	static let defaultTTL: TimeInterval = 2.5

	private let cache: ShortTTLCache<UInt32, SCWindow>

	init(ttl: TimeInterval = ShareableContentCache.defaultTTL, now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
		cache = ShortTTLCache(ttl: ttl, now: now)
	}

	func window(for windowId: UInt32) -> SCWindow? {
		cache.get(windowId)
	}

	func store(_ windows: [SCWindow]) {
		for window in windows {
			cache.put(window.windowID, value: window)
		}
	}

	func invalidate(_ windowId: UInt32) {
		cache.invalidate(windowId)
	}

	func invalidateAll() {
		cache.removeAll()
	}

	func stats() -> (hits: Int, misses: Int, count: Int) {
		cache.stats()
	}
}

/// Pure capture decision kept out of the walk so a self-test can prove semantic mode
/// never enters `captureWindow` (and therefore never touches ScreenCaptureKit).
enum LookCapturePolicy {
	static func shouldCapture(isMenuRoot: Bool, includeImage: Bool, readText: String) -> Bool {
		!isMenuRoot && (includeImage || readText == "always")
	}
}
