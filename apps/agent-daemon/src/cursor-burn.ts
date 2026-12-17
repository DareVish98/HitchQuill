import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	defaultSwiftExec,
	prepareSwiftHelper,
	type SwiftExec,
	type SwiftHelperOptions,
} from "./swift-helper.js";

/**
 * Putting the agent's cursor into a screen recording.
 *
 * A window recording (`screencapture -l`) holds only that one window, so the
 * pointer HitchQuill draws over the screen is not in it, and drawing it into the
 * recording any other way (recording a screen region) would also record
 * whatever sits in front of the window. So the video is recorded as before,
 * and when it stops the pointer's path is drawn onto the finished file: an
 * arrow gliding to each click or scroll, with a ring where it landed, the
 * same look as on screen.
 *
 * It needs the Swift compiler that comes with Apple's command line tools
 * (which git on a Mac already needs). The small helper is compiled once, in
 * the background when a recording starts, and kept in the cache folder.
 * Without it the recording is saved as it was and the model is told so.
 */

/** One place the agent's pointer went, in window points from the window's
 * top-left, and when (seconds after the recording began). */
export type CursorEvent = {
	t: number;
	x: number;
	y: number;
	kind: "click" | "scroll" | "type";
};

/** The most pointer events one recording keeps. */
export const MAX_POINTER_EVENTS = 2000;

export const CURSOR_BURN_SOURCE = String.raw`import AVFoundation
import AppKit
import QuartzCore

// Usage: burn in.mov out.mov events.json
// events.json: {"winW":..,"winH":..,"wall":secs,"events":[{"t":sec,"x":..,"y":..,"kind":"click|scroll"}]}
struct Ev: Decodable { let t: Double; let x: Double; let y: Double; let kind: String }
struct Cfg: Decodable { let winW: Double; let winH: Double; let wall: Double; let events: [Ev] }

let args = CommandLine.arguments
guard args.count == 4, let data = FileManager.default.contents(atPath: args[3]),
      let cfg = try? JSONDecoder().decode(Cfg.self, from: data), !cfg.events.isEmpty,
      cfg.winW > 0, cfg.winH > 0 else { FileHandle.standardError.write(Data("bad input\n".utf8)); exit(2) }

let asset = AVURLAsset(url: URL(fileURLWithPath: args[1]))
let sem = DispatchSemaphore(value: 0)
var failure: String?
Task {
  do {
    guard let track = try await asset.loadTracks(withMediaType: .video).first else { throw NSError(domain: "burn", code: 1) }
    let natural = try await track.load(.naturalSize)
    let transform = try await track.load(.preferredTransform)
    let dur = try await asset.load(.duration)
    let size = natural.applying(transform)
    let W = abs(size.width), H = abs(size.height)
    let sec = CMTimeGetSeconds(dur)
    let sx = W / cfg.winW, sy = H / cfg.winH
    // The recorder starts a moment after it is launched, so the video is shorter
    // than the wall clock between start and stop: that gap is how far the
    // events are ahead of the picture.
    let lead = min(5, max(0, cfg.wall - sec))
    let events = cfg.events.map { Ev(t: max(0, $0.t - lead), x: $0.x, y: $0.y, kind: $0.kind) }
    let p = { (e: Ev) in CGPoint(x: e.x * sx, y: H - e.y * sy) }
    let comp = AVMutableComposition()
    let ct = comp.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid)!
    try ct.insertTimeRange(CMTimeRange(start: .zero, duration: dur), of: track, at: .zero)
    ct.preferredTransform = transform

    let parent = CALayer(); parent.frame = CGRect(x: 0, y: 0, width: W, height: H)
    let vl = CALayer(); vl.frame = parent.frame
    parent.addSublayer(vl)
    let overlay = CALayer(); overlay.frame = parent.frame
    parent.addSublayer(overlay)

    let accent = CGColor(srgbRed: 0.42, green: 0.45, blue: 1, alpha: 1)
    let s = max(1, sx)
    let arrow = CAShapeLayer()
    let path = CGMutablePath()
    // The tip is at the layer's origin; y grows down in this path, so flip it.
    let pts: [(Double, Double)] = [(0,0),(0,16),(4,12.2),(6.8,18.6),(9.4,17.5),(6.7,11.3),(12,11.3)]
    for (i, q) in pts.enumerated() {
      let pt = CGPoint(x: q.0 * s, y: -q.1 * s)
      if i == 0 { path.move(to: pt) } else { path.addLine(to: pt) }
    }
    path.closeSubpath()
    arrow.path = path
    arrow.fillColor = CGColor(gray: 1, alpha: 1)
    arrow.strokeColor = CGColor(gray: 0.07, alpha: 1)
    arrow.lineWidth = 1.2 * s
    arrow.lineJoin = .round
    arrow.shadowColor = accent; arrow.shadowOpacity = 0.9; arrow.shadowRadius = 4 * s; arrow.shadowOffset = .zero
    arrow.bounds = CGRect(x: 0, y: 0, width: 1, height: 1)
    arrow.position = p(events[0])
    overlay.addSublayer(arrow)

    var values: [NSValue] = [NSValue(point: p(events[0]))]
    var times: [NSNumber] = [0]
    for e in events {
      let t = min(max(e.t, 0), sec)
      let prev = max(0, t - 0.45)
      if prev > times.last!.doubleValue * sec { values.append(values.last!); times.append(NSNumber(value: prev / sec)) }
      values.append(NSValue(point: p(e)))
      times.append(NSNumber(value: max(t / sec, times.last!.doubleValue + 1e-6)))
    }
    values.append(values.last!); times.append(1)
    let kf = CAKeyframeAnimation(keyPath: "position")
    kf.values = values.map { $0.pointValue }
    kf.keyTimes = times
    kf.duration = sec
    kf.beginTime = AVCoreAnimationBeginTimeAtZero
    kf.isRemovedOnCompletion = false
    kf.fillMode = .both
    kf.calculationMode = .linear
    arrow.add(kf, forKey: "move")

    for e in events {
      let r = 15 * s
      let ring = CALayer()
      ring.bounds = CGRect(x: 0, y: 0, width: r * 2, height: r * 2)
      ring.position = p(e); ring.cornerRadius = r
      ring.borderWidth = 2.5 * s; ring.borderColor = accent
      ring.backgroundColor = CGColor(srgbRed: 0.42, green: 0.45, blue: 1, alpha: 0.18)
      ring.opacity = 0
      let begin = AVCoreAnimationBeginTimeAtZero + max(0.001, e.t)
      let fade = CABasicAnimation(keyPath: "opacity")
      fade.fromValue = e.kind == "click" ? 1 : (e.kind == "type" ? 0.3 : 0.5); fade.toValue = 0; fade.duration = 0.55
      fade.beginTime = begin; fade.isRemovedOnCompletion = false; fade.fillMode = .both
      let grow = CABasicAnimation(keyPath: "transform.scale")
      grow.fromValue = e.kind == "click" ? 0.6 : 1; grow.toValue = e.kind == "click" ? 1.4 : 1; grow.duration = 0.55
      grow.beginTime = begin; grow.isRemovedOnCompletion = false; grow.fillMode = .both
      ring.add(fade, forKey: "fade"); ring.add(grow, forKey: "grow")
      overlay.addSublayer(ring)
    }

    let vc = AVMutableVideoComposition()
    vc.renderSize = CGSize(width: W, height: H)
    vc.frameDuration = CMTime(value: 1, timescale: 30)
    vc.animationTool = AVVideoCompositionCoreAnimationTool(postProcessingAsVideoLayer: vl, in: parent)
    let instr = AVMutableVideoCompositionInstruction()
    instr.timeRange = CMTimeRange(start: .zero, duration: dur)
    let li = AVMutableVideoCompositionLayerInstruction(assetTrack: ct)
    li.setTransform(transform, at: .zero)
    instr.layerInstructions = [li]
    vc.instructions = [instr]
    guard let ex = AVAssetExportSession(asset: comp, presetName: AVAssetExportPresetHighestQuality) else { throw NSError(domain: "burn", code: 3) }
    try? FileManager.default.removeItem(atPath: args[2])
    ex.videoComposition = vc
    ex.outputURL = URL(fileURLWithPath: args[2]); ex.outputFileType = .mov
    await ex.export()
    if ex.status != .completed { throw ex.error ?? NSError(domain: "burn", code: 4) }
  } catch { failure = "\(error)" }
  sem.signal()
}
sem.wait()
if let f = failure { FileHandle.standardError.write(Data((f + "\n").utf8)); exit(1) }
`;

export type CursorBurnExec = SwiftExec;

/** Compiles the helper if it is not there yet and returns its path, or
 * undefined when the Swift compiler is not installed. */
export function prepareCursorBurn(
	options: SwiftHelperOptions = {},
): Promise<string | undefined> {
	return prepareSwiftHelper("cursor-burn", CURSOR_BURN_SOURCE, options);
}

/** Draws the pointer's path onto a finished recording. Returns the new video,
 * or undefined when it could not be done (no Swift compiler, a failed
 * export): the caller keeps the original then. */
export async function burnCursorIntoVideo(
	video: Buffer,
	input: {
		window: { width: number; height: number };
		events: CursorEvent[];
		/** Seconds from starting the recorder to stopping it. */
		wallSeconds: number;
	},
	options: SwiftHelperOptions = {},
): Promise<Buffer | undefined> {
	if (
		!input.events.length ||
		!(input.window.width > 0 && input.window.height > 0)
	)
		return undefined;
	const helper = await prepareCursorBurn(options);
	if (!helper) return undefined;
	const exec = options.exec ?? defaultSwiftExec;
	const dir = await mkdtemp(join(tmpdir(), "hitchquill-cursor-"));
	try {
		const inFile = join(dir, "in.mov");
		const outFile = join(dir, "out.mov");
		const config = join(dir, "events.json");
		await writeFile(inFile, video);
		await writeFile(
			config,
			JSON.stringify({
				winW: input.window.width,
				winH: input.window.height,
				wall: input.wallSeconds,
				events: input.events.slice(0, MAX_POINTER_EVENTS),
			}),
		);
		await exec(helper, [inFile, outFile, config], { timeout: 300_000 });
		const info = await stat(outFile).catch(() => undefined);
		if (!info?.size) return undefined;
		return await readFile(outFile);
	} catch {
		return undefined;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}
