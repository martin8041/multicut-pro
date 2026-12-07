' Starts worker.cmd with no console window (a scheduled task with
' -WindowStyle Hidden still flashes one).
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
CreateObject("WScript.Shell").Run """" & dir & "\worker.cmd""", 0, False
