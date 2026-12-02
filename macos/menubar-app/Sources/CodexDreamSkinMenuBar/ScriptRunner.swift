import Foundation
import Security
import CryptoKit
import Darwin
import DreamSkinCore

struct ScriptResult {
  let exitCode: Int32
  let output: String

  var succeeded: Bool { exitCode == 0 }
}

struct BundledEngineScript {
  let url: URL

  init?(named name: String) {
    guard !name.contains("/"), name.hasSuffix(".sh"),
          let resources = Bundle.main.resourceURL else { return nil }
    let script = resources.resolvingSymlinksInPath()
      .appendingPathComponent("engine/scripts", isDirectory: true)
      .appendingPathComponent(name)
    guard script.resolvingSymlinksInPath().path == script.path,
          let values = try? script.resourceValues(forKeys: [.isRegularFileKey]),
          values.isRegularFile == true else { return nil }
    url = script
  }

  // Check the resource seal of the running app, including the scripts and the
  // sibling helpers they load. The packaged app uses an ad-hoc signature.
  func verifiedSource() throws -> String {
    var running: SecCode?
    var disk: SecStaticCode?
    let flags = SecCSFlags(rawValue: 0)
    guard SecCodeCopySelf(flags, &running) == errSecSuccess, let running,
          SecCodeCheckValidity(running, flags, nil) == errSecSuccess,
          SecCodeCopyStaticCode(running, flags, &disk) == errSecSuccess, let disk else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(errSecCSUnsigned))
    }
    let status = SecStaticCodeCheckValidity(disk, flags, nil)
    guard status == errSecSuccess else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
    var information: CFDictionary?
    guard SecCodeCopySigningInformation(disk, flags, &information) == errSecSuccess,
          let info = information as? [String: Any],
          let plist = info[kSecCodeInfoPList as String] as? [String: Any],
          let manifest = plist["DreamSkinScriptSHA256"] as? [String: String],
          let expected = manifest[url.lastPathComponent] else {
      throw CocoaError(.fileReadCorruptFile)
    }

    let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? handle.close() }
    var metadata = stat()
    let maximumBytes = 64 * 1024
    guard fstat(fd, &metadata) == 0, (metadata.st_mode & S_IFMT) == S_IFREG,
          metadata.st_size > 0, metadata.st_size <= maximumBytes,
          let bytes = try handle.read(upToCount: maximumBytes + 1),
          bytes.count == metadata.st_size,
          SHA256.hash(data: bytes).map({ String(format: "%02x", $0) }).joined() == expected,
          let source = String(data: bytes, encoding: .utf8) else {
      throw CocoaError(.fileReadCorruptFile)
    }
    return source
  }
}

enum ScriptRunner {
  static func run(
    script: BundledEngineScript,
    arguments: [String] = [],
    completion: @escaping (ScriptResult) -> Void
  ) {
    DispatchQueue.global(qos: .userInitiated).async {
      let process = Process()
      let pipe = Pipe()
      process.executableURL = URL(fileURLWithPath: "/bin/bash")
      process.currentDirectoryURL = script.url.deletingLastPathComponent()
      var environment = ProcessInfo.processInfo.environment
      environment.removeValue(forKey: "BASH_ENV")
      environment.removeValue(forKey: "ENV")
      environment["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin"
      environment["LC_ALL"] = "en_US.UTF-8"
      environment["DREAMSKIN_LANG"] = DreamSkinLanguage.stored().environmentValue
      process.environment = environment
      process.standardOutput = pipe
      process.standardError = pipe

      let result: ScriptResult
      do {
        // Bash receives the verified bytes directly. $0 identifies the bundled
        // script so its relative helper and asset paths retain their meaning.
        process.arguments = ["-c", try script.verifiedSource(), script.url.path] + arguments
        try process.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        result = ScriptResult(
          exitCode: process.terminationStatus,
          output: String(decoding: data, as: UTF8.self)
        )
      } catch {
        result = ScriptResult(exitCode: 127, output: error.localizedDescription)
      }
      DispatchQueue.main.async {
        completion(result)
      }
    }
  }
}
