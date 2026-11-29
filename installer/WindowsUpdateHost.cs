using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

static class WindowsUpdateHost {
    const uint ReadAttributes = 0x80, GenericRead = 0x80000000, ShareRead = 1;
    const uint OpenExisting = 3, BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000;
    const uint DirectoryFlag = 0x10, ReparsePointFlag = 0x400;
    const uint QueryProcess = 0x1000, Synchronize = 0x00100000, WaitObject = 0, WaitTimeout = 258;
    const int InputLimit = 16384, ControlTimeoutMs = 30000, ExitTimeoutMs = 60000;
    const long MaxSetupBytes = 4L * 1024 * 1024 * 1024, MaxReceiptBytes = 8 * 1024 * 1024;
    static readonly Regex Sha256 = new Regex(@"\A[0-9a-f]{64}\z", RegexOptions.CultureInvariant);

    [StructLayout(LayoutKind.Sequential)]
    struct FileInformation {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime, LastAccessTime, LastWriteTime;
        public uint VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition,
        uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation information);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern SafeWaitHandle OpenProcess(uint access, bool inheritHandle, int pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(SafeWaitHandle process, uint flags, StringBuilder path, ref int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessTimes(SafeWaitHandle process, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(SafeWaitHandle process, uint milliseconds);

    static bool SamePath(string left, string right) {
        return String.Equals(left, right, StringComparison.OrdinalIgnoreCase);
    }

    static string LocalPath(string value) {
        if (value == null || !Regex.IsMatch(value, @"\A[A-Za-z]:\\[^/:\x00-\x1f<>""|?*]+\z") || !SamePath(value, Path.GetFullPath(value)))
            throw new InvalidDataException("Der Updatepfad muss ein eindeutiger lokaler Windows-Pfad sein.");
        foreach (string part in value.Substring(3).Split('\\')) {
            if (part.Length == 0 || part.EndsWith(".", StringComparison.Ordinal) || part.EndsWith(" ", StringComparison.Ordinal)
                || Regex.IsMatch(part, @"\A(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|\z)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
                throw new InvalidDataException("Der Updatepfad enthält keinen regulären Windows-Namen.");
        }
        return value;
    }

    static bool IsWithin(string root, string target) {
        return target.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase);
    }

    static SafeFileHandle OpenOrdinary(string path, bool directory) {
        var file = CreateFile(path, directory ? ReadAttributes : GenericRead, ShareRead, IntPtr.Zero, OpenExisting,
            OpenReparsePoint | (directory ? BackupSemantics : 0), IntPtr.Zero);
        try {
            if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            FileInformation information;
            if (!GetFileInformationByHandle(file, out information)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if ((information.Attributes & ReparsePointFlag) != 0 || ((information.Attributes & DirectoryFlag) != 0) != directory
                || (!directory && information.NumberOfLinks != 1)) throw new InvalidDataException("Verknüpfter Updatepfad wurde abgewiesen.");
            var actual = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandle(file, actual, (uint)actual.Capacity, 0);
            if (length == 0 || length >= actual.Capacity || !SamePath(actual.ToString(), @"\\?\" + path))
                throw new InvalidDataException("Der geöffnete Updatepfad stimmt nicht mit dem geprüften Ziel überein.");
            return file;
        } catch { file.Dispose(); throw; }
    }

    sealed class ProtectedDirectories : IDisposable {
        readonly Dictionary<string, SafeFileHandle> handles = new Dictionary<string, SafeFileHandle>(StringComparer.OrdinalIgnoreCase);

        public void Hold(string directory) {
            if (handles.ContainsKey(directory)) return;
            string parent = Path.GetDirectoryName(directory);
            if (parent != null) Hold(parent);
            handles.Add(directory, OpenOrdinary(directory, true));
        }

        public FileStream OpenFile(string path) {
            Hold(Path.GetDirectoryName(path));
            SafeFileHandle handle = OpenOrdinary(path, false);
            try { return new FileStream(handle, FileAccess.Read, 1024 * 1024, false); }
            catch { handle.Dispose(); throw; }
        }

        public void Dispose() {
            foreach (var handle in handles.Values) handle.Dispose();
        }
    }

    static string Fingerprint(FileStream file) {
        using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "").ToLowerInvariant();
    }

    static bool Exited(SafeWaitHandle process) {
        uint status = WaitForSingleObject(process, 0);
        if (status == WaitObject) return true;
        if (status == WaitTimeout) return false;
        throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    static SafeWaitHandle BindProcess(int pid, string expectedImage, long? expectedStartTicks) {
        var handle = OpenProcess(QueryProcess | Synchronize, false, pid);
        try {
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            var image = new StringBuilder(32768);
            int length = image.Capacity;
            if (Exited(handle) || !QueryFullProcessImageName(handle, 0, image, ref length) || !SamePath(image.ToString(), expectedImage))
                throw new InvalidDataException("Der bisherige Explorer-Prozess wurde nicht eindeutig bestätigt.");
            if (expectedStartTicks.HasValue) {
                long creation, exit, kernel, user;
                if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)
                    || DateTime.FromFileTimeUtc(creation).Ticks != expectedStartTicks.Value)
                    throw new InvalidDataException("Der bisherige Explorer-Starter hat einen anderen Startzeitpunkt.");
            }
            return handle;
        } catch { handle.Dispose(); throw; }
    }

    static string ReadLine(TextReader input, int limit) {
        var value = new StringBuilder();
        for (;;) {
            int next = input.Read();
            if (next == -1) {
                if (value.Length != 0) throw new InvalidDataException("Unvollständiger Setup-Steuerbefehl.");
                return null;
            }
            if (next == '\n') {
                if (value.Length > 0 && value[value.Length - 1] == '\r') value.Length--;
                return value.ToString();
            }
            if (value.Length == limit) throw new InvalidDataException("Die lokale Setup-Anfrage ist zu groß.");
            value.Append((char)next);
        }
    }

    static string AwaitLine(TextReader input, int limit) {
        var pending = Task.Factory.StartNew(() => ReadLine(input, limit));
        if (!pending.Wait(ControlTimeoutMs)) throw new TimeoutException("Keine vollständige Antwort des Explorers erhalten.");
        return pending.Result;
    }

    static bool? ExplorerExitResult(SafeWaitHandle explorer, SafeWaitHandle launcher, Task<string> control) {
        if (control.IsCompleted) {
            string line = control.Result;
            if (line == "cancel") return false;
            if (line != null) throw new InvalidDataException("Unbekannter Setup-Steuerbefehl.");
        }
        return Exited(explorer) && Exited(launcher) ? (bool?)true : null;
    }

    static bool WaitForExplorer(SafeWaitHandle explorer, SafeWaitHandle launcher, Task<string> control) {
        var clock = Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < 1500) {
            bool? result = ExplorerExitResult(explorer, launcher, control);
            if (result.HasValue) return result.Value;
            Thread.Sleep(40);
        }
        return ShowExplorerExitWait(explorer, launcher, control, clock);
    }

    static bool ShowExplorerExitWait(SafeWaitHandle explorer, SafeWaitHandle launcher, Task<string> control, Stopwatch clock) {
        Application.EnableVisualStyles();
        using (var notice = new Form { Text = "Arten-Explorer schließen", StartPosition = FormStartPosition.CenterScreen,
            ClientSize = new System.Drawing.Size(440, 150), FormBorderStyle = FormBorderStyle.FixedDialog,
            MinimizeBox = false, MaximizeBox = false })
        using (var timer = new System.Windows.Forms.Timer { Interval = 100 }) {
            var text = new Label { Left = 18, Top = 16, Width = 404, Height = 62,
                Text = "Warte darauf, dass der Arten-Explorer geschlossen ist.\n"
                    + "Falls das Fenster „Arten-Explorer“ noch offen ist, schließe es bitte. Die Aktualisierung startet danach automatisch." };
            var progress = new ProgressBar { Left = 18, Top = 82, Width = 404, Height = 12, Style = ProgressBarStyle.Marquee,
                AccessibleName = "Warte auf Arten-Explorer" };
            var cancel = new Button { Text = "Abbrechen", DialogResult = DialogResult.Cancel, Left = 307, Top = 109, Width = 115, Height = 28 };
            notice.Controls.AddRange(new Control[] { text, progress, cancel });
            notice.CancelButton = cancel;
            Exception failure = null;
            timer.Tick += (sender, e) => {
                try {
                    bool? result = ExplorerExitResult(explorer, launcher, control);
                    if (result.HasValue) notice.DialogResult = result.Value ? DialogResult.OK : DialogResult.Cancel;
                    else if (clock.ElapsedMilliseconds >= ExitTimeoutMs) {
                        timer.Stop();
                        MessageBox.Show(notice, "Der Arten-Explorer wurde nicht vollständig beendet. Schließe das Fenster „Arten-Explorer“, falls es noch offen ist. Öffne den Arten-Explorer danach erneut und wähle „Jetzt aktualisieren“.",
                            "Aktualisierung angehalten", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        notice.DialogResult = DialogResult.Cancel;
                    }
                } catch (Exception error) {
                    failure = error;
                    notice.DialogResult = DialogResult.Cancel;
                }
            };
            timer.Start();
            var resultFromNotice = notice.ShowDialog();
            if (failure != null) throw failure;
            return resultFromNotice == DialogResult.OK;
        }
    }

    sealed class Request {
        public readonly int LauncherPid, ExplorerPid;
        public readonly long LauncherStartTicks, Bytes, ReleaseSequence;
        public readonly string StagingRoot, PackagePath, Digest, InstallationDigest;
        public readonly bool OpenAfterInstall;

        public Request(string json) {
            var value = new JavaScriptSerializer { MaxJsonLength = InputLimit, RecursionLimit = 4 }.DeserializeObject(json) as Dictionary<string, object>;
            if (value == null || value.Count != 10) throw new InvalidDataException("Unvollständige lokale Setup-Anfrage.");
            LauncherPid = PositivePid(value["launcherPid"]);
            ExplorerPid = PositivePid(value["explorerPid"]);
            long ticks;
            if (LauncherPid == ExplorerPid || !long.TryParse(value["launcherStartTicks"] as string, NumberStyles.None, CultureInfo.InvariantCulture, out ticks)
                || ticks <= 0 || ticks > DateTime.MaxValue.Ticks || (string)value["launcherStartTicks"] != ticks.ToString(CultureInfo.InvariantCulture))
                throw new InvalidDataException("Ungültige Bindung an den bisherigen Explorer-Starter.");
            LauncherStartTicks = ticks;
            StagingRoot = LocalPath(value["stagingRoot"] as string);
            PackagePath = LocalPath(value["packagePath"] as string);
            if (!IsWithin(StagingRoot, PackagePath) || !SamePath(Path.GetExtension(PackagePath), ".exe"))
                throw new InvalidDataException("Das Setup liegt nicht in seinem geprüften Ablageordner.");
            object bytes = value["bytes"];
            Bytes = bytes is int ? (int)bytes : bytes is long ? (long)bytes : 0L;
            object sequence = value["releaseSequence"];
            ReleaseSequence = sequence is int ? (int)sequence : sequence is long ? (long)sequence : 0L;
            Digest = value["sha256"] as string;
            InstallationDigest = value["expectedInstallationSha256"] as string;
            if (Bytes <= 0 || Bytes > MaxSetupBytes || ReleaseSequence <= 0 || ReleaseSequence > 9007199254740991L
                || Digest == null || InstallationDigest == null || !Sha256.IsMatch(Digest)
                || !Sha256.IsMatch(InstallationDigest) || !(value["openAfterInstall"] is bool))
                throw new InvalidDataException("Ungültige Bindung an das geprüfte Setup-Paket.");
            OpenAfterInstall = (bool)value["openAfterInstall"];
        }

        static int PositivePid(object value) {
            if (!(value is int) || (int)value <= 0) throw new InvalidDataException("Ungültige Prozesskennung.");
            return (int)value;
        }
    }

    static void ConfirmInstallation(FileStream receipt, string expectedDigest) {
        if (receipt.Length <= 0 || receipt.Length > MaxReceiptBytes || Fingerprint(receipt) != expectedDigest)
            throw new InvalidDataException("Die bisherige Installation wurde seit der Updateprüfung geändert.");
    }

    static int Run(Request request, TextReader input, TextWriter output, string hostPath) {
        string program = Path.GetDirectoryName(LocalPath(hostPath));
        if (!SamePath(Path.GetFileName(hostPath), "ArtenExplorerUpdateHost.exe") || !SamePath(Path.GetFileName(program), "program"))
            throw new InvalidDataException("Der Setup-Starter gehört nicht zur laufenden Installation.");
        string basis = LocalPath(Path.GetDirectoryName(program));
        if (IsWithin(basis, request.StagingRoot) || IsWithin(request.StagingRoot, basis) || SamePath(basis, request.StagingRoot))
            throw new InvalidDataException("Setup-Ablage und Installationsordner müssen getrennt sein.");
        string receiptPath = Path.Combine(basis, "installation.json");
        string launcherPath = Path.Combine(program, "Arten-Explorer.exe");
        string explorerPath = Path.Combine(basis, @"workspace\node_modules\electron\dist\electron.exe");
        using (var launcher = BindProcess(request.LauncherPid, launcherPath, request.LauncherStartTicks))
        using (var explorer = BindProcess(request.ExplorerPid, explorerPath, null))
        using (var directories = new ProtectedDirectories())
        using (var package = directories.OpenFile(request.PackagePath)) {
            if (package.Length != request.Bytes || Fingerprint(package) != request.Digest)
                throw new InvalidDataException("Die Setup-Datei stimmt nicht mit dem geprüften Paket überein.");
            using (var receipt = directories.OpenFile(receiptPath)) ConfirmInstallation(receipt, request.InstallationDigest);
            output.WriteLine("{\"state\":\"ready\"}");

            string command = AwaitLine(input, 16);
            if (command == null || command == "cancel") return 0;
            if (command != "commit") throw new InvalidDataException("Unbekannter Setup-Steuerbefehl.");
            output.WriteLine("{\"state\":\"committed\"}");
            var control = Task.Factory.StartNew(() => ReadLine(input, 16));
            if (!WaitForExplorer(explorer, launcher, control)) return 0;

            using (var receipt = directories.OpenFile(receiptPath)) {
                ConfirmInstallation(receipt, request.InstallationDigest);
                if (control.IsCompleted && control.Result != null) {
                    if (control.Result == "cancel") return 0;
                    throw new InvalidDataException("Unbekannter Setup-Steuerbefehl.");
                }
                // LocalPath excludes quotes and trailing backslashes. No supplied arguments are forwarded.
                string args = "--update-existing \"" + basis + "\" --expected-installation-sha256 " + request.InstallationDigest
                    + " --expected-release-sequence " + request.ReleaseSequence.ToString(CultureInfo.InvariantCulture)
                    + (request.OpenAfterInstall ? " --open-explorer" : "");
                var start = new ProcessStartInfo(request.PackagePath, args) { UseShellExecute = false,
                    WorkingDirectory = request.StagingRoot, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
                using (var child = Process.Start(start)) {
                    if (child == null) throw new InvalidOperationException("Das verifizierte Windows-Setup konnte nicht gestartet werden.");
                }
            }
        }
        output.WriteLine("{\"state\":\"launched\"}");
        return 0;
    }

    [STAThread]
    static int Main(string[] args) {
        try {
            if (args.Length != 0 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 2;
            // A detached Windows process has pipes but no console encoding to set.
            var encoding = new UTF8Encoding(false, true);
            var input = new StreamReader(Console.OpenStandardInput(), encoding, false);
            using (var output = new StreamWriter(Console.OpenStandardOutput(), encoding) { AutoFlush = true }) {
                string json = AwaitLine(input, InputLimit);
                if (json == null) return 0;
                using (var own = Process.GetCurrentProcess()) return Run(new Request(json), input, output, own.MainModule.FileName);
            }
        } catch {
            Console.Error.WriteLine("Der vorbereitete Start des Windows-Setups wurde angehalten.");
            return 1;
        }
    }
}
