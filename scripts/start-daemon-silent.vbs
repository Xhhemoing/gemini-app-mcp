Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(scriptDir)
entryJs = fso.BuildPath(fso.BuildPath(rootDir, "dist"), "index.js")
CreateObject("WScript.Shell").Run "node """ & entryJs & """ --serve", 0, False
