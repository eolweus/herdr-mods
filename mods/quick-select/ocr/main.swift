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
    let cut: Bool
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

struct Request: Codable {
    let image: String
    let patterns: [[String]]
    let lines: Bool?
}

struct Failure: Error { let message: String }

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

var compiled: [String: [(String, NSRegularExpression)]] = [:]

func regexes(_ patterns: [[String]]) throws -> [(String, NSRegularExpression)] {
    let key = patterns.map { $0.joined(separator: "\u{0}") }.joined(separator: "\u{1}")
    if let hit = compiled[key] { return hit }
    var out: [(String, NSRegularExpression)] = []
    for pair in patterns where pair.count == 2 {
        guard let re = try? NSRegularExpression(pattern: pair[1]) else { throw Failure(message: "bad pattern \(pair[0])") }
        out.append((pair[0], re))
    }
    compiled[key] = out
    return out
}

struct VisionFailure: Error { let message: String }

// Two processes compiling the model into a cold cache at once (first run after a macOS update) both fail.
func locked(_ body: () throws -> Void) rethrows {
    let fd = open((Bundle.main.executablePath ?? CommandLine.arguments[0]) + ".lock", O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    if fd >= 0 { flock(fd, LOCK_EX) }
    defer { if fd >= 0 { close(fd) } }
    try body()
}

func recognize(_ req: Request) throws -> Data {
    let res = try regexes(req.patterns)
    guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: req.image) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(src, 0, nil) else { throw Failure(message: "cannot read \(req.image)") }
    let W = Double(image.width), H = Double(image.height)
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    request.minimumTextHeight = 0
    do {
        try locked { try VNImageRequestHandler(cgImage: image, options: [:]).perform([request]) }
    } catch { throw VisionFailure(message: "\(error)") }

    func box(_ r: CGRect) -> (Double, Double, Double, Double) {
        (Double(r.minX) * W, (1 - Double(r.maxY)) * H, Double(r.width) * W, Double(r.height) * H)
    }

    var matches: [Match] = []
    var lines: [Line] = []
    for obs in request.results ?? [] {
        guard let cand = obs.topCandidates(1).first else { continue }
        let s = cand.string
        if req.lines == true {
            let (x, y, w, h) = box(obs.boundingBox)
            lines.append(Line(text: s, x: x, y: y, w: w, h: h))
        }
        let ns = s as NSString
        var taken: [NSRange] = []
        for (kind, re) in res {
            for m in re.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
                let r = trimmed(s, m.range, kind: kind)
                if r.length < 2 || taken.contains(where: { NSIntersectionRange($0, r).length > 0 }) { continue }
                let text = ns.substring(with: r)
                if kind == "path" && !text.contains(where: { $0.isLetter }) { continue }
                guard let range = Range(r, in: s),
                      let rect = try? cand.boundingBox(for: range)?.boundingBox else { continue }
                taken.append(r)
                let (x, y, w, h) = box(rect)
                let rest = ns.substring(from: r.location + r.length)
                let cut = rest.hasPrefix("..") || rest.hasPrefix("\u{2026}")
                matches.append(Match(text: text, kind: kind, x: x, y: y, w: w, h: h, cut: cut))
            }
        }
    }
    return try JSONEncoder().encode(Output(width: image.width, height: image.height, matches: matches, lines: req.lines == true ? lines : nil))
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write("\(message)\n".data(using: .utf8)!)
    exit(1)
}

// Keeps Vision loaded between requests. macOS evicts an idle model, so the last image is re-read every few minutes to keep it resident.
func serve(_ path: String, warm: Int32) -> Never {
    unlink(path)
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { fail("socket path too long") }
    withUnsafeMutableBytes(of: &addr.sun_path) { buf in
        for (i, b) in bytes.enumerated() { buf[i] = b }
        buf[bytes.count] = 0
    }
    let bound = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    guard bound == 0, listen(fd, 8) == 0 else { fail("cannot listen on \(path)") }
    chmod(path, 0o600)
    var last: Request?
    while true {
        var p = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        if poll(&p, 1, warm * 1000) == 0 {
            if !FileManager.default.fileExists(atPath: path) { exit(0) }
            if let r = last {
                do { _ = try recognize(r) } catch is VisionFailure { unlink(path); exit(1) } catch {}
            }
            continue
        }
        let c = accept(fd, nil, nil)
        if c < 0 { continue }
        var data = Data()
        var buf = [UInt8](repeating: 0, count: 65536)
        while !data.contains(0x0A) {
            let n = read(c, &buf, buf.count)
            if n <= 0 { break }
            data.append(buf, count: n)
        }
        let reply: Data
        var broken = false
        do {
            let line = data.prefix(while: { $0 != 0x0A })
            let req = try JSONDecoder().decode(Request.self, from: line)
            last = req
            reply = try recognize(req)
        } catch let e as Failure {
            reply = (try? JSONEncoder().encode(["error": e.message])) ?? Data()
        } catch let e as VisionFailure {
            // A process whose model failed to load keeps failing; the next read starts a new server.
            broken = true
            unlink(path)
            reply = (try? JSONEncoder().encode(["error": e.message])) ?? Data()
        } catch {
            reply = (try? JSONEncoder().encode(["error": "\(error)"])) ?? Data()
        }
        reply.withUnsafeBytes { p in
            var off = 0
            while off < p.count {
                let n = write(c, p.baseAddress! + off, p.count - off)
                if n <= 0 { break }
                off += n
            }
        }
        close(c)
        if broken { exit(1) }
    }
}

let args = CommandLine.arguments
if args.count >= 3 && args[1] == "--serve" {
    serve(args[2], warm: Int32(args.count >= 4 ? Int(args[3]) ?? 240 : 240))
}
guard args.count >= 2 else {
    fail("usage: quick-select-ocr <image.png> [--patterns <json [[kind, regex]]>] [--lines]\n       quick-select-ocr --request <json>\n       quick-select-ocr --serve <socket> [warm-up seconds]")
}
if let i = args.firstIndex(of: "--request"), i + 1 < args.count {
    do {
        FileHandle.standardOutput.write(try recognize(try JSONDecoder().decode(Request.self, from: Data(args[i + 1].utf8))))
        exit(0)
    } catch let e as Failure { fail(e.message) } catch { fail("\(error)") }
}
var patterns: [[String]] = []
if let i = args.firstIndex(of: "--patterns"), i + 1 < args.count {
    guard let list = try? JSONSerialization.jsonObject(with: Data(args[i + 1].utf8)) as? [[String]] else { fail("bad --patterns") }
    patterns = list
}
do {
    FileHandle.standardOutput.write(try recognize(Request(image: args[1], patterns: patterns, lines: args.contains("--lines"))))
} catch let e as Failure { fail(e.message) } catch { fail("\(error)") }
