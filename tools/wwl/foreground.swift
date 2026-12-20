// Local macOS helper. The parent sends a validated, orientation-free PNG via stdin.
import Foundation
import Vision
import CoreVideo

enum Failure: Error { case unsupported, noSubject, invalidMask }
func segment() throws {
    guard #available(macOS 14, *) else { throw Failure.unsupported }
    let data = FileHandle.standardInput.readDataToEndOfFile()
    let handler = VNImageRequestHandler(data: data, orientation: .up)
    let request = VNGenerateForegroundInstanceMaskRequest()
    try handler.perform([request])
    guard let hit = request.results?.first, !hit.allInstances.isEmpty else { throw Failure.noSubject }
    let mask = try hit.generateScaledMaskForImage(forInstances: hit.allInstances, from: handler)
    guard CVPixelBufferGetPixelFormatType(mask) == kCVPixelFormatType_OneComponent32Float,
          CVPixelBufferLockBaseAddress(mask, .readOnly) == kCVReturnSuccess else { throw Failure.invalidMask }
    defer { CVPixelBufferUnlockBaseAddress(mask, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddress(mask) else { throw Failure.invalidMask }
    let width = CVPixelBufferGetWidth(mask), height = CVPixelBufferGetHeight(mask)
    let stride = CVPixelBufferGetBytesPerRow(mask)
    var bytes = [UInt8](repeating: 0, count: width * height)
    for y in 0..<height {
        let row = base.advanced(by: y * stride).assumingMemoryBound(to: Float.self)
        for x in 0..<width {
            bytes[y * width + x] = UInt8(clamping: Int((255 * row[x]).rounded()))
        }
    }
    FileHandle.standardOutput.write(Data(bytes))
}
do { try segment() } catch {
    FileHandle.standardError.write(Data("Vision: \(error)\n".utf8))
    exit(1)
}
