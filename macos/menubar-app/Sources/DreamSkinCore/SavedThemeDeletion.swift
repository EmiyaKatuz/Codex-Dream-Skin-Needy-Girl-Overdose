import Foundation
import Darwin

public enum SavedThemeDeletionError: Error {
  case invalidTheme, activeTheme, busy
}

private final class ThemeDirectory {
  let fd: Int32

  init(_ name: String, parent: Int32 = AT_FDCWD) throws {
    fd = openat(parent, name, O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
  }

  deinit { close(fd) }

  static func openRoot(_ url: URL) throws -> ThemeDirectory {
    var directory = try ThemeDirectory("/")
    guard url.isFileURL, url.pathComponents.first == "/" else { throw SavedThemeDeletionError.invalidTheme }
    var parts = url.pathComponents.dropFirst()
    // macOS exposes its system temporary folders through these two aliases.
    if parts.first == "var" || parts.first == "tmp" {
      directory = try ThemeDirectory("private", parent: directory.fd)
    }
    while let part = parts.popFirst() {
      guard part != ".", part != ".." else { throw SavedThemeDeletionError.invalidTheme }
      directory = try ThemeDirectory(part, parent: directory.fd)
    }
    return directory
  }

  func child(_ name: String) throws -> ThemeDirectory { try ThemeDirectory(name, parent: fd) }

  func makeChild(_ name: String) throws -> ThemeDirectory {
    guard mkdirat(fd, name, 0o700) == 0 else {
      if errno == EEXIST { throw SavedThemeDeletionError.busy }
      throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
    return try child(name)
  }

  func contains(_ name: String, directory: ThemeDirectory) -> Bool {
    var entry = stat(), pinned = stat()
    return fstatat(fd, name, &entry, AT_SYMLINK_NOFOLLOW) == 0 && fstat(directory.fd, &pinned) == 0
      && entry.st_dev == pinned.st_dev && entry.st_ino == pinned.st_ino
  }

  func removeEmpty(_ name: String, directory: ThemeDirectory) {
    if contains(name, directory: directory) { _ = unlinkat(fd, name, AT_REMOVEDIR) }
  }

  func writeNew(_ name: String, _ data: Data) throws {
    let file = openat(fd, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard file >= 0 else { throw SavedThemeDeletionError.invalidTheme }
    let handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
    try handle.write(contentsOf: data)
  }

  func readObject(_ name: String, limit: Int = 1_048_576, optional: Bool = false) throws -> [String: Any]? {
    let file = openat(fd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    if optional && file < 0 && errno == ENOENT { return nil }
    guard file >= 0 else { throw SavedThemeDeletionError.invalidTheme }
    let handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
    var info = stat()
    guard fstat(file, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size <= limit else {
      throw SavedThemeDeletionError.invalidTheme
    }
    let data = try handle.read(upToCount: limit + 1) ?? Data()
    guard data.count <= limit, let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw SavedThemeDeletionError.invalidTheme
    }
    return object
  }

  // Cocoa's Trash API takes a URL. The volume/file-ID path addresses the
  // pinned directory even when its ancestors are renamed.
  func url() throws -> URL {
    var info = stat(), resolved = stat()
    guard fstat(fd, &info) == 0 else { throw SavedThemeDeletionError.invalidTheme }
    let url = URL(fileURLWithPath: "/.vol/\(UInt32(bitPattern: info.st_dev))/\(info.st_ino)", isDirectory: true)
    guard stat(url.path, &resolved) == 0, info.st_dev == resolved.st_dev, info.st_ino == resolved.st_ino else {
      throw SavedThemeDeletionError.invalidTheme
    }
    return url
  }
}

public enum SavedThemeDeletion {
  public static func moveToTrash(id: String, stateRoot: URL, recycle: (URL) throws -> Void) throws {
    guard id.range(of: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$"#, options: .regularExpression) != nil else {
      throw SavedThemeDeletionError.invalidTheme
    }
    let root = try ThemeDirectory.openRoot(stateRoot)
    let lock = try root.makeChild(".theme-switch.lock")
    defer {
      _ = unlinkat(lock.fd, "owner", 0)
      _ = unlinkat(lock.fd, "token", 0)
      root.removeEmpty(".theme-switch.lock", directory: lock)
    }
    try lock.writeNew("owner", Data("\(ProcessInfo.processInfo.processIdentifier)\n".utf8))
    try lock.writeNew("token", Data(UUID().uuidString.utf8))
    let library = try root.child("themes")
    let importLock = try library.makeChild(".theme-import.lock")
    defer {
      _ = unlinkat(importLock.fd, "owner.json", 0)
      library.removeEmpty(".theme-import.lock", directory: importLock)
    }
    let owner: [String: Any] = [
      "pid": ProcessInfo.processInfo.processIdentifier,
      "token": UUID().uuidString.lowercased(),
      "createdAt": ISO8601DateFormatter().string(from: Date())
    ]
    try importLock.writeNew("owner.json", JSONSerialization.data(withJSONObject: owner))
    guard try !FileManager.default.contentsOfDirectory(atPath: library.url().path)
      .contains(where: { $0.hasPrefix(".theme-replace-") }) else { throw SavedThemeDeletionError.busy }

    let candidate = try library.child(id)
    guard let selectedID = try candidate.readObject("theme.json")?["id"] as? String, !selectedID.isEmpty else {
      throw SavedThemeDeletionError.invalidTheme
    }
    let active: ThemeDirectory?
    do { active = try root.child("theme") }
    catch let error as POSIXError where error.code == .ENOENT { active = nil }
    if let object = try active?.readObject("theme.json", optional: true) {
      guard let activeID = object["id"] as? String, !activeID.isEmpty else { throw SavedThemeDeletionError.invalidTheme }
      if matches(activeID, id) || matches(activeID, selectedID) { throw SavedThemeDeletionError.activeTheme }
    }
    if let stateID = try root.readObject("state.json", limit: 65_536, optional: true)?["themeId"] as? String,
       matches(stateID, id) || matches(stateID, selectedID) { throw SavedThemeDeletionError.activeTheme }

    // Isolate the exact selection before the path-based system Trash call.
    // A collision during rollback preserves both directories for recovery.
    // Use a valid library name so Finder's Put Back restores a usable theme.
    let stagingName = String(id.prefix(47)) + "-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    guard renameatx_np(library.fd, id, library.fd, stagingName, UInt32(RENAME_EXCL)) == 0 else {
      throw SavedThemeDeletionError.invalidTheme
    }
    do {
      guard library.contains(stagingName, directory: candidate) else { throw SavedThemeDeletionError.invalidTheme }
      try recycle(library.url().appendingPathComponent(stagingName, isDirectory: true))
    } catch {
      _ = renameatx_np(library.fd, stagingName, library.fd, id, UInt32(RENAME_EXCL))
      throw error
    }
  }

  private static func matches(_ left: String, _ right: String) -> Bool {
    let aliases = ["preset-gothic-void-crusade", "gothic-void-crusade"]
    let a = left.lowercased(), b = right.lowercased()
    return a == b || (aliases.contains(a) && aliases.contains(b))
  }
}
