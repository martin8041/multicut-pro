"""Save, quit and relaunch Premiere with the same project(s) -- no clicking.

usage: python test/restart_premiere.py [--no-save] [--force]
--force (testing only): if the quit stalls after saving, end the process.
Uses the MultiCut panel's script link (debug port 8095) to save every open
project and quit cleanly, waits for the process to exit, relaunches Premiere
with the project file, then waits for the MultiCut panel (and the MultiCut
Bridge, if it's docked) to come back.
"""
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
EXE = r'C:\Program Files\Adobe\Adobe Premiere Pro 2026\Adobe Premiere Pro.exe'

# Prints "yes" if Premiere is showing its System Compatibility Report
# (Windows 10 + Premiere 26). The user presses "Continue with known issues"
# themselves -- while it's open Premiere ignores quit/close requests.
COMPAT_SHOWING = r'''
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$p = Get-Process 'Adobe Premiere Pro' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $p) { 'no'; exit }
$root = [System.Windows.Automation.AutomationElement]::RootElement
$pidCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $p.Id)
$nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'System Compatibility Report')
foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond)) {
  if ($w.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $nameCond)) { 'yes'; exit }
}
'no'
'''


def compat_showing():
    r = subprocess.run(['powershell', '-NoProfile', '-Command', COMPAT_SHOWING], capture_output=True, text=True)
    return r.stdout.strip().endswith('yes')


def cdp(expr, timeout=60):
    r = subprocess.run([sys.executable, os.path.join(HERE, 'cdp.py'), expr], capture_output=True, text=True,
                       encoding='utf-8', timeout=timeout)
    return r.stdout.strip()


def premiere_pids():
    out = subprocess.run(['tasklist', '/FI', 'IMAGENAME eq Adobe Premiere Pro.exe', '/FO', 'CSV', '/NH'],
                         capture_output=True, text=True).stdout
    return [l.split('","')[1] for l in out.splitlines() if l.startswith('"Adobe Premiere Pro.exe"')]


def main():
    if '--wait' in sys.argv:            # after the user dismissed the report
        return wait_back([], time.time())
    save = '--no-save' not in sys.argv
    if compat_showing():
        sys.exit('ACTION NEEDED: the System Compatibility Report is open -- press "Continue with known issues" in Premiere, then rerun.')
    js = ("MCHost.evalRaw('(function(){ var p=[]; for (var i=0;i<app.projects.numProjects;i++){ var q=app.projects[i]; "
          + ("q.save(); " if save else "") +
          "p.push(q.path); } return p.join(\"|\"); })()')")
    raw = cdp(js)
    projects = [p for p in json.loads(raw).split('|') if p] if raw.startswith('"') else []
    if not projects:
        sys.exit('Could not read open projects (is the MultiCut panel open?): ' + raw[:200])
    print('saved' if save else 'open', projects)
    # Close from outside, like clicking the window's X. Calling app.quit()
    # from a panel script deadlocks: Premiere waits for the panel to close,
    # the panel waits for its script call to return.
    subprocess.run(['powershell', '-NoProfile', '-Command',
                    "Get-Process 'Adobe Premiere Pro' | ForEach-Object { [void]$_.CloseMainWindow() }"], capture_output=True)
    t0 = time.time()
    force = '--force' in sys.argv and save
    limit = 45 if force else 180
    while premiere_pids() and time.time() - t0 < limit:
        time.sleep(1)
    if premiere_pids() and force:
        # testing only: the project was saved above, so ending the process is safe
        for pid in premiere_pids():
            subprocess.run(['taskkill', '/PID', pid, '/F'], capture_output=True)
        print('quit stalled; ended the process (project was saved first)')
        while premiere_pids():
            time.sleep(1)
    if premiere_pids():
        sys.exit('Premiere did not exit within 3 minutes (a dialog may be waiting) -- not forcing it.')
    print('exited after %.0fs' % (time.time() - t0))
    subprocess.Popen([EXE, projects[0]], close_fds=True)
    wait_back(projects, time.time())


def wait_back(projects, t0):
    asked = False
    while time.time() - t0 < 300:
        if not asked and compat_showing():
            # the user presses it; report straight away so they can be asked
            print('ACTION NEEDED: press "Continue with known issues" on the System Compatibility Report in Premiere '
                  '(then run: python test/restart_premiere.py --wait)')
            sys.exit(3)
        try:
            out = cdp("(async () => ({ project: await MCHost.evalRaw('app.project.path'), bridge: !!(window.MCBridge && MCBridge.connected()) }))()", timeout=20)
            d = json.loads(out)
            if d.get('project') and str(d['project']).lower().endswith('.prproj'):
                # give the bridge a moment to start polling
                for _ in range(10):
                    if d.get('bridge'):
                        break
                    time.sleep(1)
                    d = json.loads(cdp("(async () => ({ project: await MCHost.evalRaw('app.project.path'), bridge: !!(window.MCBridge && MCBridge.connected()) }))()", timeout=20))
                print('back in %.0fs: %s, bridge %s' % (time.time() - t0, d['project'], 'connected' if d['bridge'] else 'not connected'))
                for extra in projects[1:]:
                    print('(other project not reopened automatically:', extra, ')')
                # the report can appear after the panels are already up
                if not asked:
                    t1 = time.time()
                    while time.time() - t1 < 20:
                        if compat_showing():
                            print('ACTION NEEDED: press "Continue with known issues" on the System Compatibility Report in Premiere')
                            sys.exit(3)
                        time.sleep(2)
                return
        except Exception:
            pass
        time.sleep(3)
    sys.exit('Premiere relaunched but the MultiCut panel did not answer within 5 minutes.')


if __name__ == '__main__':
    main()
