Set shellObj = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
shellObj.CurrentDirectory = scriptDir
cmd = "cmd.exe /c call """ & scriptDir & "\start-silent.bat"""
shellObj.Run cmd, 0, False
