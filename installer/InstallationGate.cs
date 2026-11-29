using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

internal static class InstallationGate {
    internal const string FileName = ".fn-explorer-installation-gate";
    private const uint GenericRead = 0x80000000;
    private const uint ShareRead = 0x00000001;
    private const uint OpenAlways = 4;
    private const uint OpenReparsePoint = 0x00200000;
    private const int SharingViolation = 32;

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation {
        internal FileAttributes Attributes;
        internal System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
        internal System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
        internal System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
        internal uint VolumeSerialNumber;
        internal uint FileSizeHigh;
        internal uint FileSizeLow;
        internal uint NumberOfLinks;
        internal uint FileIndexHigh;
        internal uint FileIndexLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint sharing, IntPtr security,
        uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation information);

    internal static SafeFileHandle AcquireForLaunch(string basis) {
        return Acquire(basis, false, false);
    }

    internal static SafeFileHandle AcquireForSetup(string basis, bool allowNewDirectory) {
        return Acquire(basis, true, allowNewDirectory);
    }

    private static void AssertDirectoryChain(string basis, bool allowMissing) {
        for (string current = basis; current != null; current = Path.GetDirectoryName(current)) {
            FileAttributes attributes;
            try { attributes = File.GetAttributes(current); }
            catch (FileNotFoundException) { if (allowMissing) continue; throw; }
            catch (DirectoryNotFoundException) { if (allowMissing) continue; throw; }
            if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != FileAttributes.Directory)
                throw new IOException("Das Installationsziel enthält einen verknüpften oder ungültigen Ordner.");
        }
    }

    private static SafeFileHandle Acquire(string basis, bool exclusive, bool allowNewDirectory) {
        if (String.IsNullOrEmpty(basis) || basis.Length < 4 || !Char.IsLetter(basis[0]) || basis[1] != ':' || basis[2] != '\\'
            || basis.Substring(3).Contains(":") || !String.Equals(basis, Path.GetFullPath(basis), StringComparison.OrdinalIgnoreCase))
            throw new IOException("Die Installationssperre benötigt einen eindeutigen lokalen Windows-Ordner.");
        AssertDirectoryChain(basis, allowNewDirectory);
        if (allowNewDirectory) Directory.CreateDirectory(basis);
        AssertDirectoryChain(basis, false);
        if (exclusive && !File.Exists(Path.Combine(basis, "installation.json"))) {
            if (!allowNewDirectory) throw new IOException("Keine gebundene Arten-Explorer-Installation vorhanden.");
            foreach (string entry in Directory.EnumerateFileSystemEntries(basis)) {
                if (!String.Equals(Path.GetFileName(entry), FileName, StringComparison.OrdinalIgnoreCase))
                    throw new IOException("Der Zielordner enthält bereits Dateien. Bitte einen neuen leeren Ordner wählen.");
            }
        }

        string gate = Path.Combine(basis, FileName);
        // Windows holds the lease on the file handle itself. Leaving the empty file in place
        // prevents different processes from acquiring leases on different file objects.
        SafeFileHandle handle = CreateFileW(gate, GenericRead, exclusive ? 0 : ShareRead, IntPtr.Zero,
            OpenAlways, OpenReparsePoint, IntPtr.Zero);
        if (handle.IsInvalid) {
            int code = Marshal.GetLastWin32Error();
            handle.Dispose();
            if (code == SharingViolation) throw new IOException(exclusive
                ? "Bitte den Arten-Explorer und eine laufende Einrichtung für diese Installation zuerst schließen."
                : "Die Einrichtung dieser Installation läuft gerade. Bitte warte auf ihren Abschluss.");
            throw new Win32Exception(code, "Die Installationssperre konnte nicht sicher geöffnet werden.");
        }
        try {
            FileInformation information;
            if (!GetFileInformationByHandle(handle, out information))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Die Installationssperre konnte nicht geprüft werden.");
            if ((information.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0
                || information.NumberOfLinks != 1 || information.FileSizeHigh != 0 || information.FileSizeLow != 0)
                throw new IOException("Das Installationsziel enthält eine ungültige Datei für die Installationssperre.");
            return handle;
        } catch {
            handle.Dispose();
            throw;
        }
    }
}
