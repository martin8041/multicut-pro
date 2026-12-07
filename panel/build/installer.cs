// MultiCut Pro installer (built by build/build.js; C# 5 for the csc that ships with Windows).
// Per-user, no admin: unpacks the signed panel into
//   %APPDATA%\Adobe\CEP\extensions\com.multicutpro.panel
// and offers to install the MultiCut Bridge (.ccx) through Adobe's own
// UnifiedPluginInstallerAgent. "Setup.exe /uninstall" removes the panel.
// Studios / tests: /quiet (no dialogs, no bridge unless /bridge),
// /target=<folder> (install somewhere else). Exit codes: 0 ok, 1 cancelled,
// 2 refused (linked developer copy), 3 failed.
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Windows.Forms;

static class Setup
{
    const string Id = "com.multicutpro.panel";
    const string Title = "MultiCut Pro Setup";

    static string Target()
    {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Adobe", "CEP", "extensions", Id);
    }

    static Stream Res(string name) { return Assembly.GetExecutingAssembly().GetManifestResourceStream(name); }

    static string PanelVersion()
    {
        using (var z = new ZipArchive(Res("panel.zxp"), ZipArchiveMode.Read))
        {
            var e = z.GetEntry("CSXS/manifest.xml");
            if (e == null) return "";
            using (var r = new StreamReader(e.Open()))
            {
                var m = Regex.Match(r.ReadToEnd(), "ExtensionBundleVersion=\"([^\"]+)\"");
                return m.Success ? m.Groups[1].Value : "";
            }
        }
    }

    static bool IsLink(string dir)
    {
        return (File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0;
    }

    static bool quiet, bridge;
    static DialogResult Ask(string text, MessageBoxButtons b)
    {
        if (quiet) return b == MessageBoxButtons.YesNo ? (bridge ? DialogResult.Yes : DialogResult.No) : DialogResult.OK;
        return MessageBox.Show(text, Title, b, MessageBoxIcon.Question);
    }
    static void Info(string text) { if (quiet) Console.WriteLine(text); else MessageBox.Show(text, Title, MessageBoxButtons.OK, MessageBoxIcon.Information); }
    static void Fail(string text) { if (quiet) Console.Error.WriteLine(text); else MessageBox.Show(text, Title, MessageBoxButtons.OK, MessageBoxIcon.Error); }

    static bool PremiereRunning() { return Process.GetProcessesByName("Adobe Premiere Pro").Length > 0; }

    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            string target = Target();
            bool uninstall = false;
            foreach (var a in args)
            {
                // "-x" works too (some shells rewrite "/x" into a path)
                string l = a.ToLowerInvariant().Replace('-', '/');
                if (l.Contains("uninstall")) uninstall = true;
                else if (l == "/quiet") quiet = true;
                else if (l == "/bridge") bridge = true;
                else if (l.StartsWith("/target=")) target = Path.GetFullPath(a.Substring(8));
            }

            // A developer's linked copy: removing it could reach into their source folder.
            if (Directory.Exists(target) && IsLink(target))
            {
                Fail("A linked (developer) copy of MultiCut Pro is installed at\n" + target + "\n\nSetup won't touch it. Remove the link yourself first.");
                return 2;
            }

            if (uninstall)
            {
                if (!Directory.Exists(target)) { Info("MultiCut Pro isn't installed."); return 0; }
                if (Ask("Remove MultiCut Pro from Premiere Pro?\n\nYour settings and downloaded speech models are kept.", MessageBoxButtons.OKCancel) != DialogResult.OK) return 1;
                Directory.Delete(target, true);
                Info("MultiCut Pro was removed." + (PremiereRunning() ? "\n\nRestart Premiere Pro to finish." : ""));
                return 0;
            }

            string ver = PanelVersion();
            string what = Directory.Exists(target) ? "update MultiCut Pro to " + ver : "install MultiCut Pro " + ver;
            if (Ask("This will " + what + " for Adobe Premiere Pro (2025 or newer).\n\nIt installs for your Windows user only; no admin rights needed.", MessageBoxButtons.OKCancel) != DialogResult.OK) return 1;

            // unpack to a fresh folder, then swap, so a failure never leaves half a panel
            string tmp = target + ".new";
            if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
            Directory.CreateDirectory(tmp);
            using (var z = new ZipArchive(Res("panel.zxp"), ZipArchiveMode.Read))
            {
                string root = Path.GetFullPath(tmp) + Path.DirectorySeparatorChar;
                foreach (var e in z.Entries)
                {
                    string dest = Path.GetFullPath(Path.Combine(tmp, e.FullName));
                    if (!dest.StartsWith(root, StringComparison.OrdinalIgnoreCase)) throw new Exception("Bad path in package: " + e.FullName);
                    if (e.FullName.EndsWith("/")) { Directory.CreateDirectory(dest); continue; }
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    e.ExtractToFile(dest, true);
                }
            }
            if (Directory.Exists(target)) Directory.Delete(target, true);
            Directory.Move(tmp, target);

            string notes = "";
            string system = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonProgramFilesX86), "Adobe", "CEP", "extensions", Id);
            if (Directory.Exists(system))
                notes += "\n\nAn older copy is also installed for all users at\n" + system + "\nPremiere may load that one instead. Delete that folder (needs admin).";

            // optional companion: the UXP bridge (keeps footage LUTs in cuts)
            string upia = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonProgramFiles),
                "Adobe", "Adobe Desktop Common", "RemoteComponents", "UPI", "UnifiedPluginInstallerAgent", "UnifiedPluginInstallerAgent.exe");
            if (Ask("Also install the MultiCut Bridge?\n\nRecommended: it keeps LUTs set on your footage in every cut. It's installed by Adobe's plugin installer.", MessageBoxButtons.YesNo) == DialogResult.Yes)
            {
                string ccx = Path.Combine(Path.GetTempPath(), "MultiCutBridge.ccx");
                using (var f = File.Create(ccx)) Res("bridge.ccx").CopyTo(f);
                if (File.Exists(upia))
                {
                    var p = Process.Start(new ProcessStartInfo(upia, "/install \"" + ccx + "\"") { UseShellExecute = false, CreateNoWindow = true });
                    p.WaitForExit(120000);
                    notes += p.HasExited && p.ExitCode == 0 ? "\n\nMultiCut Bridge installed (Window > UXP Plugins > MultiCut Bridge)." :
                        "\n\nThe Bridge didn't install automatically; double-click " + ccx + " to install it with Creative Cloud.";
                }
                else notes += "\n\nCreative Cloud's plugin installer wasn't found; double-click " + ccx + " to install the Bridge.";
            }

            Info("MultiCut Pro " + ver + " is installed.\n\nIn Premiere Pro: Window > Extensions > MultiCut Pro." +
                 (PremiereRunning() ? "\n\nRestart Premiere Pro first." : "") + notes);
            return 0;
        }
        catch (Exception ex)
        {
            Fail("Setup failed: " + ex.Message);
            return 3;
        }
    }
}
