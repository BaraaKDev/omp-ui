# Installs the built app for the current user: copies dist\omp IDE to
# %LOCALAPPDATA%\Programs\omp IDE and puts "omp IDE" shortcuts on the Desktop and in the Start menu.
# Run "npm run build" first, and close omp IDE before running this.
$ErrorActionPreference = 'Stop'

$source = Join-Path $PSScriptRoot 'dist\omp IDE'
$target = Join-Path $env:LOCALAPPDATA 'Programs\omp IDE'
$exe = Join-Path $target 'omp IDE.exe'

if (-not (Test-Path (Join-Path $source 'omp IDE.exe'))) { throw 'No build found. Run "npm run build" first.' }
if (Get-Process 'omp IDE' -ErrorAction SilentlyContinue) { throw 'omp IDE is running. Close it, then run this again.' }

# Keep both renames on the same volume. A failed copy never touches the current installation.
$id = [Guid]::NewGuid().ToString()
$stage = "$target.staging-$id"
$backup = "$target.backup-$id"
New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
try {
	Copy-Item -LiteralPath $source -Destination $stage -Recurse -Force
	if (Test-Path -LiteralPath $target) { [IO.Directory]::Move($target, $backup) }
	try {
		[IO.Directory]::Move($stage, $target)
	} catch {
		if (Test-Path -LiteralPath $backup) { [IO.Directory]::Move($backup, $target) }
		throw
	}
	if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Recurse -Force }
} finally {
	if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}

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
