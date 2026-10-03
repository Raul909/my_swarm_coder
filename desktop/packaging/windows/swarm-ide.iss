; Windows installer for Swarm IDE (Inno Setup 6). desktop/packaging/build.py compiles it
; after PyInstaller and passes AppVersion, NumericVersion, SourceDir, OutputDir,
; OutputName and IconFile on the command line.
;
; Installs per user by default, so no administrator rights are needed; the first page
; offers "all users" for those who want it. User data lives in %APPDATA%, never here,
; so upgrading or uninstalling leaves projects, accounts and keys alone.

#ifndef AppVersion
  #error Compile this with desktop/packaging/build.py, which supplies the version and paths.
#endif

[Setup]
; Never change AppId: Windows uses it to recognise upgrades and to uninstall.
AppId={{1FD28348-4912-44B9-98C5-8603FAA4606F}
AppName=Swarm IDE
AppVersion={#AppVersion}
AppVerName=Swarm IDE {#AppVersion}
AppPublisher=LaunchPixel
AppCopyright=Copyright 2026 LaunchPixel
AppPublisherURL=https://github.com/Raul909/my_swarm_coder
AppSupportURL=https://github.com/Raul909/my_swarm_coder/issues
AppUpdatesURL=https://github.com/Raul909/my_swarm_coder/releases
VersionInfoVersion={#NumericVersion}
DefaultDirName={autopf}\Swarm IDE
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; Windows 10 1809: the first with ConPTY, which the terminal needs (and Qt 6's minimum).
MinVersion=10.0.17763
OutputDir={#OutputDir}
OutputBaseFilename={#OutputName}
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\Swarm IDE.exe
UninstallDisplayName=Swarm IDE
WizardStyle=modern
Compression=lzma2
SolidCompression=yes

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[InstallDelete]
; An upgrade replaces the bundled runtime wholesale, so no file from an older version lingers.
Type: filesandordirs; Name: "{app}\_internal"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Swarm IDE"; Filename: "{app}\Swarm IDE.exe"
Name: "{autodesktop}\Swarm IDE"; Filename: "{app}\Swarm IDE.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\Swarm IDE.exe"; Description: "{cm:LaunchProgram,Swarm IDE}"; Flags: nowait postinstall skipifsilent
