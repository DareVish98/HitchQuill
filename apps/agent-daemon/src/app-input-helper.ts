import { prepareSwiftHelper, type SwiftHelperOptions } from "./swift-helper.js";

/**
 * Acts in another app without using the person's mouse or keyboard focus, so
 * they can keep working while the agent does. A click first looks for the
 * control at that spot through the Accessibility API and presses it (or
 * focuses a text field); when there is nothing to press it posts the click to
 * that one app only. Scrolling, typing and keys are posted to the one app as
 * well. None of these move the real pointer or bring the app forward.
 *
 * Usage: app-input <click|scroll|type|key> <pid> ...
 * Prints what it did: pressed, focused, posted.
 */
export const APP_INPUT_SOURCE = String.raw`
import Foundation
import ApplicationServices
import CoreGraphics

func fail(_ message: String) -> Never {
	FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
	exit(2)
}

let args = CommandLine.arguments
guard args.count >= 3, let pidValue = Int32(args[2]) else { fail("usage: app-input <click|scroll|type|key> <pid> ...") }
let pid = pidValue
let app = AXUIElementCreateApplication(pid)

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
	var value: CFTypeRef?
	return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func text(_ element: AXUIElement, _ name: String) -> String {
	(attribute(element, name) as? String) ?? ""
}

func number(_ value: String) -> Double {
	guard let parsed = Double(value) else { fail("not a number: " + value) }
	return parsed
}

// Electron apps (Slack, VS Code, Claude) share their page only once asked, as
// they do for screen readers.
func openElectronTree() {
	if let flag = attribute(app, "AXManualAccessibility") as? Bool, flag { return }
	if AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success {
		Thread.sleep(forTimeInterval: 0.4)
	}
}

func post(_ event: CGEvent?) {
	guard let event = event else { fail("could not make the event") }
	event.postToPid(pid)
}

switch args[1] {
case "click":
	guard args.count >= 5 else { fail("click needs x and y") }
	let x = number(args[3]), y = number(args[4])
	openElectronTree()
	var found: AXUIElement?
	if AXUIElementCopyElementAtPosition(app, Float(x), Float(y), &found) == .success {
		var current = found
		var depth = 0
		while let element = current, depth < 6 {
			var names: CFArray?
			if AXUIElementCopyActionNames(element, &names) == .success,
				let actions = names as? [String], actions.contains("AXPress"),
				AXUIElementPerformAction(element, "AXPress" as CFString) == .success {
				print("pressed")
				exit(0)
			}
			let role = text(element, "AXRole")
			if ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role),
				AXUIElementSetAttributeValue(element, "AXFocused" as CFString, kCFBooleanTrue) == .success {
				print("focused")
				exit(0)
			}
			if role == "AXWindow" || role == "AXApplication" { break }
			current = attribute(element, "AXParent").map { $0 as! AXUIElement }
			depth += 1
		}
	}
	let point = CGPoint(x: x, y: y)
	post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left))
	Thread.sleep(forTimeInterval: 0.05)
	for (type, state) in [(CGEventType.leftMouseDown, 1), (CGEventType.leftMouseUp, 1)] {
		let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
		event?.setIntegerValueField(.mouseEventClickState, value: Int64(state))
		post(event)
		Thread.sleep(forTimeInterval: 0.04)
	}
	print("posted")

case "scroll":
	guard args.count >= 6 else { fail("scroll needs x, y and a distance") }
	let point = CGPoint(x: number(args[3]), y: number(args[4]))
	let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: Int32(number(args[5])), wheel2: 0, wheel3: 0)
	event?.location = point
	post(event)
	print("posted")

case "type":
	guard args.count >= 4 else { fail("type needs text") }
	let units = Array(args[3].utf16)
	var index = 0
	while index < units.count {
		let chunk = Array(units[index ..< min(index + 16, units.count)])
		for down in [true, false] {
			let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
			event?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
			post(event)
		}
		index += 16
		Thread.sleep(forTimeInterval: 0.01)
	}
	print("posted")

case "key":
	guard args.count >= 4, let code = UInt16(args[3]) else { fail("key needs a key code") }
	let command = args.count >= 5 && args[4] == "command"
	for down in [true, false] {
		let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
		if command { event?.flags = .maskCommand }
		post(event)
	}
	print("posted")

default:
	fail("unknown action: " + args[1])
}
`;

/** Compiles the helper if needed; undefined when it cannot be had. */
export function prepareAppInputHelper(
	options: SwiftHelperOptions = {},
): Promise<string | undefined> {
	return prepareSwiftHelper("app-input", APP_INPUT_SOURCE, options);
}
