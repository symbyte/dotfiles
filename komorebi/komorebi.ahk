#Requires AutoHotkey v2.0
#SingleInstance Force
#UseHook True
InstallKeybdHook

; Komorebi keybindings matching aerospace config
; Modifiers: # = Win, ! = Alt, + = Shift, ^ = Ctrl

; Streaming replaces the physical display; komorebi can leave the new display unnamed.
; Debounce WM_DISPLAYCHANGE beyond komorebi's 3-second removal check. No polling.
OnMessage(0x007E, ScheduleWorkspaceRecovery)

ScheduleWorkspaceRecovery(*) {
    SetTimer(RecoverDisplayWorkspaces, -5000)
}

RecoverDisplayWorkspaces() {
    configPath := StrReplace(A_ScriptDir "\komorebi.json", "'", "''")
    code := "$configPath = '" configPath "'; "
    code .= "
    (Join`s
        $ErrorActionPreference = 'Stop';
        if (-not (Get-Process -Name komorebi -ErrorAction SilentlyContinue)) { exit 0 };
        $cli = (Get-Command komorebic.exe -ErrorAction Stop).Source;
        $state = (& $cli state | ConvertFrom-Json);
        if ($LASTEXITCODE -ne 0 -or $null -eq $state.monitors) { exit 1 };
        if ($state.is_paused -or @($state.monitors.elements).Count -ne 1) { exit 0 };
        $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json;
        if (@($config.monitors).Count -ne 1) { exit 0 };
        $expected = @($config.monitors[0].workspaces.name);
        if ($expected.Count -eq 0) { exit 0 };
        $actual = @($state.monitors.elements[0].workspaces.elements.name);
        $missing = @($expected | Where-Object { $_ -cnotin $actual });
        if ($missing.Count -eq 0) { exit 0 };
        & $cli replace-configuration $configPath;
        if ($LASTEXITCODE -ne 0) { exit 1 };
        $state = (& $cli state | ConvertFrom-Json);
        if ($LASTEXITCODE -ne 0 -or $null -eq $state.monitors) { exit 1 };
        $actual = @($state.monitors.elements[0].workspaces.elements.name);
        if (@($expected | Where-Object { $_ -cnotin $actual }).Count -gt 0) { exit 1 };
        exit 0;
    )"
    try {
        exitCode := RunWait('powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "' code '"',, "Hide")
        if exitCode != 0
            TrayTip("Workspace recovery failed. Alt+Shift+O reloads the saved configuration.", "Komorebi")
    } catch Error as err {
        TrayTip(err.Message, "Komorebi workspace recovery")
    }
}

; Helper function to run komorebic commands
Komorebic(cmd) {
    Run("komorebic.exe " cmd,, "Hide")
}

; Helper function to switch workspace and ensure focus
SwitchWorkspace(name) {
    Run("komorebic.exe focus-named-workspace " name,, "Hide")
    Sleep(50)
    Run("komorebic.exe cycle-focus next",, "Hide")
}

; ============================================
; Block Win key alone (Start menu)
; Use ~LWin to allow it to pass through for combos
; ============================================
~LWin Up::
{
    ; Block Start menu by sending a harmless key
    if (A_PriorKey = "LWin")
        Send("{Blind}{vkE8}")
}
~RWin Up::
{
    if (A_PriorKey = "RWin")
        Send("{Blind}{vkE8}")
}

; ============================================
; Windows Terminal context-sensitive hotkeys
; Translate Win+key to Ctrl+Alt+key for Windows Terminal
; ============================================
#HotIf WinActive("ahk_exe WindowsTerminal.exe")
#d::Send "^!d"      ; Win+D -> Ctrl+Alt+D (split right)
#t::Send "^!t"      ; Win+T -> Ctrl+Alt+T (new tab)
#+d::Send "^!+d"    ; Win+Shift+D -> Ctrl+Alt+Shift+D (split down)
#+[::Send "^!["     ; Win+Shift+[ -> Ctrl+Alt+[ (prev tab)
#+]::Send "^!]"     ; Win+Shift+] -> Ctrl+Alt+] (next tab)
#HotIf

; Consume physical Win shortcuts only in WezTerm and bridge to neutral Ctrl+Shift keys.
; Standard Send releases Win for delivery, avoiding Windows shortcuts such as Show Desktop.
#HotIf WinActive("ahk_exe wezterm-gui.exe")
#d::Send("^+{F13}")
#+d::Send("^+{F14}")
#w::Send("^+{F15}")
#t::Send("^+{F16}")
#+[::Send("^+{F17}")
#+]::Send("^+{F18}")
; Font size: Win+= or Win+Shift+= increases; Win+- decreases.
#=::Send("^+{F19}")
#+=::Send("^+{F19}")
#-::Send("^+{F20}")
#HotIf

; ============================================
; Block ALL Win+key combinations
; Letters
; ============================================
#a::return
#b::return
#c::return
; #d - EXCEPTION: unblocked for Show Desktop
#e::return
#f::return
#g::return
#h::return
#i::return
#j::return
#k::return
; #l - EXCEPTION: kept for Lock screen
#m::Komorebic("minimize")  ; Minimize focused window
#n::return
#o::return
#p::return
#q::return
#r::return
#s::return
#t::return
#u::return
#v::return
#w::Komorebic("close")  ; EXCEPTION: Close focused window
#x::return
#y::return
#z::return

; ============================================
; Block Win+numbers
; ============================================
#0::return
#1::return
#2::return
#3::return
#4::return
#5::return
#6::return
#7::return
#8::return
#9::return

; ============================================
; Block Win+function keys
; ============================================
#F1::return
#F2::return
#F3::return
#F4::return
#F5::return
#F6::return
#F7::return
#F8::return
#F9::return
#F10::return
#F11::return
#F12::return

; ============================================
; Block Win+symbols and special keys
; ============================================
#Tab::return
#Enter::return
#Escape::return
#Backspace::return
#Delete::return
#Insert::return
#Home::return
#End::return
#PgUp::return
#PgDn::return
#Up::return
#Down::return
#Left::return
#Right::return
; #PrintScreen - EXCEPTION: keep Windows screenshot saving
#Pause::return
#ScrollLock::return
#CapsLock::return
#NumLock::return
#,::return
#.::return
#/::return
#;::return
#'::return
#[::return
#]::return
#\::return
#`::return
#-::return
#=::return
; #Space - EXCEPTION: kept for input language switching

; ============================================
; Block Win+Shift combinations
; ============================================
#+a::return
#+b::return
#+c::return
; #+d - EXCEPTION: unblocked
#+e::return
#+f::return
#+g::return
#+h::return
#+i::return
#+j::return
#+k::return
#+l::return
#+m::return
#+n::return
#+o::return
#+p::return
#+q::return
#+r::return
; Consume screenshot chords globally before they reach terminal bindings.
#+s::
#+4::Run("ms-screenclip:")
#+t::return
#+u::return
#+v::return
#+w::return
#+x::return
#+y::return
#+z::return
#+0::return
#+1::return
#+2::return
#+3::return
#+5::return
#+6::return
#+7::return
#+8::return
#+9::return
#+Left::return
#+Right::return
#+Up::return
#+Down::return
#+Tab::return
#+Enter::return

; ============================================
; Block Win+Ctrl combinations
; ============================================
#^a::return
#^b::return
#^c::return
#^d::return
#^e::return
#^f::return
#^g::return
#^h::return
#^i::return
#^j::return
#^k::return
#^l::return
#^m::return
#^n::return
#^o::return
#^p::return
#^q::return
#^r::return
#^s::return
#^t::return
#^u::return
#^v::return
#^w::return
#^x::return
#^y::return
#^z::return
#^0::return
#^1::return
#^2::return
#^3::return
#^4::return
#^5::return
#^6::return
#^7::return
#^8::return
#^9::return
#^Left::return
#^Right::return
#^Up::return
#^Down::return
#^Tab::return

; ============================================
; Block Win+Alt combinations
; ============================================
#!a::return
#!b::return
#!c::return
#!d::return
#!e::return
#!f::return
#!g::return
#!h::return
#!i::return
#!j::return
#!k::return
#!l::return
#!m::return
#!n::return
#!o::return
#!p::return
#!q::return
#!r::return
#!s::return
#!t::return
#!u::return
#!v::return
#!w::return
#!x::return
#!y::return
#!z::return
#!0::return
#!1::return
#!2::return
#!3::return
#!4::return
#!5::return
#!6::return
#!7::return
#!8::return
#!9::return
#!Tab::return

; ============================================
; Block Win+Shift+Ctrl combinations
; ============================================
#+^a::return
#+^b::return
#+^c::return
#+^d::return
#+^e::return
#+^f::return
#+^g::return
#+^h::return
#+^i::return
#+^j::return
#+^k::return
#+^l::return
#+^m::return
#+^n::return
#+^o::return
#+^p::return
#+^q::return
#+^r::return
#+^s::return
#+^t::return
#+^u::return
#+^v::return
#+^w::return
#+^x::return
#+^y::return
#+^z::return
#+^0::return
#+^1::return
#+^2::return
#+^3::return
#+^4::return
#+^5::return
#+^6::return
#+^7::return
#+^8::return
#+^9::return

; ============================================
; Block Win+Shift+Alt combinations
; ============================================
#+!a::return
#+!b::return
#+!c::return
#+!d::return
#+!e::return
#+!f::return
#+!g::return
#+!h::return
#+!i::return
#+!j::return
#+!k::return
#+!l::return
#+!m::return
#+!n::return
#+!o::return
#+!p::return
#+!q::return
#+!r::return
#+!s::return
#+!t::return
#+!u::return
#+!v::return
#+!w::return
#+!x::return
#+!y::return
#+!z::return

; ============================================
; Block Win+Ctrl+Alt combinations
; ============================================
#^!a::return
#^!b::return
#^!c::return
#^!d::return
#^!e::return
#^!f::return
#^!g::return
#^!h::return
#^!i::return
#^!j::return
#^!k::return
#^!l::return
#^!m::return
#^!n::return
#^!o::return
#^!p::return
#^!q::return
#^!r::return
#^!s::return
#^!t::return
#^!u::return
#^!v::return
#^!w::return
#^!x::return
#^!y::return
#^!z::return

; ============================================
; Reload configs
; ============================================
!o::Reload  ; Alt+O = Reload this AHK script
!+o::Komorebic('replace-configuration "' A_ScriptDir '\komorebi.json"')  ; Alt+Shift+O = Reload komorebi JSON

; ============================================
; Layout toggles
; ============================================
!+^#vkBF::Komorebic("cycle-layout next")  ; vkBF = /
!+^#,::Komorebic("toggle-monocle")

; ============================================
; Focus windows (Alt+Shift+Ctrl+Win+HJKL)
; ============================================
!+^#h::Komorebic("focus left")
!+^#j::Komorebic("focus down")
!+^#k::Komorebic("focus up")
!+^#l::Komorebic("focus right")

; ============================================
; Move windows (Alt+Shift+Ctrl+HJKL)
; ============================================
!+^h::Komorebic("move left")
!+^j::Komorebic("move down")
!+^k::Komorebic("move up")
!+^l::Komorebic("move right")

; ============================================
; Resize (Alt+Shift+Ctrl+Minus/Plus)
; ============================================
!+^-::{
    Komorebic("resize-axis horizontal decrease")
    Komorebic("resize-axis vertical decrease")
}
!+^=::{
    Komorebic("resize-axis horizontal increase")
    Komorebic("resize-axis vertical increase")
}

; ============================================
; Workspace back and forth (Alt+`)
; ============================================
!+^#`::Komorebic("cycle-workspace previous")

; ============================================
; Move workspace to monitor (Alt+Shift+Ctrl+Win+Tab)
; ============================================
!+^#Tab::Komorebic("cycle-move-to-monitor next")

; ============================================
; Focus workspaces (Alt+Shift+Ctrl+Win+Number/Letter)
; ============================================
!+^#1::SwitchWorkspace("1")
!+^#2::SwitchWorkspace("2")
!+^#3::SwitchWorkspace("3")
!+^#4::SwitchWorkspace("4")
!+^#5::SwitchWorkspace("5")
!+^#6::SwitchWorkspace("6")
!+^#7::SwitchWorkspace("7")
!+^#8::SwitchWorkspace("8")
!+^#9::SwitchWorkspace("9")
!+^#b::SwitchWorkspace("B")
!+^#c::SwitchWorkspace("C")
!+^#d::SwitchWorkspace("D")
!+^#e::SwitchWorkspace("E")
!+^#g::SwitchWorkspace("G")
!+^#i::SwitchWorkspace("I")
!+^#m::SwitchWorkspace("M")
!+^#n::SwitchWorkspace("N")
!+^#o::SwitchWorkspace("O")
!+^#p::SwitchWorkspace("P")
!+^#q::SwitchWorkspace("Q")
!+^#r::SwitchWorkspace("R")
!+^#s::SwitchWorkspace("S")
!+^#t::SwitchWorkspace("T")
!+^#u::SwitchWorkspace("U")
!+^#w::SwitchWorkspace("W")
!+^#y::SwitchWorkspace("Y")

; ============================================
; Move to workspaces (Alt+Shift+Ctrl+Number/Letter)
; ============================================
!+^1::Komorebic("move-to-named-workspace 1")
!+^2::Komorebic("move-to-named-workspace 2")
!+^3::Komorebic("move-to-named-workspace 3")
!+^4::Komorebic("move-to-named-workspace 4")
!+^5::Komorebic("move-to-named-workspace 5")
!+^6::Komorebic("move-to-named-workspace 6")
!+^7::Komorebic("move-to-named-workspace 7")
!+^8::Komorebic("move-to-named-workspace 8")
!+^9::Komorebic("move-to-named-workspace 9")
!+^b::Komorebic("move-to-named-workspace B")
!+^c::Komorebic("move-to-named-workspace C")
!+^d::Komorebic("move-to-named-workspace D")
!+^e::Komorebic("move-to-named-workspace E")
!+^g::Komorebic("move-to-named-workspace G")
!+^i::Komorebic("move-to-named-workspace I")
!+^m::Komorebic("move-to-named-workspace M")
!+^n::Komorebic("move-to-named-workspace N")
!+^o::Komorebic("move-to-named-workspace O")
!+^p::Komorebic("move-to-named-workspace P")
!+^q::Komorebic("move-to-named-workspace Q")
!+^r::Komorebic("move-to-named-workspace R")
!+^s::Komorebic("move-to-named-workspace S")
!+^t::Komorebic("move-to-named-workspace T")
!+^u::Komorebic("move-to-named-workspace U")
!+^w::Komorebic("move-to-named-workspace W")
!+^y::Komorebic("move-to-named-workspace Y")

; ============================================
; Additional commands (service mode equivalents)
; ============================================
!+^#`;::Komorebic("toggle-float")  ; Alt+Shift+Ctrl+Win+; = Toggle float
!+^#f::Komorebic("retile")  ; Alt+Shift+Ctrl+Win+F = Retile
