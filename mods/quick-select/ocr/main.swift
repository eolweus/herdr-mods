import Foundation
import Vision
import ImageIO

struct Match: Codable {
    let text: String
    let kind: String
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

struct Line: Codable {
    let text: String
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

struct Output: Codable {
    let width: Int
    let height: Int
    let matches: [Match]
    let lines: [Line]?
}

let trailing = CharacterSet(charactersIn: ".,;:!?)]}>'\"`")

func trimmed(_ s: String, _ range: NSRange, kind: String) -> NSRange {
    guard kind == "url" || kind == "path" else { return range }
    let ns = s as NSString
    var r = range
    while r.length > 1 {
        let c = ns.character(at: r.location + r.length - 1)
        guard let u = Unicode.Scalar(c), trailing.contains(u) else { break }
        if c == 0x29 /* ) */ {
            let sub = ns.substring(with: r)
            if sub.filter({ $0 == "(" }).count >= sub.filter({ $0 == ")" }).count { break }
        }
        r.length -= 1
    }
    return r
}

let args = CommandLine.arguments
guard args.count >= 2 else {
    FileHandle.standardError.write("usage: quick-select-ocr <image.png> [--patterns <json [[kind, regex]]>] [--lines]\n".data(using: .utf8)!)
    exit(2)
}
let withLines = args.contains("--lines")
var regexes: [(String, NSRegularExpression)] = []
if let i = args.firstIndex(of: "--patterns"), i + 1 < args.count,
   let list = try? JSONSerialization.jsonObject(with: Data(args[i + 1].utf8)) as? [[String]] {
    for pair in list where pair.count == 2 {
        guard let re = try? NSRegularExpression(pattern: pair[1]) else {
            FileHandle.standardError.write("bad pattern \(pair[0])\n".data(using: .utf8)!)
            exit(2)
        }
        regexes.append((pair[0], re))
    }
}
let url = URL(fileURLWithPath: args[1])
guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    FileHandle.standardError.write("cannot read \(args[1])\n".data(using: .utf8)!)
    exit(1)
}
let W = Double(image.width), H = Double(image.height)

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
request.minimumTextHeight = 0
try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])

func box(_ r: CGRect) -> (Double, Double, Double, Double) {
    (Double(r.minX) * W, (1 - Double(r.maxY)) * H, Double(r.width) * W, Double(r.height) * H)
}

var matches: [Match] = []
var lines: [Line] = []
for obs in request.results ?? [] {
    guard let cand = obs.topCandidates(1).first else { continue }
    let s = cand.string
    if withLines {
        let (x, y, w, h) = box(obs.boundingBox)
        lines.append(Line(text: s, x: x, y: y, w: w, h: h))
    }
    let ns = s as NSString
    var taken: [NSRange] = []
    for (kind, re) in regexes {
        for m in re.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
            let r = trimmed(s, m.range, kind: kind)
            if r.length < 2 || taken.contains(where: { NSIntersectionRange($0, r).length > 0 }) { continue }
            let text = ns.substring(with: r)
            if kind == "path" && !text.contains(where: { $0.isLetter || $0.isNumber }) { continue }
            guard let range = Range(r, in: s),
                  let rect = try? cand.boundingBox(for: range)?.boundingBox else { continue }
            taken.append(r)
            let (x, y, w, h) = box(rect)
            matches.append(Match(text: text, kind: kind, x: x, y: y, w: w, h: h))
        }
    }
}

let out = Output(width: image.width, height: image.height, matches: matches, lines: withLines ? lines : nil)
FileHandle.standardOutput.write(try JSONEncoder().encode(out))
