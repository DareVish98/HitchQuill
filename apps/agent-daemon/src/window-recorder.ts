import { prepareSwiftHelper, type SwiftHelperOptions } from "./swift-helper.js";

/**
 * Recording one window at its full pixel size.
 *
 * The system recorder (`screencapture -v`) writes video at a low bitrate
 * with no way to change it, which turns text and motion to mush on a Retina
 * screen. This helper records the same single window through ScreenCaptureKit
 * (the same Screen Recording permission) at its true pixel size and a bitrate
 * set for text. It runs until it gets SIGINT, then finishes the file, the way
 * `screencapture` does, so the rest of the recording code is unchanged.
 *
 * Needs macOS 12.3 or newer and the Swift compiler; when either is missing,
 * or the helper cannot start, recording falls back to `screencapture`.
 */
export const WINDOW_RECORDER_SOURCE = String.raw`import AppKit
import AVFoundation
import CoreMedia
import Foundation
import ScreenCaptureKit

// Usage: rec <windowID> <out.mov>
// Records one window at its full pixel size until SIGINT, then finishes the file.
let args = CommandLine.arguments
guard args.count >= 3, let windowID = UInt32(args[1]) else {
  FileHandle.standardError.write(Data("usage: rec windowID out.mov\n".utf8)); exit(2)
}
let outURL = URL(fileURLWithPath: args[2])
let fps = 30

func fail(_ m: String) -> Never { FileHandle.standardError.write(Data((m + "\n").utf8)); exit(1) }

final class Recorder: NSObject, SCStreamOutput, SCStreamDelegate {
  let writer: AVAssetWriter
  let input: AVAssetWriterInput
  let queue = DispatchQueue(label: "rec")
  var started = false
  var last: CMSampleBuffer?
  var stream: SCStream?

  init(width: Int, height: Int) throws {
    try? FileManager.default.removeItem(at: outURL)
    writer = try AVAssetWriter(outputURL: outURL, fileType: .mov)
    // Text on a screen needs far more bits than video does; the system
    // recorder's default is what made recordings blurry.
    let bitrate = min(40_000_000, max(6_000_000, width * height * fps / 6))
    input = AVAssetWriterInput(mediaType: .video, outputSettings: [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: width, AVVideoHeightKey: height,
      AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: bitrate,
        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
        AVVideoExpectedSourceFrameRateKey: fps,
        AVVideoMaxKeyFrameIntervalDurationKey: 2,
      ],
    ])
    input.expectsMediaDataInRealTime = true
    writer.add(input)
    super.init()
  }

  func stream(_ s: SCStream, didOutputSampleBuffer buf: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, buf.isValid else { return }
    guard let arr = CMSampleBufferGetSampleAttachmentsArray(buf, createIfNecessary: false) as? [[AnyHashable: Any]],
          let raw = arr.first?[SCStreamFrameInfo.status.rawValue as AnyHashable] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
    if !started {
      writer.startWriting()
      writer.startSession(atSourceTime: buf.presentationTimeStamp)
      started = true
    }
    if writer.status == .writing, input.isReadyForMoreMediaData { input.append(buf); last = buf }
  }

  func stream(_ s: SCStream, didStopWithError error: Error) { fail("stream stopped: \(error)") }

  func finish() async {
    try? await stream?.stopCapture()
    queue.sync {}
    guard started, writer.status == .writing else { fail("no frames were captured") }
    // A still screen sends no frames: hold the last one to the stop time so the
    // video is as long as the recording was.
    if let last, input.isReadyForMoreMediaData {
      var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()), decodeTimeStamp: .invalid)
      var copy: CMSampleBuffer?
      if CMSampleBufferCreateCopyWithNewTiming(allocator: nil, sampleBuffer: last, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleBufferOut: &copy) == noErr, let copy, copy.presentationTimeStamp > last.presentationTimeStamp { input.append(copy) }
    }
    input.markAsFinished()
    await writer.finishWriting()
    if writer.status != .completed { fail("could not finish the file: \(String(describing: writer.error))") }
  }
}

setbuf(stdout, nil)
_ = NSApplication.shared  // the window server connection ScreenCaptureKit needs
var recorder: Recorder?
signal(SIGINT, SIG_IGN); signal(SIGTERM, SIG_IGN)
let sigs = [SIGINT, SIGTERM].map { sig -> DispatchSourceSignal in
  let s = DispatchSource.makeSignalSource(signal: sig, queue: .main)
  s.setEventHandler { Task { await recorder?.finish(); exit(0) } }
  s.resume(); return s
}
_ = sigs

Task {
  do {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    guard let win = content.windows.first(where: { $0.windowID == windowID }) else { fail("that window is not there any more") }
    let filter = SCContentFilter(desktopIndependentWindow: win)
    let scale: CGFloat
    if #available(macOS 14.0, *) { scale = CGFloat(filter.pointPixelScale) } else { scale = NSScreen.screens.map { $0.backingScaleFactor }.max() ?? 2 }
    let w = Int((win.frame.width * scale).rounded()) & ~1, h = Int((win.frame.height * scale).rounded()) & ~1
    let cfg = SCStreamConfiguration()
    cfg.width = w; cfg.height = h
    cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.showsCursor = false
    cfg.queueDepth = 6
    let r = try Recorder(width: w, height: h)
    let s = SCStream(filter: filter, configuration: cfg, delegate: r)
    try s.addStreamOutput(r, type: .screen, sampleHandlerQueue: r.queue)
    r.stream = s; recorder = r
    try await s.startCapture()
    print("recording \(w)x\(h)")
  } catch { fail("\(error)") }
}
RunLoop.main.run()
`;

/** Compiles the recorder if needed; undefined when it cannot be had. */
export function prepareWindowRecorder(
	options: SwiftHelperOptions = {},
): Promise<string | undefined> {
	return prepareSwiftHelper("window-recorder", WINDOW_RECORDER_SOURCE, options);
}
