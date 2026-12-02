// Windows PowerShell 5.1 also compiles this source using its C# 5 compiler.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
#if NET8_0_OR_GREATER
using System.Diagnostics.CodeAnalysis;
#endif
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace DreamSkin.Security
{
    // Keep each directory component open without write/delete sharing. A
    // pathname below these handles cannot be redirected by a rename or a
    // reparse-point update while the operation is in progress.
    public sealed class ManagedThemeDirectory : IDisposable
    {
        private const uint ReadAttributes = 0x80, Delete = 0x10000;
        private const uint OpenReparsePoint = 0x200000, BackupSemantics = 0x02000000;
        private readonly List<SafeFileHandle> held = new List<SafeFileHandle>();

        [StructLayout(LayoutKind.Sequential)]
        private struct HandleInfo
        {
            public FileAttributes Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
            public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFile(string name, uint access, FileShare share,
            IntPtr security, uint disposition, uint flags, IntPtr template);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out HandleInfo information);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, IntPtr data, uint length);

        [StructLayout(LayoutKind.Sequential)]
        private struct IoStatusBlock
        {
            public IntPtr Status;
            public UIntPtr Information;
        }

        [DllImport("ntdll.dll")]
        private static extern int NtSetInformationFile(SafeFileHandle file, out IoStatusBlock status,
            IntPtr information, uint length, int informationClass);

        [DllImport("ntdll.dll")]
        private static extern uint RtlNtStatusToDosError(int status);

        private static string Extended(string path)
        {
            if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) return path;
            return path.StartsWith(@"\\", StringComparison.Ordinal)
                ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
        }

        private static SafeFileHandle Open(string path, bool deletable, out HandleInfo info, uint extraAccess = 0)
        {
            var handle = CreateFile(Extended(path), extraAccess | ReadAttributes | (deletable ? Delete : 0),
                FileShare.Read, IntPtr.Zero, 3, BackupSemantics | OpenReparsePoint, IntPtr.Zero);
            try
            {
                if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("Managed theme path contains a reparse point.");
                return handle;
            }
            catch { handle.Dispose(); throw; }
        }

        private static string ParentPath(string path)
        {
            var parent = Path.GetDirectoryName(path);
            if (parent == null) throw new IOException("Expected an entry below the volume root.");
            return parent;
        }

#if NET8_0_OR_GREATER
        [return: MaybeNull]
#endif
        public static byte[] ReadBoundedFile(string path, int maximumBytes)
        {
            string full = Path.GetFullPath(path);
            try
            {
                using (Pin(ParentPath(full), false))
                {
                    HandleInfo info;
                    const uint genericRead = 0x80000000;
                    using (var handle = Open(full, false, out info, genericRead))
                    {
                        if ((info.Attributes & (FileAttributes.Directory | FileAttributes.Device)) != 0 ||
                            info.Links != 1 || info.SizeHigh != 0 || info.SizeLow == 0 || info.SizeLow > maximumBytes)
                            throw new IOException("Invalid runtime state file.");
                        using (var stream = new FileStream(handle, FileAccess.Read))
                        {
                            var bytes = new byte[info.SizeLow];
                            int offset = 0;
                            while (offset < bytes.Length)
                            {
                                int count = stream.Read(bytes, offset, bytes.Length - offset);
                                if (count == 0) throw new EndOfStreamException();
                                offset += count;
                            }
                            if (stream.ReadByte() != -1) throw new IOException("Runtime state changed during read.");
                            return bytes;
                        }
                    }
                }
            }
            catch (Win32Exception error)
            {
                if (error.NativeErrorCode == 2 || error.NativeErrorCode == 3) return null;
                throw;
            }
        }

        private static string FileId(HandleInfo info)
        {
            return String.Format("{0:x8}:{1:x8}{2:x8}", info.Volume, info.IndexHigh, info.IndexLow);
        }

        private ManagedThemeDirectory()
        {
            Identity = String.Empty;
        }

        public string Identity { get; private set; }

        public static ManagedThemeDirectory Pin(string path, bool create)
        {
            var lease = new ManagedThemeDirectory();
            try
            {
                var chain = new Stack<DirectoryInfo>();
                var directory = new DirectoryInfo(Path.GetFullPath(path));
                while (true)
                {
                    chain.Push(directory);
                    var parent = directory.Parent;
                    if (parent == null) break;
                    directory = parent;
                }
                while (chain.Count != 0)
                {
                    string component = chain.Pop().FullName;
                    if (create && !Directory.Exists(component)) Directory.CreateDirectory(component);
                    HandleInfo info;
                    // FILE_LIST_DIRECTORY participates in Win32 share-access checks.
                    var handle = Open(component, false, out info, 1);
                    lease.held.Add(handle);
                    lease.Identity = FileId(info);
                    if ((info.Attributes & FileAttributes.Directory) == 0) throw new IOException("Expected a directory.");
                }
                return lease;
            }
            catch { lease.Dispose(); throw; }
        }

        public static void RemoveTree(string path, string expectedIdentity)
        {
            var full = Path.GetFullPath(path);
            using (Pin(ParentPath(full), false))
                RemoveEntry(full, true, 0, expectedIdentity);
        }

        private static void RemoveEntry(string path, bool requireDirectory, int depth, string expectedIdentity)
        {
            HandleInfo info;
            using (var handle = Open(path, true, out info))
            {
                CheckIdentity(info, expectedIdentity);
                if ((info.Attributes & FileAttributes.Directory) != 0)
                {
                    if (depth > 128) throw new IOException("Theme cleanup exceeds the directory nesting limit.");
                    foreach (var child in Directory.GetFileSystemEntries(Extended(path)))
                        RemoveEntry(child, false, depth + 1, String.Empty);
                }
                else if (requireDirectory) throw new IOException("Expected a managed directory.");
                MarkForDeletion(handle);
            }
        }

        private static void MarkForDeletion(SafeFileHandle handle)
        {
            var data = Marshal.AllocHGlobal(1);
            try
            {
                Marshal.WriteByte(data, 1);
                if (!SetFileInformationByHandle(handle, 4, data, 1))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            finally { Marshal.FreeHGlobal(data); }
        }

        public static void RemoveFile(string path)
        {
            var full = Path.GetFullPath(path);
            using (Pin(ParentPath(full), false))
            {
                try
                {
                    HandleInfo info;
                    using (var handle = Open(full, true, out info))
                    {
                        if ((info.Attributes & FileAttributes.Directory) != 0) throw new IOException("Expected a file.");
                        MarkForDeletion(handle);
                    }
                }
                catch (Win32Exception e) { if (e.NativeErrorCode != 2) throw; }
            }
        }

        public static void WriteAtomic(string destination, byte[] bytes)
        {
            string full = Path.GetFullPath(destination);
            string parent = ParentPath(full);
            using (Pin(parent, false))
            {
                string temporary = Path.Combine(parent, ".theme-write-" + Guid.NewGuid().ToString("N"));
                const uint genericWrite = 0x40000000;
                using (var handle = CreateFile(Extended(temporary), genericWrite | Delete, FileShare.None,
                    IntPtr.Zero, 1, OpenReparsePoint, IntPtr.Zero))
                {
                    if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
                    using (var stream = new FileStream(handle, FileAccess.Write))
                    {
                        try
                        {
                            stream.Write(bytes, 0, bytes.Length);
                            stream.Flush(true);
                            RenameHandle(handle, Path.GetFileName(full), true);
                        }
                        catch { MarkForDeletion(handle); throw; }
                    }
                }
            }
        }

        // Rename the opened object itself, including the selection that was
        // validated before handoff to the system Recycle Bin.
        public static void Move(string source, string destination,
#if NET8_0_OR_GREATER
            [AllowNull]
#endif
            Action validate = null)
        {
            MoveSibling(source, destination, validate, true, String.Empty);
        }

        public static void MoveValidatedDirectory(string source, string destination, string expectedIdentity)
        {
            if (String.IsNullOrEmpty(expectedIdentity)) throw new IOException("Missing staged directory identity.");
            MoveSibling(source, destination, null, true, expectedIdentity);
        }

        private static void CheckIdentity(HandleInfo info, string expectedIdentity)
        {
            if (!String.IsNullOrEmpty(expectedIdentity) && FileId(info) != expectedIdentity)
                throw new IOException("Staged theme directory changed.");
        }

        public static void MoveFile(string source, string destination)
        {
            MoveSibling(source, destination, null, false, String.Empty);
        }

        private static void MoveSibling(string source, string destination,
#if NET8_0_OR_GREATER
            [AllowNull]
#endif
            Action validate, bool directory, string expectedIdentity)
        {
            var from = Path.GetFullPath(source);
            var to = Path.GetFullPath(destination);
            if (!String.Equals(ParentPath(from), ParentPath(to), StringComparison.OrdinalIgnoreCase))
                throw new IOException("Theme directory renames require the same pinned parent.");
            using (Pin(ParentPath(from), false))
            {
                HandleInfo info;
                using (var handle = Open(from, true, out info))
                {
                    if (directory != ((info.Attributes & FileAttributes.Directory) != 0)) throw new IOException("Theme entry type changed.");
                    CheckIdentity(info, expectedIdentity);
                    if (validate != null) validate();
                    RenameHandle(handle, Path.GetFileName(to), false);
                }
            }
        }

        private static void RenameHandle(SafeFileHandle handle, string destination, bool replace)
        {
            int rootOffset = IntPtr.Size;
            int lengthOffset = rootOffset + IntPtr.Size;
            int nameOffset = lengthOffset + sizeof(int);
            byte[] name = System.Text.Encoding.Unicode.GetBytes(destination);
            int length = nameOffset + name.Length;
            var data = Marshal.AllocHGlobal(length);
            try
            {
                for (int i = 0; i < nameOffset; i++) Marshal.WriteByte(data, i, 0);
                Marshal.WriteByte(data, replace ? (byte)1 : (byte)0);
                Marshal.WriteInt32(data, lengthOffset, name.Length);
                Marshal.Copy(name, 0, IntPtr.Add(data, nameOffset), name.Length);
                // Pass a single counted filename straight to the filesystem. The
                // Win32 wrapper expands DOS names, which reopens the destination
                // parent and conflicts with the directory's write-sharing guard.
                const int fileRenameInformation = 10;
                IoStatusBlock result;
                int status = NtSetInformationFile(handle, out result, data, (uint)length, fileRenameInformation);
                if (status < 0) throw new Win32Exception((int)RtlNtStatusToDosError(status));
            }
            finally { Marshal.FreeHGlobal(data); }
        }

        public void Dispose()
        {
            for (int i = held.Count - 1; i >= 0; --i) held[i].Dispose();
            held.Clear();
        }
    }
}
