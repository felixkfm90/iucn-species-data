using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using System.Drawing;
using Microsoft.Win32;
using System.Security.Principal;

static class Setup {
    static string Quote(string value) { return "\"" + value.Replace("\"", "\\\"") + "\""; }
    static string Extract(string target, IProgress<int> progress = null) {
        if (Directory.Exists(target)) throw new Exception("Der Entpackordner ist bereits vorhanden.");
        Directory.CreateDirectory(target);
        string prefix = Path.GetFullPath(target).TrimEnd('\\') + "\\";
        using (var input = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
        using (var zip = new ZipArchive(input, ZipArchiveMode.Read)) {
            long totalBytes = 0;
            long extractedBytes = 0;
            int lastPercent = 0;
            byte[] buffer = null;
            if (progress != null) {
                foreach (var entry in zip.Entries) totalBytes += entry.Length;
                buffer = new byte[128 * 1024];
                progress.Report(0);
            }
            foreach (var entry in zip.Entries) {
                string name = entry.FullName.Replace('\\', '/');
                if (name.StartsWith("/") || name.Contains(":") || Array.Exists(name.Split('/'), part => part == "..")) throw new Exception("Ungültiger Paketpfad.");
                string file = Path.GetFullPath(Path.Combine(target, name));
                if (!file.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw new Exception("Paketpfad liegt außerhalb des Ziels.");
                if (String.IsNullOrEmpty(entry.Name)) { Directory.CreateDirectory(file); continue; }
                Directory.CreateDirectory(Path.GetDirectoryName(file));
                using (var source = entry.Open()) using (var output = new FileStream(file, FileMode.CreateNew)) {
                    if (progress == null) {
                        source.CopyTo(output);
                        continue;
                    }
                    int read;
                    while ((read = source.Read(buffer, 0, buffer.Length)) > 0) {
                        output.Write(buffer, 0, read);
                        extractedBytes += read;
                        int percent = (int)(extractedBytes * 100 / totalBytes);
                        if (percent != lastPercent) {
                            lastPercent = percent;
                            progress.Report(percent);
                        }
                    }
                }
            }
            if (progress != null && lastPercent != 100) progress.Report(100);
        }
        return target;
    }
    static int Run(string exe, string arguments) {
        var info = new ProcessStartInfo(exe, arguments) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8 };
        using (var process = Process.Start(info)) {
            var output = process.StandardOutput.ReadToEndAsync();
            var error = process.StandardError.ReadToEndAsync();
            process.WaitForExit();
            Task.WaitAll(output, error);
            if (process.ExitCode != 0) throw new Exception(error.Result + "\n" + output.Result);
            return process.ExitCode;
        }
    }
    const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\FN.ArtenExplorer";
    internal static string LocalSetupPath(string candidate) {
        candidate = (candidate ?? "").Trim().TrimEnd('\\');
        if (!Regex.IsMatch(candidate, @"\A[a-zA-Z]:\\[^:\x00-\x1f<>""|?*]+\z")
            || Array.Exists(candidate.Substring(3).Split('\\'), part => part.Length == 0 || part.EndsWith(".") || part.EndsWith(" "))
            || !String.Equals(candidate, Path.GetFullPath(candidate), StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Wähle einen eindeutigen lokalen Installationsordner, zum Beispiel D:\\Arten-Explorer.");
        return candidate;
    }
    static string RegisteredPath(out bool lightroomManaged) {
        lightroomManaged = false;
        using (var entry = Registry.CurrentUser.OpenSubKey(UninstallKey)) {
            if (entry == null) return null;
            lightroomManaged = Equals(entry.GetValue("LightroomPlugin"), 1);
            return LocalSetupPath(entry.GetValue("InstallLocation") as string);
        }
    }
    static bool IsLightroomClassicExecutable(string file) {
        if (String.IsNullOrWhiteSpace(file) || !Path.IsPathRooted(file) || !File.Exists(file)) return false;
        var name = FileVersionInfo.GetVersionInfo(file).ProductName;
        return name != null && name.IndexOf("Lightroom Classic", StringComparison.OrdinalIgnoreCase) >= 0;
    }
    static bool HasLightroomClassic() {
        var standard = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Adobe", "Adobe Lightroom Classic", "Lightroom.exe");
        if (IsLightroomClassicExecutable(standard)) return true;
        foreach (var hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
            foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
                using (var root = RegistryKey.OpenBaseKey(hive, view)) {
                    using (var app = root.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\App Paths\Lightroom.exe"))
                        if (app != null && IsLightroomClassicExecutable(app.GetValue("") as string)) return true;
                    using (var apps = root.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall")) {
                        if (apps == null) continue;
                        foreach (string key in apps.GetSubKeyNames()) using (var app = apps.OpenSubKey(key)) {
                            if (app == null) continue;
                            var title = app.GetValue("DisplayName") as string;
                            var folder = app.GetValue("InstallLocation") as string;
                            if (title != null && title.StartsWith("Adobe Lightroom Classic", StringComparison.OrdinalIgnoreCase)
                                && !String.IsNullOrWhiteSpace(folder) && IsLightroomClassicExecutable(Path.Combine(folder, "Lightroom.exe"))) return true;
                        }
                    }
                }
        return false;
    }
    internal static string ParseUpdateTarget(string[] args, out string expectedHash, out long releaseSequence, out bool openExplorer) {
        expectedHash = null;
        releaseSequence = 0;
        openExplorer = false;
        if (args.Length == 0) return null;
        if ((args.Length != 6 && args.Length != 7) || args[0] != "--update-existing"
            || args[2] != "--expected-installation-sha256" || !Regex.IsMatch(args[3], @"\A[a-f0-9]{64}\z")
            || args[4] != "--expected-release-sequence" || !long.TryParse(args[5], NumberStyles.None, CultureInfo.InvariantCulture, out releaseSequence)
            || releaseSequence <= 0 || releaseSequence > 9007199254740991L || releaseSequence.ToString(CultureInfo.InvariantCulture) != args[5]
            || (args.Length == 7 && args[6] != "--open-explorer"))
            throw new ArgumentException("Unbekanntes oder unvollständiges Setup-Startargument.");
        string candidate = args[1];
        if (!Regex.IsMatch(candidate, @"\A[a-zA-Z]:\\[^:\x00-\x1f<>""|?*]+\z")
            || Array.Exists(candidate.Substring(3).Split('\\'), part => part.Length == 0 || part.EndsWith(".") || part.EndsWith(" "))
            || !String.Equals(candidate, Path.GetFullPath(candidate), StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Das Ziel für die Aktualisierung muss ein eindeutiger lokaler Windows-Ordner sein.");
        expectedHash = args[3];
        openExplorer = args.Length == 7;
        return candidate;
    }
    static object Field(Dictionary<string, object> value, string name) {
        object field;
        return value != null && value.TryGetValue(name, out field) ? field : null;
    }
    static void AssertOrdinaryFile(string file) {
        bool directory = false;
        for (string current = file; current != null; current = Path.GetDirectoryName(current)) {
            FileAttributes attributes = File.GetAttributes(current);
            if ((attributes & FileAttributes.ReparsePoint) != 0 || ((attributes & FileAttributes.Directory) != 0) != directory)
                throw new InvalidOperationException("Das Setup-Ziel enthält keine gewöhnlichen Installationsdateien und Ordner.");
            directory = true;
        }
    }
    static string HexDigest(byte[] hash) { return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant(); }
    internal static void CheckExistingInstallation(string basis, string expectedHash) {
        string receipt = Path.Combine(basis, "installation.json");
        AssertOrdinaryFile(receipt);
        const int receiptLimit = 8 * 1024 * 1024;
        byte[] bytes;
        using (var reader = new BinaryReader(new FileStream(receipt, FileMode.Open, FileAccess.Read, FileShare.Read))) {
            long length = reader.BaseStream.Length;
            if (length == 0 || length > receiptLimit) throw new InvalidOperationException("Der Installationsnachweis ist unvollständig oder zu groß.");
            bytes = reader.ReadBytes((int)length);
        }
        using (var sha = SHA256.Create()) {
            if (HexDigest(sha.ComputeHash(bytes)) != expectedHash)
                throw new InvalidOperationException("Der Installationsstand wurde seit dem Öffnen der Aktualisierung geändert. Bitte erneut aus dem Explorer öffnen.");
        }
        var serializer = new JavaScriptSerializer { MaxJsonLength = receiptLimit };
        var state = serializer.Deserialize<Dictionary<string, object>>(new UTF8Encoding(false, true).GetString(bytes));
        if (!Equals(Field(state, "schemaVersion"), 1) || !Equals(Field(state, "productId"), "FN.ArtenExplorer")
            || !Equals(Field(state, "status"), "installed") || !Equals(Field(state, "nativeRegistration"), "registered-current-user")
            || !String.Equals(Field(state, "base") as string, basis, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Am gewählten Ort ist keine passende registrierte Arten-Explorer-Installation vorhanden.");
        var files = Field(state, "files") as System.Collections.IEnumerable;
        string launcherHash = null;
        if (files != null) foreach (object file in files) {
            var entry = file as Dictionary<string, object>;
            if (!String.Equals(Field(entry, "path") as string, "program/Arten-Explorer.exe", StringComparison.OrdinalIgnoreCase)) continue;
            if (launcherHash != null || !Equals(Field(entry, "kind"), "program")) throw new InvalidOperationException("Der Installationsnachweis enthält keine eindeutige Explorer-Startdatei.");
            launcherHash = Field(entry, "sha256") as string ?? "";
        }
        string launcher = Path.Combine(basis, "program", "Arten-Explorer.exe");
        AssertOrdinaryFile(launcher);
        using (var sha = SHA256.Create()) using (var stream = new FileStream(launcher, FileMode.Open, FileAccess.Read, FileShare.Read)) {
            if (HexDigest(sha.ComputeHash(stream)) != launcherHash)
                throw new InvalidOperationException("Die installierte Explorer-Startdatei stimmt nicht mit dem Installationsnachweis überein.");
        }
    }
    internal static async Task<bool> OpenInstalledExplorer(string basis, string stage) {
        string launcher = Path.Combine(basis, "program", "Arten-Explorer.exe");
        string readyFile = Path.Combine(stage, "explorer-ready");
        var start = new ProcessStartInfo(launcher) {
            UseShellExecute = false,
            WorkingDirectory = Path.Combine(basis, "workspace")
        };
        start.EnvironmentVariables["FN_EXPLORER_SETUP_READY"] = readyFile;
        using (var process = Process.Start(start)) {
            if (process == null) throw new InvalidOperationException("Der Explorer-Start wurde nicht angenommen.");
            var wait = Stopwatch.StartNew();
            while (wait.ElapsedMilliseconds < 45000 && !process.HasExited) {
                if (File.Exists(readyFile)) return true;
                await Task.Delay(100);
            }
            return false;
        }
    }
    [STAThread]
    static int Main(string[] args) {
        if (args.Length == 2 && args[0] == "--extract-test") {
            try { Extract(Path.GetFullPath(args[1])); return 0; } catch { return 1; }
        }
        if (Environment.OSVersion.Version.Build < 22000) {
            MessageBox.Show("Dieses Paket ist für Windows 11 auf einem x64-PC vorgesehen.", "Arten-Explorer");
            return 1;
        }
        string updateTarget, expectedInstallationSha256, registeredPath;
        long expectedReleaseSequence;
        bool openAfterUpdate, lightroomManaged, lightroomDetected;
        try {
            updateTarget = ParseUpdateTarget(args, out expectedInstallationSha256, out expectedReleaseSequence, out openAfterUpdate);
            registeredPath = RegisteredPath(out lightroomManaged);
            if (updateTarget != null) {
                if (!String.Equals(updateTarget, registeredPath, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Diese Aktualisierung gehört zu einer anderen Installation.");
                using (InstallationGate.AcquireForSetup(updateTarget, false)) {
                    CheckExistingInstallation(updateTarget, expectedInstallationSha256);
                }
            }
            try { lightroomDetected = HasLightroomClassic(); }
            catch (UnauthorizedAccessException) { lightroomDetected = false; }
            catch (System.Security.SecurityException) { lightroomDetected = false; }
            catch (IOException) { lightroomDetected = false; }
        } catch (Exception error) {
            MessageBox.Show(error.Message, "Arten-Explorer", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        bool updating = registeredPath != null;
        Application.EnableVisualStyles();
        string actionText = updating ? "Aktualisieren" : "Installieren";
        var form = new Form { Text = "Arten-Explorer " + actionText.ToLowerInvariant(), ClientSize = new Size(640, 438),
            StartPosition = FormStartPosition.CenterScreen, FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false,
            AutoScaleMode = AutoScaleMode.Font, Font = new Font("Segoe UI", 9) };
        try { form.Icon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location); } catch { }
        var title = new Label { Text = form.Text, Left = 24, Top = 22, Width = 590, Font = new Font("Segoe UI Semibold", 17), Height = 40 };
#if PREVIEW
        form.Text += " · Prüfpaket";
#endif
        var location = new Label { Text = "Installationsordner", Left = 24, Top = 80, Width = 580, Height = 26 };
        var pathBox = new TextBox { Left = 24, Top = 108, Width = updating ? 592 : 474, ReadOnly = updating,
            Text = registeredPath ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "FN Wildlife Travel", "Arten-Explorer"),
            AccessibleName = "Installationsordner" };
        var browse = new Button { Text = "Durchsuchen …", Left = 503, Top = 105, Width = 113, Height = 30, Visible = !updating };
        var desktop = new CheckBox { Text = "Desktop-Verknüpfung anlegen", Left = 24, Top = 157, Width = 580, Visible = !updating };
        var lightroom = new CheckBox { Text = lightroomManaged ? "Lightroom Classic-Plug-in mit aktualisieren" : "Lightroom Classic-Plug-in installieren",
            Left = 24, Top = 189, Width = 580, Checked = lightroomManaged || (!updating && lightroomDetected), Enabled = !lightroomManaged };
        var adobeStatus = new Label { Text = lightroomDetected ? "Ein fehlendes Suchpaket wird nach der Projektanmeldung eingerichtet." : "Für eine spätere Installation von Lightroom Classic verfügbar.",
            Left = 43, Top = 215, Width = 560, Height = 24 };
        var openExplorer = new CheckBox { Text = "Arten-Explorer anschließend öffnen", Left = 24, Top = 248, Width = 580, Checked = openAfterUpdate };
        var progressBar = new ProgressBar { Left = 24, Top = 287, Width = 592, Height = 15,
            Visible = false, AccessibleName = "Installationsfortschritt", MarqueeAnimationSpeed = 30 };
        var status = new Label { Left = 24, Top = 316, Width = 592, Height = 62 };
        var button = new Button { Text = actionText, Left = 482, Top = 384, Width = 134, Height = 34 };
        var cancel = new Button { Text = "Schließen", Left = 342, Top = 384, Width = 130, Height = 34 };

        browse.Click += (sender, evt) => {
            using (var folder = new FolderBrowserDialog {
                Description = "Wähle den Ordner für Arten-Explorer.",
                SelectedPath = pathBox.Text
            }) {
                if (folder.ShowDialog(form) == DialogResult.OK) {
                    var selected = folder.SelectedPath;
                    pathBox.Text = selected == Path.GetPathRoot(selected) ? Path.Combine(selected, "Arten-Explorer") : selected;
                }
            }
        };
        bool installing = false;
        cancel.Click += (sender, evt) => form.Close();
        form.FormClosing += (sender, evt) => {
            if (installing && evt.CloseReason == CloseReason.UserClosing) evt.Cancel = true;
        };
        form.AcceptButton = button;
        Func<Task> install = async () => {
            if (installing) return;
            string basis;
            try { basis = registeredPath ?? LocalSetupPath(pathBox.Text); }
            catch (ArgumentException error) { status.Text = error.Message; pathBox.Focus(); return; }
            catch (NotSupportedException error) { status.Text = error.Message; pathBox.Focus(); return; }
            catch (IOException error) { status.Text = error.Message; pathBox.Focus(); return; }
            installing = true;
            button.Enabled = cancel.Enabled = pathBox.Enabled = browse.Enabled = desktop.Enabled = lightroom.Enabled = openExplorer.Enabled = false;
            string stage = Path.Combine(Path.GetTempPath(), "FN-ArtenExplorer-Setup-" + Guid.NewGuid().ToString("N"));
            bool desktopRequested = desktop.Checked;
            bool openRequested = updateTarget != null ? openAfterUpdate : openExplorer.Checked;
            bool lightroomRequested = lightroom.Checked;
            progressBar.Style = ProgressBarStyle.Marquee;
            progressBar.Visible = true;
            status.Text = updating ? "Die Aktualisierung wird vorbereitet …" : "Die Installation wird vorbereitet …";
            IProgress<string> phase = new Progress<string>(message => {
                status.Text = message;
                progressBar.Style = ProgressBarStyle.Marquee;
            });
            IProgress<int> extracted = new Progress<int>(percent => {
                status.Text = "Paket wird entpackt … " + percent + " %";
                progressBar.Style = ProgressBarStyle.Continuous;
                progressBar.Value = percent;
            });
            bool closeAfterStart = false;
            try {
                await Task.Run(() => {
                    using (var user = WindowsIdentity.GetCurrent())
                    using (var lease = new Mutex(false, @"Local\FN.ArtenExplorer.Setup." + user.User.Value)) {
                        bool acquired;
                        try { acquired = lease.WaitOne(0); } catch (AbandonedMutexException) { acquired = true; }
                        if (!acquired) throw new InvalidOperationException("Der Arten-Explorer wird bereits eingerichtet.");
                        try {
                            bool currentLightroomManaged;
                            string currentRegistration = RegisteredPath(out currentLightroomManaged);
                            if (!String.Equals(currentRegistration, registeredPath, StringComparison.OrdinalIgnoreCase)
                                || currentLightroomManaged != lightroomManaged)
                                throw new InvalidOperationException("Die vorhandene Installation hat sich geändert. Öffne das Setup erneut.");
                            using (InstallationGate.AcquireForSetup(basis, !updating)) {
                                if (updateTarget != null) CheckExistingInstallation(basis, expectedInstallationSha256);
                                Extract(stage, extracted);
                                string integration = Path.Combine(stage, "program", "windows-integration.ps1");
                                string powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
                                string integrationCommand = "-NoProfile -ExecutionPolicy Bypass -File " + Quote(integration) + " -Action ";
                                string integrationTarget = " -Base " + Quote(basis) + (desktopRequested ? " -DesktopShortcut" : "")
                                    + (lightroomRequested ? " -LightroomPlugin" : "");
                                phase.Report("Installationsordner wird geprüft …");
                                Run(powershell, integrationCommand + "Preflight" + integrationTarget);
                                string options = Path.Combine(stage, "options.json");
                                var engineOptions = new Dictionary<string, object> { { "packageRoot", stage }, { "base", basis }, { "operation", "install" },
                                    { "testMode", false }, { "nativeInstallationGate", true } };
                                if (updateTarget != null) {
                                    engineOptions.Add("expectedInstallationSha256", expectedInstallationSha256);
                                    engineOptions.Add("expectedReleaseSequence", expectedReleaseSequence);
                                }
                                File.WriteAllText(options, new JavaScriptSerializer().Serialize(engineOptions));
                                string node = Path.Combine(stage, "workspace", "runtime", "node", "node.exe");
                                phase.Report(updating ? "Arten-Explorer wird aktualisiert …" : "Arten-Explorer wird installiert …");
                                Run(node, Quote(Path.Combine(stage, "program", "install-engine.mjs")) + " " + Quote(options));
                                phase.Report("Arten-Explorer wird in Windows eingerichtet …");
                                Run(powershell, integrationCommand + "Install" + integrationTarget);
                            }
                        } finally { lease.ReleaseMutex(); }
                    }
                });
                string successMessage = updating
                    ? "Arten-Explorer wurde erfolgreich aktualisiert."
                    : "Arten-Explorer wurde erfolgreich installiert.";
                progressBar.Style = ProgressBarStyle.Continuous;
                progressBar.Value = 100;
                status.Text = successMessage + "\nArten-Explorer ist im Startmenü und unter Installierte Apps verfügbar.";
                if (lightroomRequested) status.Text += "\nLightroom Classic lädt das Plug-in beim nächsten Start.";
                if (openRequested) {
                    string completed = status.Text;
                    status.Text = successMessage + "\nArten-Explorer wird geöffnet …";
                    try { closeAfterStart = await OpenInstalledExplorer(basis, stage); }
                    catch (Exception) { /* The completed installation remains usable. */ }
                    if (!closeAfterStart) status.Text = completed + "\nDer Start konnte nicht bestätigt werden. Öffne den Arten-Explorer bei Bedarf über das Startmenü.";
                } else if (updateTarget == null) {
                    MessageBox.Show(form, successMessage, "Arten-Explorer", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                cancel.Text = "Fertig";
            } catch (Exception error) {
                progressBar.Visible = false;
                status.Text = "Die Einrichtung konnte nicht abgeschlossen werden.";
                MessageBox.Show(error.Message, "Arten-Explorer", MessageBoxButtons.OK, MessageBoxIcon.Error);
                button.Enabled = pathBox.Enabled = browse.Enabled = desktop.Enabled = openExplorer.Enabled = true;
                lightroom.Enabled = !lightroomManaged;
            } finally {
                try { if (Directory.Exists(stage)) Directory.Delete(stage, true); } catch { }
                installing = false;
                cancel.Enabled = true;
            }
            if (closeAfterStart) form.Close();
        };
        button.Click += async (sender, evt) => await install();
        if (updateTarget != null) form.Shown += async (sender, evt) => await install();
        form.Controls.AddRange(new Control[] { title, location, pathBox, browse, desktop, lightroom, adobeStatus, openExplorer, progressBar, status, button, cancel });
        Application.Run(form);
        return 0;
    }
}
