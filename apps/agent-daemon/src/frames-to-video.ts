import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	defaultSwiftExec,
	prepareSwiftHelper,
	type SwiftHelperOptions,
} from "./swift-helper.js";

/**
 * Turning the browser's recorded frames into a video.
 *
 * The separate browser runs without a window, so there is nothing for the
 * screen recorder to film. Chrome hands over a picture each time the page
 * changes (the DevTools screencast); this writes those pictures, each held
 * until the next one arrives, into one H.264 movie. It uses the same Swift
 * toolchain as the other recording helpers and is compiled once.
 */

export type RecordedFrame = { file: string; t: number };

export const FRAMES_TO_VIDEO_SOURCE = String.raw`import AVFoundation
import CoreGraphics
import Foundation
import ImageIO

// Usage: frames-to-video manifest.json out.mov
// manifest: {"end":secs,"frames":[{"file":"/path.jpg","t":secs}]}
struct Frame: Decodable { let file: String; let t: Double }
struct Manifest: Decodable { let end: Double; let frames: [Frame] }

func fail(_ m: String) -> Never { FileHandle.standardError.write(Data((m + "\n").utf8)); exit(1) }

let args = CommandLine.arguments
guard args.count == 3, let data = FileManager.default.contents(atPath: args[1]),
      let manifest = try? JSONDecoder().decode(Manifest.self, from: data), !manifest.frames.isEmpty
else { fail("bad input") }

func load(_ path: String) -> CGImage? {
  guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
  return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

guard let first = load(manifest.frames[0].file) else { fail("could not read the first frame") }
let width = first.width & ~1, height = first.height & ~1
let outURL = URL(fileURLWithPath: args[2])
try? FileManager.default.removeItem(at: outURL)
let writer = try AVAssetWriter(outputURL: outURL, fileType: .mov)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
  AVVideoCodecKey: AVVideoCodecType.h264,
  AVVideoWidthKey: width, AVVideoHeightKey: height,
  AVVideoCompressionPropertiesKey: [
    AVVideoAverageBitRateKey: max(4_000_000, width * height * 4),
    AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
  ],
])
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
  kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
  kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
])
writer.add(input)
guard writer.startWriting() else { fail("could not start writing: \(String(describing: writer.error))") }
writer.startSession(atSourceTime: .zero)

func buffer(_ image: CGImage) -> CVPixelBuffer? {
  var out: CVPixelBuffer?
  guard let pool = adaptor.pixelBufferPool,
        CVPixelBufferPoolCreatePixelBuffer(nil, pool, &out) == kCVReturnSuccess, let pb = out else { return nil }
  CVPixelBufferLockBaseAddress(pb, [])
  defer { CVPixelBufferUnlockBaseAddress(pb, []) }
  guard let ctx = CGContext(
    data: CVPixelBufferGetBaseAddress(pb), width: width, height: height, bitsPerComponent: 8,
    bytesPerRow: CVPixelBufferGetBytesPerRow(pb), space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  ) else { return nil }
  ctx.setFillColor(CGColor(gray: 1, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
  ctx.draw(image, in: CGRect(x: 0, y: CGFloat(height - image.height), width: CGFloat(image.width), height: CGFloat(image.height)))
  return pb
}

var lastTime = -1.0
for (index, frame) in manifest.frames.enumerated() {
  guard let image = index == 0 ? first : load(frame.file), let pb = buffer(image) else { continue }
  // Times must rise; a frame that arrives in the same instant waits a tick.
  let t = max(index == 0 ? 0 : frame.t, lastTime + 0.001)
  while !input.isReadyForMoreMediaData { Thread.sleep(forTimeInterval: 0.005) }
  if !adaptor.append(pb, withPresentationTime: CMTime(seconds: t, preferredTimescale: 600)) { fail("could not write a frame: \(String(describing: writer.error))") }
  lastTime = t
}
input.markAsFinished()
writer.endSession(atSourceTime: CMTime(seconds: max(manifest.end, lastTime + 0.1), preferredTimescale: 600))
let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
if writer.status != .completed { fail("could not finish the file: \(String(describing: writer.error))") }
`;

/** Compiles the helper if needed; undefined when it cannot be had. */
export function prepareFramesToVideo(
	options: SwiftHelperOptions = {},
): Promise<string | undefined> {
	return prepareSwiftHelper("frames-to-video", FRAMES_TO_VIDEO_SOURCE, options);
}

/** Writes the frames (each held until the next) into a .mov and returns its
 * bytes; undefined when the helper cannot be had or fails. `dir` is where the
 * frame files are; the manifest and the video are written beside them. */
export async function framesToVideo(
	dir: string,
	frames: RecordedFrame[],
	endSeconds: number,
	options: SwiftHelperOptions = {},
): Promise<Buffer | undefined> {
	if (!frames.length) return undefined;
	const helper = await prepareFramesToVideo(options);
	if (!helper) return undefined;
	const exec = options.exec ?? defaultSwiftExec;
	const manifest = join(dir, "manifest.json");
	const out = join(dir, "out.mov");
	try {
		await writeFile(manifest, JSON.stringify({ end: endSeconds, frames }));
		await exec(helper, [manifest, out], { timeout: 300_000 });
		if (!(await stat(out).catch(() => undefined))?.size) return undefined;
		return await readFile(out);
	} catch {
		return undefined;
	}
}
