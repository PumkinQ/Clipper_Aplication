' Silent one-click launcher for Clipper Aplication (Windows).
' Double-click this file (or create a shortcut to it) to start the desktop app
' without any console window. It runs "Launch Clipper.bat --silent" hidden,
' installing Electron / building the frontend automatically on first run.
Option Explicit

Dim shell, fso, scriptDir, batPath, cmd
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
batPath = scriptDir & "\Launch Clipper.bat"

If Not fso.FileExists(batPath) Then
  MsgBox "Launch Clipper.bat was not found next to this script.", vbCritical, "Clipper Aplication"
  WScript.Quit 1
End If

shell.CurrentDirectory = scriptDir
cmd = "cmd.exe /c " & Chr(34) & Chr(34) & batPath & Chr(34) & " --silent" & Chr(34)
' 0 = hidden window, False = do not wait for completion (launcher exits quickly).
shell.Run cmd, 0, False
