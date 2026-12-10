Option Explicit

Dim fso, shell, baseDir, daemonJs, nodeExe, localNode, pfNode, pf86Node, execObj, foundPath, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
daemonJs = fso.BuildPath(baseDir, "tools\daemon.mjs")

nodeExe = ""
localNode = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe")
pfNode = shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
pf86Node = shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%\nodejs\node.exe")

If fso.FileExists(localNode) Then
  nodeExe = localNode
ElseIf fso.FileExists(pfNode) Then
  nodeExe = pfNode
ElseIf fso.FileExists(pf86Node) Then
  nodeExe = pf86Node
Else
  On Error Resume Next
  Set execObj = shell.Exec("where node")
  If Err.Number = 0 Then
    foundPath = Trim(Replace(execObj.StdOut.ReadLine(), vbCr, ""))
    If foundPath <> "" And fso.FileExists(foundPath) Then nodeExe = foundPath
  End If
  On Error GoTo 0
End If

If nodeExe = "" Then
  MsgBox "Node.js (>= 22.11) was not found. Please install Node.js and try again.", 48, "Figma AI Co-edit"
  WScript.Quit 1
End If

If Not fso.FileExists(daemonJs) Then
  MsgBox "Missing tools\daemon.mjs in current directory.", 48, "Figma AI Co-edit"
  WScript.Quit 1
End If

cmd = Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & daemonJs & Chr(34)
Dim exitCode
exitCode = shell.Run(cmd, 0, True)
If exitCode <> 0 Then
  MsgBox "Figma AI Co-edit could not start. If Figma is already open, close it first or start tools\daemon.mjs with --takeover.", 48, "Figma AI Co-edit"
  WScript.Quit exitCode
End If
