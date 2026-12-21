# Installs the built app for the current user: copies dist\omp IDE to
# %LOCALAPPDATA%\Programs\omp IDE and puts "omp IDE" shortcuts on the Desktop and in the Start menu.
# Run "npm run build" first, and close omp IDE before running this.
$ErrorActionPreference = 'Stop'

$source = Join-Path $PSScriptRoot 'dist\omp IDE'
$target = Join-Path $env:LOCALAPPDATA 'Programs\omp IDE'
$exe = Join-Path $target 'omp IDE.exe'

if (-not (Test-Path (Join-Path $source 'omp IDE.exe'))) { throw 'No build found. Run "npm run build" first.' }
if (Get-Process 'omp IDE' -ErrorAction SilentlyContinue) { throw 'omp IDE is running. Close it, then run this again.' }

if (Test-Path $target) { Remove-Item $target -Recurse -Force }
Copy-Item $source $target -Recurse

$shell = New-Object -ComObject WScript.Shell
$places = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))
foreach ($place in $places) {
	$shortcut = $shell.CreateShortcut((Join-Path $place 'omp IDE.lnk'))
	$shortcut.TargetPath = $exe
	$shortcut.WorkingDirectory = $target
	# The executable is stock Electron, so the shortcut carries the app's own icon.
	$shortcut.IconLocation = Join-Path $target 'resources\app\renderer\icon.ico'
	$shortcut.Description = 'A desktop IDE that works through omp'
	$shortcut.Save()
}

Write-Output "Installed to $target"
Write-Output "Shortcuts: $($places -join ', ')"
